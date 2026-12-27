import { homedir } from 'node:os';
import { resolve, join, basename, dirname, normalize, isAbsolute } from 'node:path';
import { existsSync, readFileSync, readdirSync, openSync, readSync, closeSync, statSync } from 'node:fs';

export function computeJsonlDir(projectDir: string, homeDir = homedir()): string {
  const sanitized = projectDir.replaceAll('/', '-').replaceAll('.', '-');
  return join(homeDir, '.claude', 'projects', sanitized);
}

export function computeJsonlPath(projectDir: string, claudeSessionId: string, homeDir = homedir()): string {
  return join(computeJsonlDir(projectDir, homeDir), `${claudeSessionId}.jsonl`);
}

/** Resolve the transcript path in the filesystem where the agent actually
 * ran. The same resolver is used by the control plane for local sessions and
 * by remote launchers for their private agent-home volume. */
export function resolveSessionJsonlPath(
  appProjectDir: string | null,
  sessionCwd: string | null,
  sessionRuntime: string | null | undefined,
  claudeSessionId: string | null,
  startedAt?: string | null,
  status?: string | null,
  homeDir = homedir(),
  liveProcessId?: number | null,
): string | null {
  if (sessionRuntime === 'codex') {
    return computeCodexJsonlPath(
      sessionCwd,
      claudeSessionId,
      startedAt,
      status === 'running' || status === 'pending',
      homeDir,
    );
  }
  // `/clear` (and its `/new`/`/reset` aliases) keeps the Claude process alive
  // but rotates it to a fresh session UUID and transcript. Claude publishes
  // that current UUID in its per-process registry. Prefer it for a live PTY;
  // otherwise every structured-view poll remains pinned to the now-idle file
  // named by the UUID used when Propanes originally launched the process.
  claudeSessionId = resolveClaudeSessionIdForProcess(liveProcessId, claudeSessionId, homeDir);
  if (!claudeSessionId) return null;
  const projectDir = appProjectDir || process.cwd();
  const primary = computeJsonlPath(projectDir, claudeSessionId, homeDir);
  if (existsSync(primary)) return primary;
  if (sessionCwd && sessionCwd !== projectDir) {
    const fallback = computeJsonlPath(sessionCwd, claudeSessionId, homeDir);
    if (existsSync(fallback)) return fallback;
  }
  // The session row's cwd can change as the operator `cd`s in the terminal,
  // while Claude keeps writing under the directory where it originally
  // started. The UUID filename is exact, so scan the shallow projects folder
  // as a final fallback (especially important for long-lived remote sessions).
  const found = lookupIndexed(claudeTranscriptIndexes, join(homeDir, '.claude', 'projects'), buildClaudeTranscriptIndex, `${claudeSessionId}.jsonl`);
  if (found) return found;
  // Preserve the meaningful expected path while the CLI is still creating it.
  return primary;
}

/** Resolve the current Claude UUID for a live CLI process. The registry is
 * rewritten in place when `/clear` rotates the conversation. Treat malformed
 * or stale registry data as absent and retain the database UUID. */
export function resolveClaudeSessionIdForProcess(
  processId: number | null | undefined,
  fallbackSessionId: string | null,
  homeDir = homedir(),
): string | null {
  if (!processId || !Number.isInteger(processId) || processId <= 0) return fallbackSessionId;
  try {
    const registry = JSON.parse(readFileSync(join(homeDir, '.claude', 'sessions', `${processId}.json`), 'utf-8'));
    const current = typeof registry?.sessionId === 'string' ? registry.sessionId.trim() : '';
    // Session IDs become filenames, so accept Claude's UUID/custom-id alphabet
    // but never path separators or traversal.
    if (current && /^[A-Za-z0-9_-]+$/.test(current)) return current;
  } catch { /* registry missing while Claude starts/exits */ }
  return fallbackSessionId;
}

// Codex stores rollout files at ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl,
// keyed by date and a per-session UUID. Codex doesn't expose --session-id, so
// we have to find the file by scanning. Strategy:
//   1. If `claudeSessionId` is set (we may have stashed the codex thread id
//      there after detection), look for rollout-*-${id}.jsonl directly.
//   2. Otherwise, find a rollout file whose session_meta.payload.cwd matches
//      the session's cwd. Completed sessions use closest-to-start; live
//      sessions can opt into newest-by-cwd to follow /clear or compaction.
// Returns the resolved path or null if nothing matches.
export function computeCodexJsonlPath(
  cwd: string | null,
  codexSessionId: string | null,
  startedAt?: string | null,
  // Retained for call-site compatibility. It used to force "newest rollout in
  // this cwd" for live sessions (to follow /clear or compaction rotation), but
  // that cross-contaminated concurrent sessions — see the note below — so it no
  // longer overrides the per-session resolution.
  _preferLatestByCwd = false,
  homeDir = homedir(),
): string | null {
  const codexRoot = join(homeDir, '.codex', 'sessions');
  if (!existsSync(codexRoot)) return null;

  // Direct lookup by id — rollout files embed the UUID in the filename. This is
  // the only exact signal, so always trust it when we have it.
  let direct: string | null = null;
  if (codexSessionId) {
    direct = findRolloutByCodexId(codexRoot, codexSessionId);
    if (direct) return direct;
  }

  if (!cwd) return direct;
  // Resolve by cwd + time. Several Codex sessions routinely share one cwd (e.g.
  // multiple PR reviews in the same repo running at once), and we don't always
  // have a rollout id we can match on. The only signal that distinguishes
  // concurrent sessions is time: each rollout's session_meta timestamp lands
  // within a second or two of its own session's start. So pick the rollout
  // closest to THIS session's startedAt — never the globally-newest one.
  // Using newest-by-cwd made every running session in a shared cwd resolve to
  // the most-recently-started session's rollout, so the structured view showed
  // a different session's transcript next to the correct PTY.
  return findRolloutByCwd(codexRoot, cwd, startedAt) || direct;
}

const ROLLOUT_ID_RE = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** The codex thread UUID embedded in a rollout filename
 * (`rollout-2026-10-22T18-52-41-<uuid>.jsonl`), or null. */
export function codexRolloutIdFromPath(rolloutPath: string | null): string | null {
  if (!rolloutPath) return null;
  const m = ROLLOUT_ID_RE.exec(basename(rolloutPath));
  return m ? m[1].toLowerCase() : null;
}

/** The codex thread UUID a finished session can be continued from with
 * `codex resume <id>`: its recorded rollout when we stashed one, otherwise the
 * rollout that matches the session's cwd and start time. Null when no rollout
 * can be attributed to the session (callers fall back to a context rebuild). */
export function resolveCodexResumeId(
  cwd: string | null,
  codexSessionId: string | null,
  startedAt?: string | null,
  homeDir = homedir(),
): string | null {
  return codexRolloutIdFromPath(computeCodexJsonlPath(cwd, codexSessionId, startedAt, false, homeDir));
}

function findRolloutByCodexId(codexRoot: string, sessionId: string): string | null {
  // Rollout filenames embed the thread UUID; the index maps the filename
  // suffix `<id>.jsonl` to its path.
  const key = ROLLOUT_ID_RE.test(`-${sessionId}.jsonl`) ? `${sessionId.toLowerCase()}.jsonl` : null;
  if (key) return lookupIndexed(codexRolloutIndexes, codexRoot, buildCodexRolloutIndex, key);
  // A non-UUID id can only match a filename suffix; scan the indexed names.
  const index = getIndex(codexRolloutIndexes, codexRoot, buildCodexRolloutIndex, false);
  for (const [, path] of index.byName) {
    if (path.endsWith(`${sessionId}.jsonl`)) return path;
  }
  return null;
}

// Read just the first line of a file. Codex rollout session_meta lines can
// be >10KB, so we can't rely on a small fixed buffer.
function readFirstLineChecked(filePath: string): { line: string | null; complete: boolean } {
  const fd = openSync(filePath, 'r');
  try {
    const chunk = Buffer.alloc(8192);
    let offset = 0;
    let acc = '';
    while (true) {
      const n = readSync(fd, chunk, 0, chunk.length, offset);
      if (n <= 0) return { line: acc || null, complete: false };
      const str = chunk.toString('utf-8', 0, n);
      const nl = str.indexOf('\n');
      if (nl >= 0) return { line: acc + str.slice(0, nl), complete: true };
      acc += str;
      offset += n;
      // Bounded: a rollout first line is tens of KB at most; stop well before OOM.
      if (acc.length > 1024 * 1024) return { line: acc, complete: true };
    }
  } finally {
    closeSync(fd);
  }
}

function findRolloutByCwd(codexRoot: string, cwd: string, startedAt?: string | null): string | null {
  const candidates = findRolloutsByCwd(codexRoot, cwd, startedAt);
  if (candidates.length === 0) return null;
  // Pick the candidate closest in time to startedAt.
  const startTs = startedAt ? Date.parse(startedAt) : Date.now();
  const targetTs = isNaN(startTs) ? Date.now() : startTs;
  candidates.sort((a, b) => Math.abs(a.mtime - targetTs) - Math.abs(b.mtime - targetTs));
  return candidates[0].path;
}

/** A rollout's session_meta line is written once when codex starts and never
 * rewritten, so its cwd/timestamp is cached per path. Session-list builds
 * resolve every Codex row every few seconds; re-reading each candidate's first
 * line (often >10 KB) on every pass kept the event loop busy. */
const rolloutMetaCache = new Map<string, { cwd: string | null; ts: number } | null>();

function readRolloutMeta(filePath: string): { cwd: string | null; ts: number } | null {
  if (rolloutMetaCache.has(filePath)) return rolloutMetaCache.get(filePath)!;
  let meta: { cwd: string | null; ts: number } | null = null;
  try {
    const { line, complete } = readFirstLineChecked(filePath);
    // Codex may still be writing the first line; retry on the next lookup.
    if (!line || !complete) return null;
    const obj = JSON.parse(line);
    if (obj?.type === 'session_meta') {
      const ts = Date.parse(obj?.payload?.timestamp || obj?.timestamp || '');
      meta = {
        cwd: typeof obj?.payload?.cwd === 'string' ? obj.payload.cwd : null,
        ts: isNaN(ts) ? statSync(filePath).mtimeMs : ts,
      };
    }
  } catch {
    return null; // unreadable or mid-write: do not cache
  }
  if (rolloutMetaCache.size > 20_000) rolloutMetaCache.clear();
  rolloutMetaCache.set(filePath, meta);
  return meta;
}

/** Clock slack between the session row's startedAt and codex's session_meta timestamp. */
const ROLLOUT_START_TOLERANCE_MS = 15_000;

function findRolloutsByCwd(codexRoot: string, cwd: string, startedAt?: string | null): { path: string; mtime: number }[] {
  // Search recent days around/after startedAt for rollouts whose session_meta.cwd
  // matches. Live Codex threads can rotate to a new rollout after /clear or
  // compaction, so callers may choose newest instead of closest-to-start.
  const startTs = startedAt ? Date.parse(startedAt) : Date.now();
  const startDate = isNaN(startTs) ? new Date() : new Date(startTs);
  // A rollout recorded before this session started cannot be its own: codex
  // writes session_meta a second or two after launch, and in that window the
  // closest-in-time match used to be an older session in the same cwd, so the
  // structured view (and anything following it) showed that session's
  // transcript. Better to answer "no transcript yet" than someone else's.
  const earliest = startedAt && !isNaN(startTs) ? startTs - ROLLOUT_START_TOLERANCE_MS : -Infinity;
  const candidates: { path: string; mtime: number }[] = [];
  const seenDays = new Set<string>();

  for (let dayOffset = -1; dayOffset < 7; dayOffset++) {
    const d = new Date(startDate.getTime() - dayOffset * 86400000);
    const yyyy = String(d.getUTCFullYear());
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const dayKey = `${yyyy}/${mm}/${dd}`;
    if (seenDays.has(dayKey)) continue;
    seenDays.add(dayKey);
    const dayDir = join(codexRoot, yyyy, mm, dd);
    const entries = readdirCached(dayDir);
    if (!entries) continue;
    for (const file of entries) {
      if (!file.startsWith('rollout-') || !file.endsWith('.jsonl')) continue;
      const filePath = join(dayDir, file);
      const meta = readRolloutMeta(filePath);
      if (!meta || meta.cwd !== cwd) continue;
      if (meta.ts < earliest) continue;
      candidates.push({ path: filePath, mtime: meta.ts });
    }
  }

  return candidates;
}

// Find continuation JSONL files when Claude Code rotates sessionId mid-conversation.
// A continuation file's first `sessionId` field references a *different* UUID than the
// file's own name — that's the parent it continues from.
// We follow the chain: main → child → grandchild → ...
// Returns ordered list of continuation JSONL paths (not including the main file itself).
export function findContinuationJsonls(mainJsonlPath: string): string[] {
  const dir = dirname(mainJsonlPath);
  if (!existsSync(dir)) return [];

  const mainBasename = basename(mainJsonlPath);
  const mainSessionId = mainBasename.replace('.jsonl', '');

  // Build a map: parentSessionId → child file path
  const parentToChild = new Map<string, string>();

  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.jsonl') || file === mainBasename) continue;
    const fullPath = join(dir, file);
    const fileSessionId = file.replace('.jsonl', '');
    try {
      const fd = openSync(fullPath, 'r');
      const buf = Buffer.alloc(8192);
      const bytesRead = readSync(fd, buf, 0, 8192, 0);
      closeSync(fd);
      const head = buf.toString('utf-8', 0, bytesRead);
      for (const line of head.split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.sessionId && obj.type !== 'file-history-snapshot') {
            if (obj.sessionId !== fileSessionId) {
              parentToChild.set(obj.sessionId, fullPath);
            }
            break;
          }
        } catch { /* skip */ }
      }
    } catch { /* skip unreadable files */ }
  }

  // Follow the chain from mainSessionId
  const chain: string[] = [];
  let currentId = mainSessionId;
  const visited = new Set<string>();
  while (true) {
    if (visited.has(currentId)) break;
    visited.add(currentId);
    const childPath = parentToChild.get(currentId);
    if (!childPath) break;
    chain.push(childPath);
    currentId = basename(childPath, '.jsonl');
  }

  return chain;
}

export function filterJsonlLines(text: string): string[] {
  return text.split('\n').filter(line => {
    if (!line.trim()) return false;
    try {
      const obj = JSON.parse(line);
      return obj.type !== 'progress' && obj.type !== 'file-history-snapshot';
    } catch {
      return true;
    }
  });
}

export function readJsonlWithSubagents(filePath: string, out: string[]): void {
  if (!existsSync(filePath)) return;
  const raw = readFileSync(filePath, 'utf-8');
  out.push(...filterJsonlLines(raw));

  const subagentDir = filePath.replace(/\.jsonl$/, '') + '/subagents';
  if (existsSync(subagentDir)) {
    try {
      const files = readdirSync(subagentDir).filter(f => f.endsWith('.jsonl')).sort();
      for (const file of files) {
        const content = readFileSync(join(subagentDir, file), 'utf-8');
        const agentId = file.replace(/^agent-/, '').replace(/\.jsonl$/, '');
        for (const line of filterJsonlLines(content)) {
          try {
            const obj = JSON.parse(line);
            obj._subagentId = agentId;
            out.push(JSON.stringify(obj));
          } catch {
            out.push(line);
          }
        }
      }
    } catch { /* ignore */ }
  }
}

// A "unit" is one physical transcript file in the merged stream, in merge
// order: each main/continuation file followed by its subagent files (sorted
// by filename) — the same order readJsonlWithSubagents emits. `key` is the
// path relative to the main JSONL's directory, used as the stable identifier
// in differential-update cursors (short, and stable across requests).
export interface JsonlUnit {
  key: string;
  path: string;
  subagentId?: string;
}

/** A missing prior key means the transcript set was replaced (not extended),
 * as happens when `/clear` rotates the main file. */
export function jsonlCursorNeedsReset(
  offsets: Record<string, number> | null,
  units: Array<Pick<JsonlUnit, 'key'>>,
): boolean {
  if (offsets === null) return true;
  const unitKeys = new Set(units.map((unit) => unit.key));
  return Object.keys(offsets).some((key) => !unitKeys.has(key));
}

export function collectJsonlUnits(
  mainJsonlPath: string,
  isCodex: boolean,
  findContinuations: (mainJsonlPath: string) => string[] = findContinuationJsonls,
): JsonlUnit[] {
  const baseDir = dirname(mainJsonlPath);
  const toKey = (p: string) => p.startsWith(baseDir + '/') ? p.slice(baseDir.length + 1) : p;
  if (isCodex) {
    return existsSync(mainJsonlPath) ? [{ key: toKey(mainJsonlPath), path: mainJsonlPath }] : [];
  }
  const files = [mainJsonlPath, ...findContinuations(mainJsonlPath)];
  const units: JsonlUnit[] = [];
  for (const fp of files) {
    if (!existsSync(fp)) continue;
    units.push({ key: toKey(fp), path: fp });
    const subagentDir = fp.replace(/\.jsonl$/, '') + '/subagents';
    if (!existsSync(subagentDir)) continue;
    try {
      const subs = readdirSync(subagentDir).filter(f => f.endsWith('.jsonl')).sort();
      for (const f of subs) {
        const p = join(subagentDir, f);
        units.push({ key: toKey(p), path: p, subagentId: f.replace(/^agent-/, '').replace(/\.jsonl$/, '') });
      }
    } catch { /* ignore */ }
  }
  return units;
}

// Read the bytes appended past `fromOffset`, consuming only complete
// (newline-terminated) lines so a mid-write partial line stays unread until
// the writer finishes it. `consumePartial` (terminal-status sessions) takes
// the remainder even without a trailing newline — no more writes are coming,
// so a held-back final line would otherwise never be delivered. `shrunk`
// means the file got smaller than the cursor (truncation/rotation); the
// caller should fall back to a full snapshot.
//
// `maxBytes` bounds how much is read in one call: the read stops at the last
// complete line inside the window and `more` reports that the file has bytes
// past it. A single line longer than the window is still returned whole (the
// read extends to that line's end) so a reader always makes progress — unless
// `extendOversizedLine` is false, where it is left unread (`more`) for a later
// call with a fresh window.
export function readJsonlFileDelta(
  path: string,
  fromOffset: number,
  consumePartial: boolean,
  maxBytes: number = Infinity,
  extendOversizedLine: boolean = true,
): { text: string; newOffset: number; shrunk: boolean; more: boolean } {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return { text: '', newOffset: 0, shrunk: fromOffset > 0, more: false };
  }
  if (size < fromOffset) return { text: '', newOffset: 0, shrunk: true, more: false };
  if (size === fromOffset) return { text: '', newOffset: fromOffset, shrunk: false, more: false };
  const fd = openSync(path, 'r');
  try {
    const window = Math.max(1, Math.min(size - fromOffset, maxBytes));
    const first = Buffer.alloc(window);
    let read = readSync(fd, first, 0, first.length, fromOffset);
    let chunk = first.subarray(0, read);
    let atEof = read < window || fromOffset + read >= size;
    if (!atEof && chunk.lastIndexOf(0x0a) === -1) {
      if (!extendOversizedLine) return { text: '', newOffset: fromOffset, shrunk: false, more: true };
      // One line longer than the window: extend to the end of that line.
      const parts = [chunk];
      const block = Buffer.alloc(OVERSIZED_LINE_BLOCK_BYTES);
      while (!atEof) {
        const n = readSync(fd, block, 0, block.length, fromOffset + read);
        if (n <= 0) { atEof = true; break; }
        const nl = block.subarray(0, n).indexOf(0x0a);
        const take = nl === -1 ? n : nl + 1;
        parts.push(Buffer.from(block.subarray(0, take)));
        read += take;
        if (nl !== -1) break;
        if (fromOffset + read >= size) atEof = true;
      }
      chunk = Buffer.concat(parts);
    }
    const more = !atEof && fromOffset + read < size;
    const lastNl = chunk.lastIndexOf(0x0a);
    // Only the true end of file may be consumed as a partial line.
    const takePartial = consumePartial && !more;
    if (lastNl === -1 && !takePartial) return { text: '', newOffset: fromOffset, shrunk: false, more };
    const end = takePartial && lastNl < read - 1 ? read : lastNl + 1;
    return { text: chunk.subarray(0, end).toString('utf-8'), newOffset: fromOffset + end, shrunk: false, more };
  } finally {
    closeSync(fd);
  }
}

const OVERSIZED_LINE_BLOCK_BYTES = 1024 * 1024;

/** Bounds on one transcript read. A long-running session can accumulate
 *  hundreds of megabytes of subagent transcripts; reading all of it for one
 *  response blocks the event loop for seconds and overflows V8's maximum
 *  string length when the response is serialized. */
export interface JsonlReadLimits {
  /** File bytes read per response. Past it the response carries `more` and
   *  the caller polls again straight away with the returned cursor. */
  responseBytes: number;
  /** Snapshot: bytes kept across main + continuation files, newest first. */
  snapshotMainBytes: number;
  /** Snapshot: bytes kept across all subagent files, newest first. */
  snapshotSubagentBytes: number;
  /** Snapshot: bytes kept from any one subagent file. */
  snapshotSubagentFileBytes: number;
}

export const DEFAULT_JSONL_READ_LIMITS: JsonlReadLimits = {
  responseBytes: 8 * 1024 * 1024,
  snapshotMainBytes: 32 * 1024 * 1024,
  snapshotSubagentBytes: 16 * 1024 * 1024,
  snapshotSubagentFileBytes: 2 * 1024 * 1024,
};

// First line start at or after `offset` — a snapshot that skips the head of a
// file must not begin in the middle of a JSON line.
function alignJsonlOffsetToLineStart(path: string, offset: number, size: number): number {
  if (offset <= 0) return 0;
  if (offset >= size) return size;
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return offset;
  }
  try {
    const block = Buffer.alloc(64 * 1024);
    // Start one byte early: a newline right before `offset` means it already
    // sits on a line start.
    let pos = offset - 1;
    while (pos < size) {
      const n = readSync(fd, block, 0, Math.min(block.length, size - pos), pos);
      if (n <= 0) break;
      const nl = block.subarray(0, n).indexOf(0x0a);
      if (nl !== -1) return pos + nl + 1;
      pos += n;
    }
    return size;
  } finally {
    closeSync(fd);
  }
}

/** Where a fresh snapshot starts reading each file. Files that fit the limits
 *  start at 0; oversized history is skipped from the front (oldest first),
 *  keeping the newest lines. Main/continuation files and subagent files draw
 *  on separate budgets so chatty subagents can't crowd out the conversation. */
export function planJsonlSnapshotOffsets(
  units: JsonlUnit[],
  limits: JsonlReadLimits = DEFAULT_JSONL_READ_LIMITS,
): { offsets: Record<string, number>; skippedBytes: number } {
  const offsets: Record<string, number> = {};
  let skippedBytes = 0;
  let mainLeft = limits.snapshotMainBytes;
  let subLeft = limits.snapshotSubagentBytes;
  for (let i = units.length - 1; i >= 0; i--) {
    const u = units[i];
    let size = 0;
    try { size = statSync(u.path).size; } catch { /* vanished → nothing to read */ }
    let keep: number;
    if (u.subagentId) {
      keep = Math.min(size, limits.snapshotSubagentFileBytes, subLeft);
      subLeft -= keep;
    } else {
      keep = Math.min(size, mainLeft);
      mainLeft -= keep;
    }
    const start = keep >= size ? 0 : alignJsonlOffsetToLineStart(u.path, size - keep, size);
    offsets[u.key] = start;
    skippedBytes += start;
  }
  return { offsets, skippedBytes };
}

export interface JsonlUnitsDelta {
  /** Per-file byte offsets to resume from; covers every unit. */
  newOffsets: Record<string, number>;
  /** `from` is the byte offset in the file where `text` starts. */
  chunks: Array<{ unit: JsonlUnit; text: string; from: number }>;
  /** Previous client buffers are stale — this is a fresh snapshot. */
  reset: boolean;
  /** The response budget ran out with bytes still unread; poll again now. */
  more: boolean;
  /** Bytes of old history a snapshot left out (0 for plain deltas). */
  skippedBytes: number;
  /** Snapshot only: per-file offsets where the delivered history starts —
   *  everything before them is still unread (see readJsonlHistoryChunk). */
  floorOffsets?: Record<string, number>;
}

/** One differential read across a session's transcript files: everything past
 *  the cursor's per-file offsets, bounded by `limits`. A null cursor, a cursor
 *  for a different file set, or a file that shrank under it yields a snapshot
 *  (`reset`). `unpagedSnapshot` lifts the per-response budget for a snapshot
 *  (the snapshot limits still apply) for callers that trim it themselves. */
export function readJsonlUnitsDelta(
  units: JsonlUnit[],
  cursorOffsets: Record<string, number> | null,
  opts: { consumePartial: boolean; unpagedSnapshot?: boolean; limits?: JsonlReadLimits },
): JsonlUnitsDelta {
  const limits = opts.limits ?? DEFAULT_JSONL_READ_LIMITS;
  let reset = jsonlCursorNeedsReset(cursorOffsets, units);

  const attempt = (): JsonlUnitsDelta | null => {
    const plan = reset ? planJsonlSnapshotOffsets(units, limits) : null;
    const starts = plan ? plan.offsets : cursorOffsets!;
    const fullBudget = reset && opts.unpagedSnapshot ? Infinity : limits.responseBytes;
    let budget = fullBudget;
    let more = false;
    const newOffsets: Record<string, number> = {};
    const chunks: JsonlUnitsDelta['chunks'] = [];
    for (const u of units) {
      const from = typeof starts[u.key] === 'number' ? starts[u.key] : 0;
      if (budget <= 0) {
        // Out of budget: carry the offset forward untouched for the next poll.
        let size = from;
        try { size = statSync(u.path).size; } catch { /* treat as unchanged */ }
        if (size < from) return null;
        if (size > from) more = true;
        newOffsets[u.key] = from;
        continue;
      }
      // Only a read with the whole budget may overshoot it for an oversized
      // line; a leftover sliver of budget defers that line to the next poll.
      const d = readJsonlFileDelta(u.path, from, opts.consumePartial, budget, budget === fullBudget);
      if (d.shrunk) return null;
      newOffsets[u.key] = d.newOffset;
      budget -= d.newOffset - from;
      if (d.more) more = true;
      if (d.text) chunks.push({ unit: u, text: d.text, from });
    }
    return {
      newOffsets, chunks, reset, more,
      skippedBytes: plan ? plan.skippedBytes : 0,
      ...(plan ? { floorOffsets: plan.offsets } : {}),
    };
  };

  let result = attempt();
  if (!result) {
    // A file got truncated/rotated under the cursor — resend a snapshot.
    reset = true;
    result = attempt();
  }
  return result ?? { newOffsets: {}, chunks: [], reset: true, more: false, skippedBytes: 0 };
}

/** Whether a raw transcript line survives the line filter the routes apply
 *  before serving (`filterJsonlLines` for claude, non-blank for codex). */
export function jsonlLineIsServed(line: string, isCodex: boolean): boolean {
  if (!line.trim()) return false;
  if (isCodex) return true;
  try {
    const obj = JSON.parse(line);
    return obj.type !== 'progress' && obj.type !== 'file-history-snapshot';
  } catch {
    return true;
  }
}

/** How far into a subagent transcript to look for its opening texts, and how
 *  much of each text to send. */
const SUBAGENT_HEAD_SCAN_BYTES = 128 * 1024;
const SUBAGENT_HEAD_TEXT_CHARS = 8000;

// The prompt a subagent was given and the first text it wrote, taken from the
// part of its transcript before `end`, as transcript lines marked `_excerpt`.
function readSubagentHead(path: string, end: number): string {
  const { text } = readJsonlFileDelta(path, 0, false, Math.min(end, SUBAGENT_HEAD_SCAN_BYTES), false);
  let prompt = '';
  let reply = '';
  for (const line of text.split('\n')) {
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj?.type !== 'user' && obj?.type !== 'assistant') continue;
    if (obj.type === 'user' ? prompt : reply) continue;
    const content = obj.message?.content;
    const blocks: any[] = Array.isArray(content) ? content : [{ type: 'text', text: content }];
    const joined = blocks
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text).join('\n').trim();
    if (!joined) continue;
    const excerpt = JSON.stringify({
      type: obj.type,
      timestamp: obj.timestamp,
      // Text next to a tool_result comes from the harness, not from a person.
      ...(obj.isMeta || blocks.some((b) => b?.type === 'tool_result') ? { isMeta: true } : {}),
      message: { role: obj.type, content: [{ type: 'text', text: joined.slice(0, SUBAGENT_HEAD_TEXT_CHARS) }] },
      _excerpt: true,
    }) + '\n';
    if (obj.type === 'user') prompt = excerpt;
    else reply = excerpt;
    if (prompt && reply) break;
  }
  return prompt + reply;
}

/** A snapshot keeps only the newest lines of a large subagent transcript,
 *  which drops the lines that say what the subagent was asked to do. Put short
 *  excerpts of those in front of each cut subagent file. Call it after
 *  trimJsonlDeltaTail. Offsets are untouched. */
export function addSubagentHeads(delta: JsonlUnitsDelta, units: JsonlUnit[]): void {
  if (!delta.reset || !delta.floorOffsets) return;
  const byKey = new Map(delta.chunks.map((ch) => [ch.unit.key, ch]));
  const chunks: JsonlUnitsDelta['chunks'] = [];
  for (const unit of units) {
    const ch = byKey.get(unit.key);
    const floor = delta.floorOffsets[unit.key] || 0;
    let head = '';
    if (unit.subagentId && floor > 0) {
      try { head = readSubagentHead(unit.path, floor); } catch { /* vanished */ }
    }
    if (ch) chunks.push(head ? { ...ch, text: head + ch.text } : ch);
    // The rest of this file is on a later page, or was skipped entirely.
    else if (head) chunks.push({ unit, text: head, from: floor });
  }
  delta.chunks = chunks;
}

/** Keep up to `tailN` served lines of a snapshot, cutting the raw chunk text at a line start and
 *  moving `floorOffsets` up to match so the dropped lines remain loadable as
 *  earlier history. `skippedBytes` grows by the bytes dropped. */
export function trimJsonlDeltaTail(delta: JsonlUnitsDelta, tailN: number, isCodex: boolean): void {
  if (!delta.reset || tailN <= 0) return;
  const floor = { ...(delta.floorOffsets || {}) };
  let remaining = tailN;
  // Subagent files follow their parent in merge order. Give the conversation
  // first claim on the tail so a busy subagent cannot consume the whole
  // mobile snapshot. Trim by reference to preserve the original delivery order.
  const prioritized = [
    ...delta.chunks.filter(ch => ch.unit.subagentId),
    ...delta.chunks.filter(ch => !ch.unit.subagentId),
  ];
  for (let i = prioritized.length - 1; i >= 0; i--) {
    const ch = prioritized[i];
    if (remaining <= 0) {
      const end = delta.newOffsets[ch.unit.key] ?? ch.from + Buffer.byteLength(ch.text);
      delta.skippedBytes += end - ch.from;
      floor[ch.unit.key] = end;
      ch.text = '';
      continue;
    }
    // Walk lines newest-first; `pos` is the end (exclusive) of the line.
    let cut = -1;
    let pos = ch.text.endsWith('\n') ? ch.text.length - 1 : ch.text.length;
    while (pos >= 0) {
      const nl = pos > 0 ? ch.text.lastIndexOf('\n', pos - 1) : -1;
      const start = nl + 1;
      if (jsonlLineIsServed(ch.text.slice(start, pos), isCodex)) {
        remaining--;
        if (remaining === 0) { cut = start; break; }
      }
      if (nl < 0) break;
      pos = nl;
    }
    if (cut > 0) {
      const cutBytes = Buffer.byteLength(ch.text.slice(0, cut));
      delta.skippedBytes += cutBytes;
      floor[ch.unit.key] = ch.from + cutBytes;
      ch.from += cutBytes;
      ch.text = ch.text.slice(cut);
    }
  }
  delta.chunks = delta.chunks.filter((ch) => ch.text.length > 0);
  delta.floorOffsets = floor;
}

/** Where loading earlier history resumes: an opaque cursor holding the
 *  per-file offsets below which nothing has been delivered yet, and how many
 *  bytes that leaves. Only conversation files (main + continuations) page —
 *  subagent transcripts render inline at their Task call, not at the top of
 *  the view, and can hold most of a session's bytes (hundreds of MB), so
 *  scrolling up must not drag them in. `cursor` is null when nothing is left. */
export function jsonlHistoryState(
  units: JsonlUnit[],
  floor: Record<string, number> | undefined,
): { cursor: string | null; remainingBytes: number } {
  const f: Record<string, number> = {};
  let remainingBytes = 0;
  for (const u of units) {
    const v = floor?.[u.key];
    if (u.subagentId || !v || v <= 0) continue;
    f[u.key] = v;
    remainingBytes += v;
  }
  if (remainingBytes === 0) return { cursor: null, remainingBytes: 0 };
  return { cursor: Buffer.from(JSON.stringify({ v: 1, f })).toString('base64url'), remainingBytes };
}

export function decodeJsonlHistoryCursor(cursor: string): Record<string, number> | null {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8'));
    if (decoded?.v !== 1 || !decoded.f || typeof decoded.f !== 'object') return null;
    const floor: Record<string, number> = {};
    for (const [k, v] of Object.entries(decoded.f)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) floor[k] = Math.floor(v);
    }
    return floor;
  } catch {
    return null;
  }
}

// Start of the line that ends right before `end` (a line start), scanning
// backward — used when a single line is bigger than the history budget.
function previousJsonlLineStart(path: string, end: number): number {
  if (end <= 1) return 0;
  const fd = openSync(path, 'r');
  try {
    const block = Buffer.alloc(64 * 1024);
    // Skip the newline terminating the previous line (at end - 1).
    let hi = end - 1;
    while (hi > 0) {
      const lo = Math.max(0, hi - block.length);
      const n = readSync(fd, block, 0, hi - lo, lo);
      const nl = block.subarray(0, n).lastIndexOf(0x0a);
      if (nl !== -1) return lo + nl + 1;
      hi = lo;
    }
    return 0;
  } finally {
    closeSync(fd);
  }
}

export interface JsonlHistoryChunk {
  chunks: Array<{ unit: JsonlUnit; text: string }>;
  /** Cursor for the next (older) chunk; null once the start is reached. */
  cursor: string | null;
  /** Bytes still unread below the new floor. */
  remainingBytes: number;
}

export const DEFAULT_JSONL_HISTORY_CHUNK_BYTES = 2 * 1024 * 1024;

/** Read one bounded chunk of history just below `floor` — the newest unread
 *  lines first, so a viewer scrolling up gets a contiguous backward extension.
 *  The conversation files (main + continuations) are walked newest file first
 *  (see jsonlHistoryState for why subagent files don't page). A single line bigger than `budgetBytes` is still
 *  returned whole when it is the first thing read, so paging always makes
 *  progress. Files missing from `units` (rotated away) are dropped. */
export function readJsonlHistoryChunk(
  units: JsonlUnit[],
  floor: Record<string, number>,
  budgetBytes: number = DEFAULT_JSONL_HISTORY_CHUNK_BYTES,
): JsonlHistoryChunk {
  const next: Record<string, number> = {};
  for (const u of units) {
    const f = floor[u.key];
    if (!f || u.subagentId) continue;
    let size = 0;
    try { size = statSync(u.path).size; } catch { continue; }
    next[u.key] = Math.min(f, size);
    }
  const ordered = units.filter((u) => !u.subagentId).reverse();
  const chunks: JsonlHistoryChunk['chunks'] = [];
  let budget = budgetBytes;
  for (const u of ordered) {
    const f = next[u.key];
    if (!f) continue;
    if (budget <= 0) break;
    let start = alignJsonlOffsetToLineStart(u.path, Math.max(0, f - budget), f);
    if (start >= f) {
      // Not even one whole line fits in what's left of the budget.
      if (budget < budgetBytes) break;
      start = previousJsonlLineStart(u.path, f);
    }
    const buf = Buffer.alloc(f - start);
    const fd = openSync(u.path, 'r');
    try {
      readSync(fd, buf, 0, buf.length, start);
    } finally {
      closeSync(fd);
    }
    chunks.push({ unit: u, text: buf.toString('utf-8') });
    next[u.key] = start;
    budget -= f - start;
  }
  return { chunks, ...jsonlHistoryState(units, next) };
}

export interface JsonlFileInfo {
  id: string; // unique identifier for selection: "main:<uuid>", "cont:<uuid>", "sub:<parentUuid>:<agentId>"
  claudeSessionId: string;
  type: 'main' | 'continuation' | 'subagent';
  label: string;
  parentSessionId?: string; // for subagents, which session they belong to
  agentId?: string; // for subagents
  filePath: string;
  order: number;
}

// List all JSONL files for a session: main + continuations + subagents
export function listJsonlFiles(
  mainJsonlPath: string,
  findContinuations: (mainJsonlPath: string) => string[] = findContinuationJsonls,
): JsonlFileInfo[] {
  const files: JsonlFileInfo[] = [];
  const mainSessionId = basename(mainJsonlPath, '.jsonl');
  let order = 0;

  if (existsSync(mainJsonlPath)) {
    files.push({
      id: `main:${mainSessionId}`,
      claudeSessionId: mainSessionId,
      type: 'main',
      label: `Main: ${mainSessionId.slice(0, 8)}...`,
      filePath: mainJsonlPath,
      order: order++,
    });
    collectSubagentFileInfos(mainJsonlPath, mainSessionId, files, order);
    order = files.length;
  }

  for (const contPath of findContinuations(mainJsonlPath)) {
    const contId = basename(contPath, '.jsonl');
    files.push({
      id: `cont:${contId}`,
      claudeSessionId: contId,
      type: 'continuation',
      label: `Continuation: ${contId.slice(0, 8)}...`,
      filePath: contPath,
      order: order++,
    });
    collectSubagentFileInfos(contPath, contId, files, order);
    order = files.length;
  }

  return files;
}

function collectSubagentFileInfos(
  jsonlPath: string,
  parentSessionId: string,
  out: JsonlFileInfo[],
  startOrder: number,
): void {
  const subagentDir = jsonlPath.replace(/\.jsonl$/, '') + '/subagents';
  if (!existsSync(subagentDir)) return;
  try {
    const files = readdirSync(subagentDir).filter(f => f.endsWith('.jsonl')).sort();
    let order = startOrder;
    for (const file of files) {
      const agentId = file.replace(/^agent-/, '').replace(/\.jsonl$/, '');
      out.push({
        id: `sub:${parentSessionId}:${agentId}`,
        claudeSessionId: parentSessionId,
        type: 'subagent',
        label: `Subagent: ${agentId.slice(0, 8)}...`,
        parentSessionId,
        agentId,
        filePath: join(subagentDir, file),
        order: order++,
      });
    }
  } catch { /* ignore */ }
}

export function extractArtifactPaths(jsonlContent: string, projectDir: string): string[] {
  const paths = new Set<string>();

  for (const line of jsonlContent.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);

      let toolUses: any[] = [];
      if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
        toolUses = obj.message.content.filter((b: any) => b.type === 'tool_use');
      }

      for (const tu of toolUses) {
        const toolName = tu.name;
        const input = tu.input;
        if (!input) continue;

        let filePath: string | undefined;
        if (toolName === 'Write' || toolName === 'Edit') {
          filePath = input.file_path;
        } else if (toolName === 'NotebookEdit') {
          filePath = input.notebook_path;
        }

        if (!filePath || typeof filePath !== 'string') continue;

        let rel: string;
        if (isAbsolute(filePath)) {
          if (!filePath.startsWith(projectDir)) continue;
          rel = filePath.slice(projectDir.length).replace(/^\//, '');
        } else {
          rel = filePath;
        }

        const normalized = normalize(rel);
        if (normalized.startsWith('..')) continue;
        paths.add(normalized);
      }
    } catch { /* skip unparseable */ }
  }

  // Also include .claude/plans files
  const plansDir = resolve(projectDir, '.claude', 'plans');
  if (existsSync(plansDir)) {
    try {
      for (const f of readdirSync(plansDir)) {
        if (f.endsWith('.md')) {
          paths.add(`.claude/plans/${f}`);
        }
      }
    } catch { /* ignore */ }
  }

  return Array.from(paths);
}

export interface SessionFilePackage {
  jsonlFiles: Array<{ relativePath: string; content: string }>;
  artifactFiles: Array<{ path: string; content: string }>;
  artifactPaths: string[];
}

// Package all session JSONL files (main + continuations + subagents) and artifact files for export
export function exportSessionFiles(
  projectDir: string,
  claudeSessionId: string,
  findContinuations: (mainJsonlPath: string) => string[] = findContinuationJsonls,
): SessionFilePackage {
  const jsonlPath = computeJsonlPath(projectDir, claudeSessionId);
  const jsonlDir = computeJsonlDir(projectDir);
  const jsonlFiles: Array<{ relativePath: string; content: string }> = [];

  if (existsSync(jsonlPath)) {
    jsonlFiles.push({
      relativePath: `${claudeSessionId}.jsonl`,
      content: readFileSync(jsonlPath, 'utf-8'),
    });

    // Subagent files for main session
    collectSubagentFiles(jsonlDir, claudeSessionId, jsonlFiles);
  }

  for (const contPath of findContinuations(jsonlPath)) {
    const relPath = contPath.startsWith(jsonlDir)
      ? contPath.slice(jsonlDir.length + 1)
      : basename(contPath);
    jsonlFiles.push({
      relativePath: relPath,
      content: readFileSync(contPath, 'utf-8'),
    });
    const contSessionId = basename(contPath, '.jsonl');
    collectSubagentFiles(jsonlDir, contSessionId, jsonlFiles);
  }

  // Extract artifact paths from all JSONL content
  const allContent = jsonlFiles.map(f => f.content).join('\n');
  const artifactPaths = extractArtifactPaths(allContent, projectDir);

  // Read artifact files from disk
  const artifactFiles: Array<{ path: string; content: string }> = [];
  for (const relPath of artifactPaths) {
    const full = resolve(projectDir, relPath);
    if (!full.startsWith(projectDir)) continue;
    if (existsSync(full)) {
      try {
        artifactFiles.push({ path: relPath, content: readFileSync(full, 'utf-8') });
      } catch { /* skip binary/unreadable */ }
    }
  }

  return { jsonlFiles, artifactFiles, artifactPaths };
}

function collectSubagentFiles(
  jsonlDir: string,
  sessionId: string,
  out: Array<{ relativePath: string; content: string }>,
): void {
  const subagentDir = join(jsonlDir, sessionId, 'subagents');
  if (!existsSync(subagentDir)) return;
  for (const file of readdirSync(subagentDir)) {
    if (!file.endsWith('.jsonl')) continue;
    out.push({
      relativePath: join(sessionId, 'subagents', file),
      content: readFileSync(join(subagentDir, file), 'utf-8'),
    });
  }
}

// ---------------------------------------------------------------------------
// Transcript lookup caches
//
// The admin session list resolves a transcript path for every session row
// every few seconds. Done naively that is a synchronous walk of every
// ~/.codex/sessions day directory per Codex row and an existsSync per
// ~/.claude/projects folder per Claude row whose transcript is not where we
// expect, which pinned the server's event loop and made PTY typing lag.
//
// Directory listings are cached and revalidated by the directory's mtime (one
// stat instead of a readdir). A listing whose mtime is very recent is not
// trusted, because a file created within the same timestamp tick would not
// change it. Filename indexes (name -> path) are rebuilt from those listings at
// most once per INDEX_TTL_MS, or immediately on a miss when the index is older
// than that, so a new transcript is found by the next lookup after the TTL.
// ---------------------------------------------------------------------------

const RECENT_MTIME_MS = 2_000;
const INDEX_TTL_MS = 1_000;
const dirCache = new Map<string, { mtimeMs: number; entries: string[] }>();

function readdirCached(dir: string): string[] | null {
  let mtimeMs: number;
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) return null;
    mtimeMs = st.mtimeMs;
  } catch {
    dirCache.delete(dir);
    return null;
  }
  const hit = dirCache.get(dir);
  if (hit && hit.mtimeMs === mtimeMs) return hit.entries;
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return null; }
  if (Date.now() - mtimeMs > RECENT_MTIME_MS) {
    if (dirCache.size > 10_000) dirCache.clear();
    dirCache.set(dir, { mtimeMs, entries });
  } else {
    dirCache.delete(dir);
  }
  return entries;
}

interface NameIndex { builtAt: number; byName: Map<string, string> }
type IndexBuilder = (root: string) => Map<string, string>;
const claudeTranscriptIndexes = new Map<string, NameIndex>();
const codexRolloutIndexes = new Map<string, NameIndex>();

function getIndex(indexes: Map<string, NameIndex>, root: string, build: IndexBuilder, forceIfStale: boolean): NameIndex {
  const now = Date.now();
  let index = indexes.get(root);
  if (!index || (forceIfStale && now - index.builtAt >= INDEX_TTL_MS) || now - index.builtAt >= INDEX_TTL_MS * 30) {
    index = { builtAt: now, byName: build(root) };
    if (indexes.size > 100) indexes.clear();
    indexes.set(root, index);
  }
  return index;
}

function lookupIndexed(indexes: Map<string, NameIndex>, root: string, build: IndexBuilder, name: string): string | null {
  let index = getIndex(indexes, root, build, false);
  let path = index.byName.get(name);
  if (path && existsSync(path)) return path;
  // Miss (or the file moved): rebuild once the index is older than the TTL.
  index = getIndex(indexes, root, build, true);
  path = index.byName.get(name);
  return path && existsSync(path) ? path : null;
}

function buildClaudeTranscriptIndex(projectsRoot: string): Map<string, string> {
  const byName = new Map<string, string>();
  for (const project of readdirCached(projectsRoot) ?? []) {
    const projectDir = join(projectsRoot, project);
    for (const file of readdirCached(projectDir) ?? []) {
      if (file.endsWith('.jsonl') && !byName.has(file)) byName.set(file, join(projectDir, file));
    }
  }
  return byName;
}

function buildCodexRolloutIndex(codexRoot: string): Map<string, string> {
  const byName = new Map<string, string>();
  const numeric = (dir: string, re: RegExp) => (readdirCached(dir) ?? []).filter(d => re.test(d)).sort().reverse();
  // Newest first, so the most recent rollout wins a (theoretical) id collision.
  for (const year of numeric(codexRoot, /^\d{4}$/)) {
    const yearDir = join(codexRoot, year);
    for (const month of numeric(yearDir, /^\d{2}$/)) {
      const monthDir = join(yearDir, month);
      for (const day of numeric(monthDir, /^\d{2}$/)) {
        const dayDir = join(monthDir, day);
        for (const file of readdirCached(dayDir) ?? []) {
          const m = ROLLOUT_ID_RE.exec(file);
          const key = m ? `${m[1].toLowerCase()}.jsonl` : file;
          if (!byName.has(key)) byName.set(key, join(dayDir, file));
        }
      }
    }
  }
  return byName;
}
