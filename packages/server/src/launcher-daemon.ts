import { claudeForkArgs, forkCodexSession } from './native-fork.js';
import WebSocket from 'ws';
import * as os from 'node:os';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import * as path from 'node:path';
import * as pty from 'node-pty';
import { execSync } from 'node:child_process';
import type {
  AgentRuntime,
  LauncherRegister,
  LauncherHeartbeat,
  LauncherSessionStarted,
  LauncherSessionOutput,
  LauncherSessionEnded,
  LauncherSessionPrUrls,
  HarnessStatusUpdate,
  ServerToLauncherMessage,
  LauncherCapabilities,
  SequencedOutput,
  SessionOutputData,
  LaunchHarnessSession,
  ImportSessionFiles,
  ImportSessionFilesResult,
  ImportAttachments,
  ImportAttachmentsResult,
  ExportSessionFiles,
  ExportSessionFilesResult,
  ReadSessionJsonl,
  ReadSessionJsonlResult,
  SyncCodebase,
  SyncCodebaseResult,
  SyncCodebaseToContainer,
  SyncCodebaseToContainerResult,
  CheckClaudeAuthResult,
  CheckContainerClaudeResult,
  LauncherHealthCheckResult,
  SendKeysResult,
  WriteSessionFileResult,
  CapturePaneResult,
  ExecInHarnessResult,
} from '@propanes/shared';
import {
  computeJsonlDir,
  exportSessionFiles as exportSessionFilesLocal,
  extractArtifactPaths,
  resolveSessionJsonlPath,
  listJsonlFiles,
  collectJsonlUnits,
  readJsonlUnitsDelta,
  filterJsonlLines,
  type JsonlUnit,
  trimJsonlDeltaTail,
  readJsonlHistoryChunk,
  jsonlHistoryState,
  addSubagentHeads,
  decodeJsonlHistoryCursor,
  DEFAULT_JSONL_HISTORY_CHUNK_BYTES,
} from './jsonl-utils.js';
import { newTranscriptCursor, scanTranscriptForPrUrls, type TranscriptScanCursor } from './pr-transcript-scan.js';
import { buildCodexArgs, resolveCodexCommand } from './codex-bin.js';
import { createPortalSession, resolvePortalConfig } from './auth-portal.js';
import { mapMessagePaths, parsePathMap } from './launcher-paths.js';
import { discoverClaudeModels, discoverCodexModels } from './model-discovery.js';

const SERVER_WS_URL = process.env.SERVER_WS_URL || 'ws://localhost:3001/ws/launcher';
const LAUNCHER_ID = process.env.LAUNCHER_ID || `launcher-${os.hostname()}`;
const LAUNCHER_NAME = process.env.LAUNCHER_NAME || os.hostname();
const LAUNCHER_AUTH_TOKEN = process.env.LAUNCHER_AUTH_TOKEN || '';
const MAX_SESSIONS = parseInt(process.env.MAX_SESSIONS || '5', 10);
const MACHINE_ID = process.env.MACHINE_ID || undefined;
const LAUNCHER_VERSION = (globalThis as any).__LAUNCHER_VERSION__ || '0.1.0';
const PATH_MAP = parsePathMap(process.env.LAUNCHER_PATH_MAP);
// Servers behind an SSO auth portal need its session cookie on the WS upgrade.
const portalConfig = resolvePortalConfig(SERVER_WS_URL);
const portalSession = portalConfig ? createPortalSession(portalConfig) : null;

const MAX_OUTPUT_LOG = 500 * 1024;
// How often a running agent's transcript is re-read for PR URLs.
const PR_SCAN_INTERVAL_MS = 10_000;

interface LocalSession {
  sessionId: string;
  ptyProcess: pty.IPty;
  outputBuffer: string;
  totalBytes: number;
  outputSeq: number;
  status: 'running' | 'completed' | 'failed' | 'killed';
  /** Where this agent's transcript lives, for PR detection. Unset for harness (docker exec) sessions. */
  transcript?: {
    cwd: string;
    runtime: AgentRuntime;
    claudeSessionId: string;
    startedAt: string;
    cursor: TranscriptScanCursor;
    /** URLs already sent to the server, so each is reported once. */
    reported: Set<string>;
  };
  prScanTimer?: ReturnType<typeof setInterval>;
}

/** Read the transcript since the last scan and report any PR URLs not yet sent. */
function reportTranscriptPrUrls(session: LocalSession, final: boolean): void {
  const t = session.transcript;
  if (!t) return;
  try {
    const jsonlPath = resolveSessionJsonlPath(
      t.cwd,
      t.cwd,
      t.runtime,
      t.claudeSessionId,
      t.startedAt,
      final ? session.status : 'running',
      process.env.AGENT_HOME || os.homedir(),
      final ? null : session.ptyProcess.pid,
    );
    const fresh = scanTranscriptForPrUrls(jsonlPath, t.cursor, final).filter((u) => !t.reported.has(u));
    if (!fresh.length) return;
    for (const u of fresh) t.reported.add(u);
    const msg: LauncherSessionPrUrls = { type: 'launcher_session_pr_urls', sessionId: session.sessionId, prUrls: fresh };
    sendToServer(msg);
  } catch (err) {
    console.error(`[launcher] transcript PR scan failed for ${session.sessionId}:`, err);
  }
}

function stopTranscriptPrScan(session: LocalSession): void {
  if (session.prScanTimer) {
    clearInterval(session.prScanTimer);
    session.prScanTimer = undefined;
  }
  reportTranscriptPrUrls(session, true);
}

const sessions = new Map<string, LocalSession>();

let ws: WebSocket | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000;
let shuttingDown = false;

function collectDiskStats(): LauncherHealthCheckResult['disks'] {
  try {
    const isLinux = process.platform === 'linux';
    const output = execSync(isLinux ? 'df -B1 -P -x tmpfs -x devtmpfs' : 'df -k -P', { stdio: 'pipe', timeout: 5_000 }).toString();
    const blockSize = isLinux ? 1 : 1024;
    return output
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => {
        const parts = line.trim().split(/\s+/);
        return {
          filesystem: parts[0],
          total: (Number(parts[1]) || 0) * blockSize,
          used: (Number(parts[2]) || 0) * blockSize,
          available: (Number(parts[3]) || 0) * blockSize,
          usePercent: Number((parts[4] || '').replace('%', '')) || 0,
          mount: parts.slice(5).join(' '),
        };
      })
      .filter((disk) => disk.mount && disk.total > 0);
  } catch {
    return [];
  }
}

function collectNetworkStats(): LauncherHealthCheckResult['network'] {
  try {
    return readFileSync('/proc/net/dev', 'utf-8')
      .trim()
      .split('\n')
      .slice(2)
      .map((line) => {
        const [ifaceRaw, valuesRaw] = line.split(':');
        const values = valuesRaw.trim().split(/\s+/).map((v) => Number(v) || 0);
        return {
          interface: ifaceRaw.trim(),
          rxBytes: values[0] || 0,
          txBytes: values[8] || 0,
        };
      })
      .filter((net) => net.interface !== 'lo');
  } catch {
    return [];
  }
}

// Profile names follow `<mode>-<perms>` (see packages/shared/src/constants.ts).
const PIPE_PROFILES = new Set<string>([
  'headless-yolo',
  'headless-stream-yolo',
  'headless-stream-require',
]);
const SKIP_PROFILES = new Set<string>([
  'interactive-yolo',
  'headless-yolo',
  'headless-stream-yolo',
]);
const STREAM_PROFILES = new Set<string>([
  'headless-stream-yolo',
  'headless-stream-require',
]);

function buildAgentCommand(
  runtime: AgentRuntime,
  prompt: string,
  permissionProfile: string,
  allowedTools?: string | null,
  claudeSessionId?: string,
  resumeSessionId?: string,
  forkSessionId?: string,
  model?: string,
): { command: string; args: string[] } {
  if (runtime === 'codex') {
    const command = resolveCodexCommand();
    // Codex has no interactive/headless/stream separation the way claude does —
    // `exec` is the only headless subcommand and it's one-shot. The stream
    // profiles fall back to `exec` too (codex doesn't yet expose a
    // bidirectional JSON protocol we can drive from here). A resumeSessionId
    // (the rollout UUID) continues the thread natively via `codex resume`.
    const args = buildCodexArgs({
      pipe: PIPE_PROFILES.has(permissionProfile),
      skip: SKIP_PROFILES.has(permissionProfile),
      prompt,
      resumeSessionId,
      model,
    });
    return { command, args };
  }

  // When resuming, use --resume — no --session-id (it conflicts)
  if (resumeSessionId || forkSessionId) {
    const args = forkSessionId ? claudeForkArgs(forkSessionId, claudeSessionId) : ['--resume', resumeSessionId!];
    if (SKIP_PROFILES.has(permissionProfile)) {
      args.push('--dangerously-skip-permissions');
    }
    if (permissionProfile === 'headless-yolo') {
      args.push('--output-format', 'stream-json', '--verbose');
    }
    if (STREAM_PROFILES.has(permissionProfile)) {
      args.push('--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose');
    }
    if (prompt) args.push(prompt);
    return { command: process.env.CLAUDE_BIN || 'claude', args };
  }

  switch (permissionProfile) {
    case 'interactive-require': {
      const args: string[] = [];
      if (claudeSessionId) args.push('--session-id', claudeSessionId);
      if (allowedTools) args.push('--allowedTools', allowedTools);
      if (prompt) args.push(prompt);
      return { command: process.env.CLAUDE_BIN || 'claude', args };
    }
    case 'interactive-yolo': {
      const args: string[] = ['--dangerously-skip-permissions'];
      if (claudeSessionId) args.push('--session-id', claudeSessionId);
      if (allowedTools) args.push('--allowedTools', allowedTools);
      if (prompt) args.push(prompt);
      return { command: process.env.CLAUDE_BIN || 'claude', args };
    }
    case 'headless-yolo': {
      const args = ['-p', prompt, '--dangerously-skip-permissions'];
      if (claudeSessionId) args.push('--session-id', claudeSessionId);
      if (allowedTools) args.push('--allowedTools', allowedTools);
      return { command: process.env.CLAUDE_BIN || 'claude', args };
    }
    case 'headless-stream-yolo':
    case 'headless-stream-require': {
      const args = [
        '--print',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--include-partial-messages',
        '--verbose',
      ];
      if (SKIP_PROFILES.has(permissionProfile)) {
        args.push('--dangerously-skip-permissions');
      }
      if (prompt) args.push(prompt);
      if (claudeSessionId) args.push('--session-id', claudeSessionId);
      if (allowedTools) args.push('--allowedTools', allowedTools);
      return { command: process.env.CLAUDE_BIN || 'claude', args };
    }
    case 'plain': {
      return { command: process.env.SHELL || '/bin/bash', args: [] };
    }
    default: {
      throw new Error(`Unknown permission profile: ${permissionProfile}. Known: interactive-require | interactive-yolo | headless-yolo | headless-stream-yolo | headless-stream-require | plain.`);
    }
  }
}

function sendToServer(data: unknown): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function sendSequenced(session: LocalSession, content: SessionOutputData): void {
  session.outputSeq++;
  const msg: SequencedOutput = {
    type: 'sequenced_output',
    sessionId: session.sessionId,
    seq: session.outputSeq,
    content,
    timestamp: new Date().toISOString(),
  };

  const outMsg: LauncherSessionOutput = {
    type: 'launcher_session_output',
    sessionId: session.sessionId,
    output: msg,
  };
  sendToServer(outMsg);
}

function spawnSession(params: {
  sessionId: string;
  prompt: string;
  cwd: string;
  runtime?: AgentRuntime;
  permissionProfile: string;
  model?: string;
  allowedTools?: string | null;
  claudeSessionId?: string;
  resumeSessionId?: string;
  forkSessionId?: string;
  forkStartedAt?: string;
  cols: number;
  rows: number;
}): void {
  const { sessionId, runtime = 'claude', permissionProfile, allowedTools, claudeSessionId: requestedNativeId, resumeSessionId: requestedResumeId, forkSessionId, forkStartedAt, cols, rows } = params;

  // NFC-normalize: decomposed unicode (NFD) crossing a wrap boundary crashes
  // Claude Code's TUI with "Failed to find wrapped line in text".
  const prompt = (params.prompt || '').normalize('NFC');
  // Resolve ~ to actual home directory, and fall back to home if cwd doesn't exist
  let cwd = params.cwd;
  if (cwd === '~' || cwd.startsWith('~/')) {
    cwd = cwd === '~' ? os.homedir() : cwd.replace(/^~/, os.homedir());
  }
  if (!existsSync(cwd)) cwd = os.homedir();

  if (sessions.has(sessionId)) {
    console.log(`[launcher] Session ${sessionId} already running`);
    return;
  }

  const forkId = runtime === 'codex' && forkSessionId !== undefined ? forkCodexSession(forkSessionId, cwd, forkStartedAt) : undefined;
  const claudeSessionId = forkId || requestedNativeId;
  const resumeSessionId = forkId || requestedResumeId;

  const { command, args } = buildAgentCommand(runtime, prompt, permissionProfile, allowedTools, claudeSessionId, resumeSessionId, forkSessionId, params.model);

  if (params.model && runtime !== 'codex' && permissionProfile !== 'plain') args.unshift('--model', params.model);

  console.log(`[launcher] Spawning session ${sessionId}: runtime=${runtime}, command=${command}, profile=${permissionProfile}, cwd=${cwd}`);

  const ptyProcess = pty.spawn(command, args, {
    name: 'xterm-256color',
    cols,
    rows,
    cwd,
    env: { ...process.env, TERM: 'xterm-256color' } as Record<string, string>,
  });

  const session: LocalSession = {
    sessionId,
    ptyProcess,
    outputBuffer: '',
    totalBytes: 0,
    outputSeq: 0,
    status: 'running',
  };
  sessions.set(sessionId, session);

  // A resume keeps writing to the resumed UUID's transcript.
  const transcriptId = claudeSessionId || resumeSessionId;
  if (transcriptId) {
    session.transcript = {
      cwd,
      runtime,
      claudeSessionId: transcriptId,
      startedAt: new Date().toISOString(),
      cursor: newTranscriptCursor(),
      reported: new Set(),
    };
    session.prScanTimer = setInterval(() => reportTranscriptPrUrls(session, false), PR_SCAN_INTERVAL_MS);
  }

  const started: LauncherSessionStarted = {
    type: 'launcher_session_started',
    sessionId,
    ...(forkSessionId !== undefined && claudeSessionId ? { claudeSessionId } : {}),
    pid: ptyProcess.pid,
  };
  sendToServer(started);

  ptyProcess.onData((data: string) => {
    session.outputBuffer += data;
    session.totalBytes += Buffer.byteLength(data);
    if (session.outputBuffer.length > MAX_OUTPUT_LOG) {
      session.outputBuffer = session.outputBuffer.slice(-MAX_OUTPUT_LOG);
    }
    sendSequenced(session, { kind: 'output', data });
  });

  ptyProcess.onExit(({ exitCode }) => {
    session.status = exitCode === 0 ? 'completed' : 'failed';
    sendSequenced(session, { kind: 'exit', exitCode, status: session.status });
    stopTranscriptPrScan(session);

    const ended: LauncherSessionEnded = {
      type: 'launcher_session_ended',
      sessionId,
      exitCode,
      status: session.status,
      outputLog: session.outputBuffer.slice(-MAX_OUTPUT_LOG),
    };
    sendToServer(ended);
    sessions.delete(sessionId);
  });

}

function handleImportSessionFiles(msg: ImportSessionFiles): void {
  const { sessionId, claudeSessionId, projectDir, jsonlFiles, artifactFiles } = msg;
  try {
    const jsonlDir = computeJsonlDir(projectDir);
    let jsonlWritten = 0;
    for (const f of jsonlFiles) {
      const target = path.join(jsonlDir, f.relativePath);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, f.content, 'utf-8');
      jsonlWritten++;
    }

    let artifactWritten = 0;
    // Resolve cwd — same as spawnSession logic
    let cwd = projectDir;
    if (cwd === '~' || cwd.startsWith('~/')) {
      cwd = cwd === '~' ? os.homedir() : cwd.replace(/^~/, os.homedir());
    }
    for (const f of artifactFiles) {
      const normalized = path.normalize(f.path);
      if (normalized.startsWith('..') || path.isAbsolute(normalized)) continue;
      const target = path.join(cwd, normalized);
      if (!target.startsWith(cwd)) continue;
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, f.content, 'utf-8');
      artifactWritten++;
    }

    const result: ImportSessionFilesResult = {
      type: 'import_session_files_result',
      sessionId,
      ok: true,
      jsonlFilesWritten: jsonlWritten,
      artifactFilesWritten: artifactWritten,
    };
    sendToServer(result);
    console.log(`[launcher] Imported ${jsonlWritten} JSONL + ${artifactWritten} artifact files for session ${sessionId}`);
  } catch (err: any) {
    const result: ImportSessionFilesResult = {
      type: 'import_session_files_result',
      sessionId,
      ok: false,
      jsonlFilesWritten: 0,
      artifactFilesWritten: 0,
      error: err.message,
    };
    sendToServer(result);
  }
}

// Land feedback attachments on this machine so the /tmp/<filename> paths the
// server baked into the prompt resolve here too. Filenames are server-minted
// ULIDs, but they arrive over the wire — refuse anything with a path separator
// so a hostile filename can't escape destDir.
function handleImportAttachments(msg: ImportAttachments): void {
  const { sessionId, destDir, files } = msg;
  const written: string[] = [];
  try {
    mkdirSync(destDir, { recursive: true });
    for (const f of files) {
      const base = path.basename(f.filename);
      if (!base || base !== f.filename || base === '.' || base === '..') {
        console.warn(`[launcher] Skipping attachment with unsafe filename: ${f.filename}`);
        continue;
      }
      const target = path.join(destDir, base);
      // Replace rather than write through: if a launcher shares a host with the
      // server, the destination may already be the server's symlink into its
      // uploads dir, and writing through it would edit the original.
      try { unlinkSync(target); } catch { /* nothing there */ }
      writeFileSync(target, Buffer.from(f.contentBase64, 'base64'));
      written.push(target);
    }
    const result: ImportAttachmentsResult = {
      type: 'import_attachments_result',
      sessionId,
      ok: true,
      written,
    };
    sendToServer(result);
    console.log(`[launcher] Imported ${written.length} attachment(s) for session ${sessionId} into ${destDir}`);
  } catch (err: any) {
    const result: ImportAttachmentsResult = {
      type: 'import_attachments_result',
      sessionId,
      ok: false,
      written,
      error: err.message,
    };
    sendToServer(result);
  }
}

function handleExportSessionFiles(msg: ExportSessionFiles): void {
  const { sessionId, claudeSessionId, projectDir, artifactPaths } = msg;
  try {
    // Resolve ~ in projectDir
    let resolvedDir = projectDir;
    if (resolvedDir === '~' || resolvedDir.startsWith('~/')) {
      resolvedDir = resolvedDir === '~' ? os.homedir() : resolvedDir.replace(/^~/, os.homedir());
    }

    const pkg = exportSessionFilesLocal(resolvedDir, claudeSessionId);

    // If caller also requested specific artifact paths (beyond what JSONL parsing found),
    // add those too
    if (artifactPaths.length > 0) {
      const extraPaths = extractArtifactPaths('', resolvedDir); // plans dir only
      const existingPaths = new Set(pkg.artifactFiles.map(f => f.path));
      for (const relPath of artifactPaths) {
        if (existingPaths.has(relPath)) continue;
        const normalized = path.normalize(relPath);
        if (normalized.startsWith('..') || path.isAbsolute(normalized)) continue;
        const full = path.join(resolvedDir, normalized);
        if (!full.startsWith(resolvedDir)) continue;
        if (existsSync(full)) {
          try {
            pkg.artifactFiles.push({ path: relPath, content: readFileSync(full, 'utf-8') });
          } catch { /* skip */ }
        }
      }
    }

    const result: ExportSessionFilesResult = {
      type: 'export_session_files_result',
      sessionId,
      ok: true,
      jsonlFiles: pkg.jsonlFiles,
      artifactFiles: pkg.artifactFiles,
    };
    sendToServer(result);
    console.log(`[launcher] Exported ${pkg.jsonlFiles.length} JSONL + ${pkg.artifactFiles.length} artifact files for session ${sessionId}`);
  } catch (err: any) {
    const result: ExportSessionFilesResult = {
      type: 'export_session_files_result',
      sessionId,
      ok: false,
      error: err.message,
    };
    sendToServer(result);
  }
}

function decodeJsonlCursor(cursor: string): Record<string, number> | null {
  if (cursor === 'init') return null;
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8'));
    if (decoded?.v !== 1 || !decoded.o || typeof decoded.o !== 'object') return null;
    const offsets: Record<string, number> = {};
    for (const [key, value] of Object.entries(decoded.o)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) offsets[key] = value;
    }
    return offsets;
  } catch {
    return null;
  }
}

function injectSubagentId(line: string, subagentId?: string): string {
  if (!subagentId) return line;
  try {
    return JSON.stringify({ ...JSON.parse(line), _subagentId: subagentId });
  } catch {
    return line;
  }
}

/** Serve transcript deltas from the launcher's private agent-home disk. */
function handleReadSessionJsonl(msg: ReadSessionJsonl): void {
  const pending = (): ReadSessionJsonlResult => ({
    type: 'read_session_jsonl_result',
    sessionId: msg.sessionId,
    ok: true,
    pending: true,
    cursor: msg.cursor,
    reset: false,
    order: [],
    files: [],
  });
  try {
    const jsonlPath = resolveSessionJsonlPath(
      msg.projectDir,
      msg.cwd,
      msg.runtime,
      msg.claudeSessionId,
      msg.startedAt,
      msg.status,
      process.env.AGENT_HOME || os.homedir(),
      sessions.get(msg.targetSessionId)?.ptyProcess.pid,
    );
    if (!jsonlPath || !existsSync(jsonlPath)) {
      sendToServer(pending());
      return;
    }

    const isCodex = msg.runtime === 'codex';
    const isLive = msg.status === 'running' || msg.status === 'pending';
    const splitLines = (value: string) => isCodex
      ? value.split('\n').filter((line) => line.trim())
      : filterJsonlLines(value);

    let units: JsonlUnit[];
    if (msg.fileFilter && !isCodex) {
      const target = listJsonlFiles(jsonlPath).find((file) => file.id === msg.fileFilter);
      if (!target || !existsSync(target.filePath)) {
        sendToServer(pending());
        return;
      }
      const baseDir = path.dirname(jsonlPath);
      const key = target.filePath.startsWith(baseDir + path.sep)
        ? target.filePath.slice(baseDir.length + 1)
        : target.filePath;
      units = [{ key, path: target.filePath }];
    } else {
      units = collectJsonlUnits(jsonlPath, isCodex);
    }

    if (msg.history) {
      const floor = decodeJsonlHistoryCursor(msg.history);
      if (!floor) throw new Error('Malformed history cursor');
      const page = readJsonlHistoryChunk(units, floor, msg.historyBytes || DEFAULT_JSONL_HISTORY_CHUNK_BYTES);
      sendToServer({
        type: 'read_session_jsonl_result',
        sessionId: msg.sessionId,
        ok: true,
        historyPage: true,
        order: units.map((unit) => unit.key),
        files: page.chunks
          .map((chunk) => ({
            key: chunk.unit.key,
            lines: splitLines(chunk.text).map((line) => injectSubagentId(line, chunk.unit.subagentId)).join('\n'),
          }))
          .filter((file) => file.lines.length > 0),
        earlierBytes: page.remainingBytes,
        ...(page.cursor ? { historyCursor: page.cursor } : {}),
      });
      return;
    }

    // Bounded read — see readJsonlUnitsDelta. A tail request trims the
    // snapshot below, so it needs the whole (already capped) snapshot at once.
    const delta = readJsonlUnitsDelta(units, decodeJsonlCursor(msg.cursor), {
      consumePartial: !isLive,
      unpagedSnapshot: !!msg.tail && msg.tail > 0,
    });
    // A tail request keeps only the newest lines of the snapshot; the rest
    // stays loadable as history.
    trimJsonlDeltaTail(delta, msg.tail || 0, isCodex);
    addSubagentHeads(delta, units);
    const reset = delta.reset;
    const result = {
      newOffsets: delta.newOffsets,
      chunks: delta.chunks.map((chunk) => ({
        key: chunk.unit.key,
        subagentId: chunk.unit.subagentId,
        lines: splitLines(chunk.text),
      })),
    };
    const history = reset ? jsonlHistoryState(units, delta.floorOffsets) : null;

    const response: ReadSessionJsonlResult = {
      type: 'read_session_jsonl_result',
      sessionId: msg.sessionId,
      ok: true,
      cursor: Buffer.from(JSON.stringify({ v: 1, o: result.newOffsets })).toString('base64url'),
      reset,
      order: units.map((unit) => unit.key),
      files: result.chunks
        .filter((chunk) => chunk.lines.length > 0)
        .map((chunk) => ({
          key: chunk.key,
          lines: chunk.lines.map((line) => injectSubagentId(line, chunk.subagentId)).join('\n'),
        })),
      ...(delta.more ? { more: true } : {}),
      ...(delta.skippedBytes > 0 ? { skippedBytes: delta.skippedBytes } : {}),
      ...(history ? { earlierBytes: history.remainingBytes } : {}),
      ...(history?.cursor ? { historyCursor: history.cursor } : {}),
    };
    sendToServer(response);
  } catch (err: any) {
    sendToServer({
      type: 'read_session_jsonl_result',
      sessionId: msg.sessionId,
      ok: false,
      error: err?.message || 'Failed to read transcript',
    });
  }
}

function handleSyncCodebase(msg: SyncCodebase): void {
  const { sessionId, branch, projectDir, gitRemoteUrl } = msg;
  try {
    let cwd = projectDir;
    if (cwd === '~' || cwd.startsWith('~/')) {
      cwd = cwd === '~' ? os.homedir() : cwd.replace(/^~/, os.homedir());
    }
    if (!existsSync(cwd)) {
      throw new Error(`Project directory ${cwd} does not exist`);
    }

    execSync(`git fetch "${gitRemoteUrl}" "${branch}"`, { cwd, stdio: 'pipe', timeout: 120_000 });
    execSync(`git checkout FETCH_HEAD --force`, { cwd, stdio: 'pipe', timeout: 30_000 });

    const result: SyncCodebaseResult = { type: 'sync_codebase_result', sessionId, ok: true };
    sendToServer(result);
    console.log(`[launcher] Synced codebase for session ${sessionId}: branch=${branch}`);
  } catch (err: any) {
    const result: SyncCodebaseResult = {
      type: 'sync_codebase_result',
      sessionId,
      ok: false,
      error: err.message?.slice(0, 500),
    };
    sendToServer(result);
    console.error(`[launcher] Failed to sync codebase for session ${sessionId}:`, err.message);
  }
}

function handleSyncCodebaseToContainer(msg: SyncCodebaseToContainer): void {
  const { sessionId, harnessConfigId, branch, gitRemoteUrl, containerPath, composeDir, serviceName } = msg;
  const svc = serviceName || 'pw-server';
  const projectName = `pw-${harnessConfigId}`.toLowerCase();

  try {
    // Clone to a temp directory on the host
    const tmpDir = execSync('mktemp -d', { stdio: 'pipe' }).toString().trim();
    try {
      console.log(`[launcher] Cloning ${branch} from ${gitRemoteUrl} to ${tmpDir}/project...`);
      execSync(`git clone --branch "${branch}" --depth 1 "${gitRemoteUrl}" "${tmpDir}/project"`, {
        stdio: 'pipe',
        timeout: 120_000,
      });

      // Get the container ID for the service
      const containerId = execSync(
        `docker compose -p ${projectName} ps -q ${svc}`,
        { stdio: 'pipe', timeout: 10_000, cwd: composeDir || undefined },
      ).toString().trim();

      if (!containerId) {
        throw new Error(`No running container found for service ${svc} in project ${projectName}`);
      }

      // Ensure target directory exists in container
      execSync(`docker exec "${containerId}" mkdir -p "${containerPath}"`, {
        stdio: 'pipe',
        timeout: 10_000,
      });

      // Copy project files into container
      console.log(`[launcher] Copying project files to container ${containerId}:${containerPath}...`);
      execSync(`docker cp "${tmpDir}/project/." "${containerId}:${containerPath}"`, {
        stdio: 'pipe',
        timeout: 120_000,
      });

      const result: SyncCodebaseToContainerResult = {
        type: 'sync_codebase_to_container_result',
        sessionId,
        ok: true,
      };
      sendToServer(result);
      console.log(`[launcher] Synced codebase to container for session ${sessionId}`);
    } finally {
      try { execSync(`rm -rf "${tmpDir}"`, { stdio: 'pipe' }); } catch {}
    }
  } catch (err: any) {
    const result: SyncCodebaseToContainerResult = {
      type: 'sync_codebase_to_container_result',
      sessionId,
      ok: false,
      error: err.message?.slice(0, 500),
    };
    sendToServer(result);
    console.error(`[launcher] Failed to sync codebase to container for session ${sessionId}:`, err.message);
  }
}

function handleServerMessage(msg: ServerToLauncherMessage): void {
  switch (msg.type) {
    case 'launcher_registered':
      if (msg.ok) {
        console.log(`[launcher] Registered with server`);
      } else {
        console.error(`[launcher] Registration failed: ${msg.error}`);
      }
      break;

    case 'launch_session':
      try {
        spawnSession({
          sessionId: msg.sessionId,
          prompt: msg.prompt,
          cwd: msg.cwd,
          runtime: msg.runtime || 'claude',
          permissionProfile: msg.permissionProfile,
          model: msg.model,
          allowedTools: msg.allowedTools,
          claudeSessionId: msg.claudeSessionId,
          resumeSessionId: msg.resumeSessionId,
          forkSessionId: msg.forkSessionId,
          forkStartedAt: msg.forkStartedAt,
          cols: msg.cols,
          rows: msg.rows,
        });
      } catch {
        sendToServer({ type: 'launcher_session_ended', sessionId: msg.sessionId, exitCode: -1, status: 'failed', outputLog: 'Native fork or session startup failed. The parent conversation is unchanged.' });
      }
      break;

    case 'kill_session': {
      const session = sessions.get(msg.sessionId);
      if (session && session.status === 'running') {
        session.status = 'killed';
        session.ptyProcess.kill();
      }
      break;
    }

    case 'resize_session': {
      const session = sessions.get(msg.sessionId);
      if (session && session.status === 'running') {
        session.ptyProcess.resize(msg.cols, msg.rows);
      }
      break;
    }

    case 'input_to_session': {
      const session = sessions.get(msg.sessionId);
      if (!session || session.status !== 'running') break;
      const input = msg.input;
      if ('data' in input && input.data) {
        session.ptyProcess.write(input.data);
      } else if ('content' in input) {
        const content = input.content;
        if (content.kind === 'input' && content.data) {
          session.ptyProcess.write(content.data);
        } else if (content.kind === 'resize' && content.cols && content.rows) {
          session.ptyProcess.resize(content.cols, content.rows);
        } else if (content.kind === 'kill') {
          session.status = 'killed';
          session.ptyProcess.kill();
        }
      }
      break;
    }

    case 'start_harness': {
      console.log(`[launcher] Starting harness ${msg.harnessConfigId}`);
      try {
        // Build env vars for docker compose
        const env: Record<string, string> = { ...msg.envVars };
        if (msg.appImage) env.APP_IMAGE = msg.appImage;
        if (msg.appPort) env.APP_PORT = String(msg.appPort);
        if (msg.appInternalPort) env.APP_INTERNAL_PORT = String(msg.appInternalPort);
        if (msg.serverPort) env.SERVER_PORT = String(msg.serverPort);
        if (msg.browserMcpPort) env.BROWSER_MCP_PORT = String(msg.browserMcpPort);
        if (msg.targetAppUrl) env.TARGET_APP_URL = msg.targetAppUrl;
        env.HARNESS_CONFIG_ID = msg.harnessConfigId;

        const claudeHome = msg.claudeHomePath || path.join(os.homedir(), '.claude');
        if (existsSync(claudeHome)) {
          env.CLAUDE_HOME = claudeHome;
        }
        if (msg.anthropicApiKey) {
          env.ANTHROPIC_API_KEY = msg.anthropicApiKey;
        }

        const projectName = `pw-${msg.harnessConfigId}`.toLowerCase();
        env.COMPOSE_PROJECT_NAME = projectName;
        const envStr = Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ');
        const cwd = msg.composeDir || undefined;

        // Tear down any leftover containers/ports from a previous run
        try {
          execSync(`docker compose -p ${projectName} down --remove-orphans`, { stdio: 'pipe', timeout: 60_000, cwd });
        } catch {}

        execSync(`${envStr} docker compose up -d --remove-orphans`, { stdio: 'pipe', timeout: 300_000, cwd });

        const status: HarnessStatusUpdate = {
          type: 'harness_status',
          harnessConfigId: msg.harnessConfigId,
          status: 'running',
        };
        sendToServer(status);
      } catch (err: any) {
        console.error(`[launcher] Failed to start harness:`, err.message);
        const status: HarnessStatusUpdate = {
          type: 'harness_status',
          harnessConfigId: msg.harnessConfigId,
          status: 'error',
          errorMessage: err.message?.slice(0, 500),
        };
        sendToServer(status);
      }
      break;
    }

    case 'stop_harness': {
      console.log(`[launcher] Stopping harness ${msg.harnessConfigId}`);
      try {
        const cwd = msg.composeDir || undefined;
        const projectName = `pw-${msg.harnessConfigId}`.toLowerCase();
        execSync(`docker compose -p ${projectName} down --remove-orphans`, { stdio: 'pipe', timeout: 60_000, cwd });
        const status: HarnessStatusUpdate = {
          type: 'harness_status',
          harnessConfigId: msg.harnessConfigId,
          status: 'stopped',
        };
        sendToServer(status);
      } catch (err: any) {
        console.error(`[launcher] Failed to stop harness:`, err.message);
        const status: HarnessStatusUpdate = {
          type: 'harness_status',
          harnessConfigId: msg.harnessConfigId,
          status: 'error',
          errorMessage: `Stop failed: ${err.message?.slice(0, 500)}`,
        };
        sendToServer(status);
      }
      break;
    }

    case 'import_session_files':
      handleImportSessionFiles(msg);
      break;

    case 'import_attachments':
      handleImportAttachments(msg);
      break;

    case 'export_session_files':
      handleExportSessionFiles(msg);
      break;

    case 'read_session_jsonl':
      handleReadSessionJsonl(msg);
      break;

    case 'sync_codebase':
      handleSyncCodebase(msg);
      break;

    case 'sync_codebase_to_container':
      handleSyncCodebaseToContainer(msg);
      break;

    case 'restart_launcher': {
      console.log('[launcher] Restart requested, exiting for systemd restart...');
      shutdown();
      break;
    }

    case 'check_claude_auth': {
      const claudeHome = msg.claudeHomePath || path.join(os.homedir(), '.claude');
      const result: CheckClaudeAuthResult = {
        type: 'check_claude_auth_result',
        sessionId: msg.sessionId,
        hasClaudeDir: false,
        hasCredentials: false,
      };
      try {
        result.hasClaudeDir = existsSync(claudeHome);
        if (result.hasClaudeDir) {
          const credFiles = ['.credentials.json', 'credentials.json', 'auth.json'];
          result.hasCredentials = credFiles.some(f => existsSync(path.join(claudeHome, f)));
        }
        try {
          result.claudeVersion = execSync('claude --version', { stdio: 'pipe', timeout: 10_000 }).toString().trim();
        } catch {}
      } catch (err: any) {
        result.error = err.message;
      }
      sendToServer(result);
      break;
    }

    case 'discover_models': {
      // Runs as this launcher's account, so the list reflects its own logins.
      const discover = msg.runtime === 'codex' ? discoverCodexModels : discoverClaudeModels;
      discover({ timeoutMs: 20_000 })
        .then((models) => sendToServer({ type: 'discover_models_result', sessionId: msg.sessionId, models }))
        .catch((err: Error) => sendToServer({ type: 'discover_models_result', sessionId: msg.sessionId, error: err.message }));
      break;
    }

    case 'check_container_claude': {
      const projectName = `pw-${msg.harnessConfigId}`.toLowerCase();
      const svc = msg.serviceName || 'pw-server';
      const cwd = msg.composeDir || undefined;
      const result: CheckContainerClaudeResult = {
        type: 'check_container_claude_result',
        sessionId: msg.sessionId,
        hasClaudeCli: false,
        hasCredentials: false,
      };
      try {
        const versionOut = execSync(
          `docker compose -p ${projectName} exec -T ${svc} claude --version`,
          { stdio: 'pipe', timeout: 15_000, cwd },
        ).toString().trim();
        result.hasClaudeCli = true;
        result.claudeVersion = versionOut;
      } catch {}
      try {
        const credCheck = execSync(
          `docker compose -p ${projectName} exec -T ${svc} sh -c 'test -f /root/.claude/.credentials.json || test -f /root/.claude/credentials.json || test -f /root/.claude/auth.json'`,
          { stdio: 'pipe', timeout: 10_000, cwd },
        );
        result.hasCredentials = true;
      } catch {}
      sendToServer(result);
      break;
    }

    case 'health_check': {
      const result: LauncherHealthCheckResult = {
        type: 'health_check_result',
        sessionId: msg.sessionId,
        uptime: process.uptime(),
        nodeVersion: process.version,
        launcherVersion: LAUNCHER_VERSION,
        platform: os.platform(),
        arch: os.arch(),
        cpu: { cores: os.cpus().length, loadAverage: os.loadavg() },
        memory: { total: os.totalmem(), free: os.freemem() },
        disks: collectDiskStats(),
        network: collectNetworkStats(),
        activeSessions: sessions.size,
        capabilities: {
          maxSessions: MAX_SESSIONS,
          nativeForks: true,
          hasClaudeCli: false,
          hasDocker: false,
        },
        claudeHomeExists: existsSync(path.join(os.homedir(), '.claude')),
      };
      try { execSync('claude --version', { stdio: 'pipe', timeout: 5_000 }); result.capabilities.hasClaudeCli = true; result.claudeCliVersion = execSync('claude --version', { stdio: 'pipe', timeout: 5_000 }).toString().trim(); } catch {}
      try { result.dockerVersion = execSync('docker --version', { stdio: 'pipe', timeout: 5_000 }).toString().trim(); result.capabilities.hasDocker = true; } catch {}
      sendToServer(result);
      break;
    }

    case 'send_keys': {
      const targetSession = sessions.get(msg.targetSessionId);
      if (targetSession && targetSession.status === 'running') {
        targetSession.ptyProcess.write(msg.keys.normalize('NFC'));
        if (msg.enter !== false) {
          // Codex keeps treating Enter as a newline for 120 ms after a burst
          // of typed text, timed from when it ingests the text; leave a margin
          // for a TUI that is busy rendering (see tmux-pty SEND_KEYS_ENTER_DELAY_MS).
          setTimeout(() => targetSession.ptyProcess.write('\r'), 400);
        }
        const result: SendKeysResult = { type: 'send_keys_result', sessionId: msg.sessionId, ok: true };
        sendToServer(result);
      } else {
        const result: SendKeysResult = { type: 'send_keys_result', sessionId: msg.sessionId, ok: false, error: 'Session not found or not running' };
        sendToServer(result);
      }
      break;
    }

    case 'write_file': {
      // Drag-and-drop upload for a session on this launcher: materialize the
      // file in the host temp dir so the pasted path resolves here.
      try {
        const filename = path.basename(msg.filename || 'file');
        const destPath = path.join(os.tmpdir(), filename);
        // Replace rather than write through. When a launcher shares a host with
        // the API server, the destination is already the server's symlink into
        // its uploads dir, and writing through it would edit the stored original.
        try { unlinkSync(destPath); } catch { /* nothing there */ }
        writeFileSync(destPath, Buffer.from(msg.contentBase64, 'base64'));
        const result: WriteSessionFileResult = { type: 'write_file_result', sessionId: msg.sessionId, ok: true, path: destPath };
        sendToServer(result);
      } catch (err: any) {
        const result: WriteSessionFileResult = { type: 'write_file_result', sessionId: msg.sessionId, ok: false, error: err.message };
        sendToServer(result);
      }
      break;
    }

    case 'capture_pane': {
      const targetSession = sessions.get(msg.targetSessionId);
      if (targetSession) {
        const content = targetSession.outputBuffer.slice(-(msg.lastN ? msg.lastN * 200 : 10000));
        const result: CapturePaneResult = { type: 'capture_pane_result', sessionId: msg.sessionId, ok: true, content };
        sendToServer(result);
      } else {
        const result: CapturePaneResult = { type: 'capture_pane_result', sessionId: msg.sessionId, ok: false, error: 'Session not found' };
        sendToServer(result);
      }
      break;
    }

    case 'exec_in_harness': {
      const projectName = `pw-${msg.harnessConfigId}`.toLowerCase();
      const svc = msg.serviceName || 'pw-server';
      const cwd = msg.composeDir || undefined;
      const timeoutMs = msg.timeout || 60_000;
      try {
        const output = execSync(
          `docker compose -p ${projectName} exec -T ${svc} sh -c ${JSON.stringify(msg.command)}`,
          { stdio: 'pipe', timeout: timeoutMs, cwd },
        ).toString();
        const result: ExecInHarnessResult = {
          type: 'exec_in_harness_result',
          sessionId: msg.sessionId,
          ok: true,
          output: output.slice(0, 10_000),
          exitCode: 0,
        };
        sendToServer(result);
      } catch (err: any) {
        const result: ExecInHarnessResult = {
          type: 'exec_in_harness_result',
          sessionId: msg.sessionId,
          ok: false,
          output: (err.stdout?.toString() || '').slice(0, 10_000),
          exitCode: err.status ?? 1,
          error: err.message?.slice(0, 500),
        };
        sendToServer(result);
      }
      break;
    }

    case 'launch_harness_session': {
      const { sessionId, harnessConfigId, prompt, composeDir, serviceName, runtime, permissionProfile, containerCwd, claudeSessionId, anthropicApiKey, cols, rows } = msg;
      const svc = serviceName || 'pw-server';

      console.log(`[launcher] Launching harness session ${sessionId} in ${composeDir || harnessConfigId}/${svc}${containerCwd ? ` (cwd=${containerCwd})` : ''}`);

      if (sessions.has(sessionId)) {
        console.log(`[launcher] Session ${sessionId} already running`);
        break;
      }

      const { command: innerCmd, args: innerArgs } = buildAgentCommand(runtime || 'claude', prompt, permissionProfile, undefined, claudeSessionId, undefined, undefined, msg.model);
      if (msg.model && runtime !== 'codex' && permissionProfile !== 'plain') innerArgs.unshift('--model', msg.model);
      const execFlags: string[] = [];
      if (containerCwd) execFlags.push('-w', containerCwd);
      if (anthropicApiKey) execFlags.push('-e', `ANTHROPIC_API_KEY=${anthropicApiKey}`);
      const projectName = `pw-${harnessConfigId}`.toLowerCase();
      const dockerArgs = composeDir
        ? ['compose', '--project-directory', composeDir, '-p', projectName, 'exec', ...execFlags, svc, innerCmd, ...innerArgs]
        : ['compose', '-p', projectName, 'exec', ...execFlags, svc, innerCmd, ...innerArgs];

      const ptyProcess = pty.spawn('docker', dockerArgs, {
        name: 'xterm-256color',
        cols,
        rows,
        env: { ...process.env, TERM: 'xterm-256color' } as Record<string, string>,
      });

      const session: LocalSession = {
        sessionId,
        ptyProcess,
        outputBuffer: '',
        totalBytes: 0,
        outputSeq: 0,
        status: 'running',
      };
      sessions.set(sessionId, session);

      const started: LauncherSessionStarted = {
        type: 'launcher_session_started',
        sessionId,
        pid: ptyProcess.pid,
      };
      sendToServer(started);

      ptyProcess.onData((data: string) => {
        session.outputBuffer += data;
        session.totalBytes += Buffer.byteLength(data);
        if (session.outputBuffer.length > MAX_OUTPUT_LOG) {
          session.outputBuffer = session.outputBuffer.slice(-MAX_OUTPUT_LOG);
        }
        sendSequenced(session, { kind: 'output', data });
      });

      ptyProcess.onExit(({ exitCode }) => {
        session.status = exitCode === 0 ? 'completed' : 'failed';
        sendSequenced(session, { kind: 'exit', exitCode, status: session.status });

        const ended: LauncherSessionEnded = {
          type: 'launcher_session_ended',
          sessionId,
          exitCode,
          status: session.status,
          outputLog: session.outputBuffer.slice(-MAX_OUTPUT_LOG),
        };
        sendToServer(ended);
        sessions.delete(sessionId);
      });

      break;
    }
  }
}

function scheduleReconnect(): void {
  console.log(`[launcher] Disconnected, reconnecting in ${reconnectDelay}ms...`);
  reconnectTimer = setTimeout(() => {
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
    void connect();
  }, reconnectDelay);
}

async function connect(): Promise<void> {
  if (shuttingDown) return;

  let headers: Record<string, string> | undefined;
  if (portalSession) {
    try {
      headers = { Cookie: await portalSession.cookie() };
    } catch (err: any) {
      console.error(`[launcher] ${err.message}`);
      scheduleReconnect();
      return;
    }
    if (shuttingDown) return;
  }

  console.log(`[launcher] Connecting to ${SERVER_WS_URL}${portalSession ? ` through auth portal ${portalConfig!.url} (session for ${portalConfig!.host})` : ''}...`);
  ws = new WebSocket(SERVER_WS_URL, { headers });

  ws.on('open', () => {
    reconnectDelay = 1000;
    console.log(`[launcher] Connected, registering as ${LAUNCHER_ID}`);

    let hasDocker = false;
    try { execSync('docker --version', { stdio: 'pipe' }); hasDocker = true; } catch {}

    const caps: LauncherCapabilities = {
      maxSessions: MAX_SESSIONS,
      nativeForks: true,
      hasClaudeCli: true,
      hasDocker,
    };

    const reg: LauncherRegister = {
      type: 'launcher_register',
      id: LAUNCHER_ID,
      name: LAUNCHER_NAME,
      hostname: os.hostname(),
      authToken: LAUNCHER_AUTH_TOKEN,
      capabilities: caps,
      machineId: MACHINE_ID,
      version: LAUNCHER_VERSION,
    };
    sendToServer(reg);

    heartbeatTimer = setInterval(() => {
      const hb: LauncherHeartbeat = {
        type: 'launcher_heartbeat',
        activeSessions: Array.from(sessions.keys()),
        timestamp: new Date().toISOString(),
      };
      sendToServer(hb);
    }, 30_000);
  });

  ws.on('message', (raw) => {
    try {
      const msg = mapMessagePaths(JSON.parse(raw.toString()), PATH_MAP) as ServerToLauncherMessage;
      handleServerMessage(msg);
    } catch {}
  });

  ws.on('close', () => {
    ws = null;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (shuttingDown) return;
    scheduleReconnect();
  });

  ws.on('error', (err) => {
    console.error(`[launcher] WebSocket error:`, err.message);
    // The portal bounces an expired/revoked session to its login page.
    if (portalSession && /Unexpected server response: (302|401|403)/.test(err.message)) portalSession.invalidate();
  });
}

function shutdown(): void {
  shuttingDown = true;
  console.log('[launcher] Shutting down...');

  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);

  for (const [sessionId, session] of sessions) {
    console.log(`[launcher] Killing session ${sessionId}`);
    try { session.ptyProcess.kill(); } catch {}
  }

  if (ws) {
    try { ws.close(); } catch {}
  }

  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

void connect();
console.log(`[launcher] Daemon started: id=${LAUNCHER_ID}, name=${LAUNCHER_NAME}${PATH_MAP.length ? `, path map: ${PATH_MAP.map(([f, t]) => `${f} -> ${t}`).join(', ')}` : ''}`);
