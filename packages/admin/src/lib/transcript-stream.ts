import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { type ParsedMessage } from './output-parser.js';
import { TranscriptAccumulator } from './transcript-accumulator.js';
import { api } from './api.js';
import { allSessions, exitedSessions } from './sessions.js';
import { isMobile } from './viewport.js';

const MAX_PAGES_PER_FETCH = 64;

// Bytes of raw transcript per "load earlier" page. Small enough that parsing
// a page never stalls the main thread noticeably (especially on phones), big
// enough that scrolling up through a long session isn't a page per screen.
const HISTORY_PAGE_BYTES_DESKTOP = 2 * 1024 * 1024;
const HISTORY_PAGE_BYTES_MOBILE = 512 * 1024;

const TERMINAL_STATUSES = new Set(['completed', 'exited', 'failed', 'deleted', 'archived', 'killed']);

// Statuses that mean "the request itself was too big", i.e. the cursor is at
// fault rather than the transcript: 413 payload, 414 URI, 431 headers.
const CURSOR_REJECTION_STATUSES = new Set([413, 414, 431]);
const isCursorRejection = (status: unknown) =>
  typeof status === 'number' && CURSOR_REJECTION_STATUSES.has(status);

/** Never render a bare `HTTP 431` at the operator — a status code alone tells
 *  them nothing about what broke or whether it will recover. */
function describeTranscriptError(err: any, polling: boolean): string {
  const retry = polling ? ' Retrying on the next poll…' : ' Reopen the view to try again.';
  const status = err?.status;
  if (isCursorRejection(status)) {
    return `The server rejected this transcript request as too large.${retry}`;
  }
  const msg = err?.message || String(err);
  if (/^HTTP \d+$/.test(msg)) {
    return `Couldn't load the transcript (${msg}).${retry}`;
  }
  return msg;
}

export interface UseTranscriptStreamOpts {
  /** When set, pass `?file=` to the JSONL endpoint to filter to one transcript
   *  file (main / continuation / subagent). null/undefined = merged stream. */
  fileFilter?: string | null;
  /** Override the polling interval (ms). Defaults: 3000 desktop / 5000 mobile.
   *  Pass 0 to disable polling entirely (one-shot fetch). */
  pollMs?: number;
  /** Override the tail line cap, applied to the initial snapshot (subsequent
   *  differential polls only carry new lines anyway). Defaults: 0 (full
   *  history) desktop, 500 mobile. */
  tailLines?: number;
}

export interface TranscriptStreamState {
  messages: ParsedMessage[];
  loading: boolean;
  error: string | null;
  /** Session has reached a terminal status (no more JSONL lines will arrive). */
  isSessionDone: boolean;
  /** Session is actively running. */
  isRunning: boolean;
  /** Session will never produce a transcript (plain shell with no agent
   *  session attached) — render a definitive empty state, not a spinner. */
  noTranscript: boolean;
  /** Bytes of the oldest history the server left out because the transcript
   *  is too large to load whole (0 when everything is shown). */
  skippedBytes: number;
  /** The server can page in earlier history (call `loadEarlier`). */
  hasEarlier: boolean;
  /** Conversation bytes still loadable through `loadEarlier`. */
  earlierBytes: number;
  /** A `loadEarlier` page is in flight. */
  loadingEarlier: boolean;
  /** The last `loadEarlier` failed (cleared by the next attempt). */
  earlierError: string | null;
  /** Fetch and prepend one bounded page of the history just above what's
   *  loaded. No-op while a page is in flight or nothing is left. */
  loadEarlier: () => void;
}

/** Subscribe to a session's JSONL transcript and keep parsing it as new lines
 *  arrive. Single source of truth for both `JsonlView` and `StructuredView` —
 *  the bubble's CoS feed will consume this too once we route assistant text
 *  through the JSONL stream instead of cosMessages.
 *
 *  Notes that earned their way into the consolidated implementation:
 *  - JSONL is missing for the first few seconds while the agent spins up.
 *    A 404 isn't an error then; it's "not written yet". 400 happens for
 *    sessions with no resolvable project_dir (plain terminals) — also benign.
 *  - On mobile we tail the initial snapshot and poll less aggressively;
 *    multi-MB JSONL parses freeze Safari.
 *  - Polls are differential: an opaque per-file byte-offset cursor is sent
 *    back to the server, which returns only newly appended lines. The merged
 *    transcript is assembled from incremental per-file parsers because
 *    subagent lines interleave mid-stream (the merge is not append-only).
 *  - In-flight guard prevents request stacking on slow servers — the JSONL
 *    endpoint walks all continuations + subagents per call.
 */
export function useTranscriptStream(
  sessionId: string,
  opts: UseTranscriptStreamOpts = {}
): TranscriptStreamState {
  const [messages, setMessages] = useState<ParsedMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [skippedBytes, setSkippedBytes] = useState(0);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [earlierBytes, setEarlierBytes] = useState(0);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierError, setEarlierError] = useState<string | null>(null);
  // Bumped on every snapshot (reset) and identity change: a history page
  // fetched against an older snapshot must not be prepended to a newer one.
  const generation = useRef(0);
  const historyInFlight = useRef(false);
  // Differential-update state: one incremental parser per physical file plus
  // the opaque byte cursor. This avoids reparsing an ever-growing transcript
  // after every small poll.
  const accumulator = useRef(new TranscriptAccumulator());
  const cursor = useRef<string | null>(null);

  const sessionRecord = allSessions.value.find((s: any) => s.id === sessionId);
  const terminalStatus = sessionRecord?.status && TERMINAL_STATUSES.has(sessionRecord.status);
  const isSessionDone = exitedSessions.value.has(sessionId) || !!terminalStatus;
  const isRunning = sessionRecord?.status === 'running' || sessionRecord?.status === 'pending';
  const runtime = sessionRecord?.runtime;
  // Plain shell sessions never spawn an agent runtime, so no JSONL will ever
  // land on disk and "waiting for output" would spin forever. claudeSessionId /
  // jsonlPath act as escape hatches in case a transcript gets attached later.
  const noTranscript = sessionRecord?.permissionProfile === 'plain'
    && !sessionRecord?.claudeSessionId
    && !sessionRecord?.jsonlPath;

  const fileFilter = opts.fileFilter ?? null;
  const tailLines = opts.tailLines ?? (isMobile.value ? 500 : 0);
  const pollMs = opts.pollMs ?? (isMobile.value ? 5000 : 3000);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;

    // Reset on identity change so the previous session's tail doesn't bleed
    // into the new one mid-fetch.
    accumulator.current = new TranscriptAccumulator();
    cursor.current = null;
    setMessages([]);
    setLoading(true);
    setError(null);
    setSkippedBytes(0);
    setHistoryCursor(null);
    setEarlierBytes(0);
    setLoadingEarlier(false);
    setEarlierError(null);
    generation.current++;
    historyInFlight.current = false;

    // No session yet (empty id while a view mounts before its session
    // resolves) — polling would hit /agent-sessions//jsonl and 404.
    if (!sessionId) {
      setLoading(false);
      return () => { cancelled = true; };
    }

    // No transcript will ever exist — don't poll an endpoint that can only
    // answer `pending`. If the session record later gains a claudeSessionId /
    // jsonlPath, the flag flips and this effect re-runs with polling enabled.
    if (noTranscript) {
      setLoading(false);
      return () => { cancelled = true; };
    }

    const fetchJsonl = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        // The server bounds how much transcript one response carries. A large
        // backlog arrives as consecutive pages flagged `more`; drain them now
        // rather than at one page per poll interval. (The page cap only stops
        // a misbehaving server from pinning this loop — polling picks up the
        // rest.)
        for (let page = 0; page < MAX_PAGES_PER_FETCH && !cancelled; page++) {
          let delta;
          try {
            delta = await api.getJsonlDelta(sessionId, {
              fileFilter: fileFilter || undefined,
              tail: tailLines,
              cursor: cursor.current,
            });
          } catch (err: any) {
            // A cursor the server won't accept (too large for an intermediate
            // proxy, stale encoding after a deploy) must not strand the view on
            // an error wall — drop it and ask for a fresh full snapshot once.
            if (!cursor.current || !isCursorRejection(err?.status)) throw err;
            cursor.current = null;
            accumulator.current = new TranscriptAccumulator();
            delta = await api.getJsonlDelta(sessionId, {
              fileFilter: fileFilter || undefined,
              tail: tailLines,
              cursor: null,
            });
          }
          if (cancelled) return;
          if (delta.pending) {
            // Transcript not on disk (yet) — the server answers 200 + pending
            // instead of a 404 so routine polls don't spam the console. Same
            // semantics as the 404 path below: loading state while the session
            // runs, empty view once it's done. Buffers/cursor stay untouched in
            // case the file reappears.
            setError(null);
            setLoading(!isSessionDone && !accumulator.current.hasMessages);
            return;
          }
          cursor.current = delta.cursor;
          if (delta.reset) {
            generation.current++;
            historyInFlight.current = false;
            setLoadingEarlier(false);
            setEarlierError(null);
            // Only legacy snapshots lack conversation paging metadata.
            // skippedBytes also counts subagents and never shrinks as we page.
            setSkippedBytes(delta.historyCursor || delta.earlierBytes != null ? 0 : delta.skippedBytes || 0);
            setHistoryCursor(delta.historyCursor || null);
            setEarlierBytes(delta.historyCursor ? delta.earlierBytes || 0 : 0);
          }
          if (delta.reset || delta.files.length > 0) {
            setMessages(accumulator.current.apply(runtime, delta.order, delta.files, delta.reset));
            setError(null);
          }
          // else: nothing appended since the last poll — keep the current parse.
          setLoading(false);
          if (!delta.more) return;
        }
      } catch (err: any) {
        if (cancelled) return;
        const status = err?.status;
        const isMissing = status === 404 || status === 400;
        // For a still-running session, "no JSONL yet" is the loading state,
        // not an error. For a done session, surface an empty view rather
        // than a red error wall.
        if (isMissing && !isSessionDone) {
          setLoading(true);
          setError(null);
        } else if (isMissing) {
          setError(null);
          setLoading(false);
        } else {
          setError(describeTranscriptError(err, !isSessionDone && pollMs > 0));
          setLoading(false);
        }
      } finally {
        inFlight = false;
      }
    };

    fetchJsonl();
    if (isSessionDone || pollMs <= 0) {
      return () => { cancelled = true; };
    }
    const interval = setInterval(() => {
      if (!document.hidden && navigator.onLine !== false) fetchJsonl();
    }, pollMs);
    return () => { cancelled = true; clearInterval(interval); };
  }, [sessionId, fileFilter, tailLines, pollMs, isSessionDone, runtime, noTranscript]);

  const loadEarlier = useCallback(() => {
    if (!historyCursor || historyInFlight.current) return;
    historyInFlight.current = true;
    const gen = generation.current;
    setLoadingEarlier(true);
    setEarlierError(null);
    api.getJsonlHistory(sessionId, {
      history: historyCursor,
      fileFilter: fileFilter || undefined,
      tail: tailLines,
      historyBytes: isMobile.value ? HISTORY_PAGE_BYTES_MOBILE : HISTORY_PAGE_BYTES_DESKTOP,
    }).then((page) => {
      if (gen !== generation.current) return;
      if (page.pending) throw new Error('Transcript temporarily unavailable');
      if (page.files.length > 0) setMessages(accumulator.current.prepend(runtime, page.order, page.files));
      setEarlierBytes(page.historyCursor ? page.earlierBytes || 0 : 0);
      setHistoryCursor(page.historyCursor || null);
    }).catch((err: any) => {
      if (gen !== generation.current) return;
      setEarlierError(err?.message || String(err));
    }).finally(() => {
      if (gen !== generation.current) return;
      historyInFlight.current = false;
      setLoadingEarlier(false);
    });
  }, [sessionId, historyCursor, fileFilter, tailLines, runtime]);

  return {
    messages, loading, error, isSessionDone, isRunning, noTranscript, skippedBytes,
    hasEarlier: !!historyCursor, earlierBytes, loadingEarlier, earlierError, loadEarlier,
  };
}
