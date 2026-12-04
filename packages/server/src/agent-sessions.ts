import { WebSocket as WsWebSocket } from 'ws';
import { eq } from 'drizzle-orm';
import { sendOrDrop } from './ws-backpressure.js';
import { ViewerSizes } from './viewer-sizes.js';
import { db, schema } from './db/index.js';
import type { AgentRuntime, PermissionProfile, InputToSession, ResizeSessionRequest } from '@propanes/shared';
import {
  spawnSessionRemote,
  killSessionRemote,
  getSessionServiceWsUrl,
  getSessionServiceHealthSnapshot,
} from './session-service-client.js';
import { getLauncher, listLaunchers } from './launcher-registry.js';
import { updateFeedbackOnSessionEnd } from './feedback-status.js';
import { detectAndStoreJsonlContinuations } from './jsonl-continuations.js';
import { sendInputToSprite, killSpriteSession, isSpriteSession } from './sprite-sessions.js';

// Maps admin WS → upstream target (either session-service WS or launcher info)
interface LocalBridge {
  kind: 'local';
  serviceWs: WsWebSocket;
  // Messages received from the browser while serviceWs was still CONNECTING.
  // Flushed on open — dropping them loses the terminal's initial resize
  // (sent the moment the browser socket opens, typically before the bridge
  // has finished connecting), leaving the PTY at a stale size.
  pendingUntilOpen: string[];
}

interface LauncherBridge {
  kind: 'launcher';
  launcherId: string;
  sessionId: string;
}

interface SpriteBridge {
  kind: 'sprite';
  sessionId: string;
}

type Bridge = LocalBridge | LauncherBridge | SpriteBridge;

const adminBridges = new Map<WsWebSocket, Bridge>();

// Track admin sockets per launcher session so we can push output to them
const launcherSessionAdmins = new Map<string, Set<WsWebSocket>>();

// Per-admin-socket requested PTY size for launcher sessions. A remote PTY is a
// single shared resource but every browser/pane attaches at its own viewport
// size, and — unlike local sessions, where session-service sees a distinct
// upstream socket per browser — the launcher receives all viewers' resizes
// multiplexed over one WS and can't tell them apart. So the per-viewer
// bookkeeping lives here (the last point where per-browser identity exists):
// the newest request wins, a detaching viewer hands the PTY to the next most
// recent one, and every viewer is told the grid to mirror. Same policy as
// session-service for local sessions — see ViewerSizes.
const adminSizes = new ViewerSizes<WsWebSocket>();
// Last size forwarded to the launcher per session, so viewers are only told
// about actual changes.
const launcherPtySizes = new Map<string, { cols: number; rows: number }>();

const MAX_PTY_COLS = 300;
const MAX_PTY_ROWS = 120;
function clampSize(cols: unknown, rows: unknown): { cols: number; rows: number } {
  return {
    cols: Math.max(20, Math.min(Number(cols) || 120, MAX_PTY_COLS)),
    rows: Math.max(2, Math.min(Number(rows) || 40, MAX_PTY_ROWS)),
  };
}

// Extract {cols,rows} from either a legacy `{type:'resize'}` message or a
// sequenced `{type:'sequenced_input', content:{kind:'resize'}}` message.
function extractResize(parsed: any): { cols: number; rows: number } | null {
  if (parsed?.type === 'resize' && parsed.cols && parsed.rows) {
    return { cols: parsed.cols, rows: parsed.rows };
  }
  if (parsed?.type === 'sequenced_input' && parsed.content?.kind === 'resize' && parsed.content.cols && parsed.content.rows) {
    return { cols: parsed.content.cols, rows: parsed.content.rows };
  }
  return null;
}

// Size the launcher PTY to the most recent request among this session's
// attached viewers and tell all of them which grid to emulate.
function applyLauncherSize(launcherId: string, sessionId: string): void {
  const admins = launcherSessionAdmins.get(sessionId);
  if (!admins) return;
  const size = adminSizes.latest(admins);
  if (!size) return;
  const launcher = getLauncher(launcherId);
  if (launcher && launcher.ws.readyState === 1) {
    const msg: ResizeSessionRequest = { type: 'resize_session', sessionId, cols: size.cols, rows: size.rows };
    try { launcher.ws.send(JSON.stringify(msg)); } catch {}
  }
  const prev = launcherPtySizes.get(sessionId);
  if (prev && prev.cols === size.cols && prev.rows === size.rows) return;
  launcherPtySizes.set(sessionId, size);
  const notice = JSON.stringify({ type: 'pty_size', sessionId, cols: size.cols, rows: size.rows });
  for (const a of admins) {
    if (a.readyState === 1) {
      try { a.send(notice); } catch {}
    }
  }
}

function appendSessionAuditMarker(sessionId: string, marker: string): void {
  const session = db
    .select({ outputLog: schema.agentSessions.outputLog })
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, sessionId))
    .get();
  const line = `\n\n[propanes ${new Date().toISOString()}] ${marker}\n`;
  db.update(schema.agentSessions)
    .set({ outputLog: `${session?.outputLog || ''}${line}`.slice(-500 * 1024) })
    .where(eq(schema.agentSessions.id, sessionId))
    .run();
}

export async function spawnAgentSession(params: {
  sessionId: string;
  prompt?: string;
  cwd: string;
  runtime?: AgentRuntime;
  permissionProfile: PermissionProfile;
  model?: string;
  allowedTools?: string | null;
  claudeSessionId?: string;
  resumeSessionId?: string;
  forkSessionId?: string;
  forkStartedAt?: string;
}): Promise<void> {
  await spawnSessionRemote(params);
}

export function attachAdmin(sessionId: string, ws: WsWebSocket): boolean {
  const session = db
    .select()
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, sessionId))
    .get();

  // Sprite session — bridge input via sprite-sessions module
  if (session?.spriteConfigId && isSpriteSession(sessionId)) {
    adminBridges.set(ws, { kind: 'sprite', sessionId });
    if (!launcherSessionAdmins.has(sessionId)) {
      launcherSessionAdmins.set(sessionId, new Set());
    }
    launcherSessionAdmins.get(sessionId)!.add(ws);

    if (session.outputLog) {
      ws.send(JSON.stringify({ type: 'history', data: session.outputLog }));
    } else {
      ws.send(JSON.stringify({ type: 'history', data: '' }));
    }
    if (session.status !== 'pending' && session.status !== 'running') {
      ws.send(JSON.stringify({ type: 'exit', exitCode: session.exitCode, status: session.status }));
    }
    return true;
  }

  if (session?.launcherId) {
    // A remote session is bridged to its launcher whether or not the launcher
    // is connected right now: the pane shows the stored history, input is
    // dropped until the launcher is back, and output resumes when it
    // reconnects. It is never bridged to the session-service, which has no
    // tmux session for it and would mark the row failed.
    adminBridges.set(ws, { kind: 'launcher', launcherId: session.launcherId, sessionId });
    if (!launcherSessionAdmins.has(sessionId)) {
      launcherSessionAdmins.set(sessionId, new Set());
    }
    launcherSessionAdmins.get(sessionId)!.add(ws);

    ws.send(JSON.stringify({ type: 'history', data: session.outputLog || '' }));
    if (session.status !== 'pending' && session.status !== 'running') {
      ws.send(JSON.stringify({ type: 'exit', exitCode: session.exitCode, status: session.status }));
    }
    return true;
  }

  // No DB record at all → reject immediately
  if (!session) {
    return false;
  }

  if (session.status !== 'pending' && session.status !== 'running') {
    if (session.outputLog) {
      ws.send(JSON.stringify({ type: 'history', data: session.outputLog }));
    }
    ws.send(JSON.stringify({ type: 'exit', exitCode: session.exitCode, status: session.status }));
    return true;
  }

  // Bridge to session-service for live output
  const serviceWsUrl = getSessionServiceWsUrl(sessionId);
  const serviceWs = new WsWebSocket(serviceWsUrl);

  // Register bridge immediately so forwardToService can find it;
  // messages arriving before the bridge opens are queued and flushed on open.
  const bridge: LocalBridge = { kind: 'local', serviceWs, pendingUntilOpen: [] };
  adminBridges.set(ws, bridge);

  let connected = false;

  // The session-service sends the authoritative history (live buffer + PTY
  // size) as soon as the bridge registers — normally within a few ms on
  // localhost. Sending the DB snapshot up front too made every attach paint
  // twice (stale snapshot, then RIS + live buffer), a visible double-flash on
  // reload. Keep the DB snapshot only as a fallback for a slow/absent service.
  let serviceDelivered = false;
  const dbHistoryFallback = setTimeout(() => {
    if (!serviceDelivered && session.outputLog && ws.readyState === ws.OPEN) {
      try { ws.send(JSON.stringify({ type: 'history', data: session.outputLog })); } catch {}
    }
  }, 500);

  serviceWs.on('open', () => {
    connected = true;
    for (const queued of bridge.pendingUntilOpen) {
      try { serviceWs.send(queued); } catch { break; }
    }
    bridge.pendingUntilOpen.length = 0;
  });

  serviceWs.on('message', (raw) => {
    serviceDelivered = true;
    clearTimeout(dbHistoryFallback);
    // A viewer that stopped reading must not pin this output in memory:
    // sendOrDrop terminates it once its unsent backlog passes the cap, and
    // the browser socket's close handler then tears down this bridge.
    if (!sendOrDrop(ws, raw.toString(), 'agent-terminal')) {
      serviceWs.close();
    }
  });

  serviceWs.on('close', (code) => {
    clearTimeout(dbHistoryFallback);
    adminBridges.delete(ws);
    if (connected) {
      // Forward 4004 from session-service so the client stops reconnecting
      const closeCode = code === 4004 ? 4004 : 4010;
      const reason = code === 4004 ? 'Session not found' : 'Session service disconnected';
      try { ws.close(closeCode, reason); } catch {}
    }
  });

  serviceWs.on('error', () => {
    clearTimeout(dbHistoryFallback);
    adminBridges.delete(ws);
    if (!connected) {
      if (session.status !== 'pending' && session.status !== 'running') {
        ws.send(JSON.stringify({ type: 'exit', exitCode: session.exitCode, status: session.status }));
      } else {
        // Session is still pending/running but we lost the bridge — show the
        // DB snapshot so the pane isn't blank, then close the browser WS so
        // the terminal reconnects and gets a fresh bridge.
        if (session.outputLog) {
          try { ws.send(JSON.stringify({ type: 'history', data: session.outputLog })); } catch {}
        }
        try { ws.close(4010, 'Session service unavailable, reconnecting'); } catch {}
      }
    }
  });

  return true;
}

export function detachAdmin(sessionId: string, ws: WsWebSocket): void {
  const bridge = adminBridges.get(ws);
  if (!bridge) return;

  if (bridge.kind === 'local') {
    bridge.serviceWs.close();
  } else {
    // launcher or sprite — both use launcherSessionAdmins
    const admins = launcherSessionAdmins.get(sessionId);
    if (admins) {
      admins.delete(ws);
      if (admins.size === 0) {
        launcherSessionAdmins.delete(sessionId);
        launcherPtySizes.delete(sessionId);
      }
    }
    // Drop this viewer's recorded size and hand the launcher PTY to the next
    // most recent viewer, so a closed pane doesn't pin the PTY to its size.
    if (adminSizes.delete(ws) && bridge.kind === 'launcher') {
      applyLauncherSize(bridge.launcherId, sessionId);
    }
  }
  adminBridges.delete(ws);
}

/**
 * Is this message an AgentTerminal liveness ping the main server should answer
 * itself rather than forward upstream?
 *
 * A socket that died with its machine (laptop sleep, VPN drop, NAT rebind)
 * stays in readyState OPEN in the browser for minutes — send() keeps
 * succeeding while every keystroke disappears. The terminal pings; a missing
 * pong is what tells it to reconnect instead of stranding the operator with a
 * pane they have to reload the page to type into.
 *
 * The payload must be parsed, not pattern-matched: a user typing `ping` into a
 * terminal produces an input message that contains the same bytes.
 */
export function isLivenessPing(data: string): boolean {
  if (data.length > 256 || !data.includes('"ping"')) return false;
  try {
    return (JSON.parse(data) as { type?: unknown } | null)?.type === 'ping';
  } catch {
    return false;
  }
}

export function forwardToService(ws: WsWebSocket, data: string): void {
  const bridge = adminBridges.get(ws);
  if (!bridge) return;

  if (bridge.kind === 'sprite') {
    try {
      const parsed = JSON.parse(data);
      if (parsed.type === 'input' && parsed.data) {
        sendInputToSprite(bridge.sessionId, parsed.data);
      } else if (parsed.type === 'resize') {
        // resize handled separately if needed
      }
    } catch {}
    return;
  }

  if (bridge.kind === 'local') {
    if (bridge.serviceWs.readyState === WsWebSocket.OPEN) {
      bridge.serviceWs.send(data);
    } else if (bridge.serviceWs.readyState === WsWebSocket.CONNECTING) {
      bridge.pendingUntilOpen.push(data);
    }
  } else {
    // Forward to launcher, wrapping in InputToSession
    const launcher = getLauncher(bridge.launcherId);
    if (launcher && launcher.ws.readyState === 1) {
      try {
        const parsed = JSON.parse(data);
        // Resize is tracked per viewer so a detach can fall back to the next
        // most recent one; the newest request is what the launcher gets.
        const resize = extractResize(parsed);
        if (resize) {
          adminSizes.set(ws, clampSize(resize.cols, resize.rows));
          applyLauncherSize(bridge.launcherId, bridge.sessionId);
          return;
        }
        const msg: InputToSession = {
          type: 'input_to_session',
          sessionId: bridge.sessionId,
          input: parsed,
        };
        launcher.ws.send(JSON.stringify(msg));
      } catch {
        // malformed, ignore
      }
    }
  }
}

export function broadcastToLauncherSessionAdmins(sessionId: string, data: string): void {
  const admins = launcherSessionAdmins.get(sessionId);
  if (!admins) return;
  for (const ws of admins) {
    if (!sendOrDrop(ws, data, 'launcher-terminal')) admins.delete(ws);
  }
}

export async function killSession(sessionId: string, reason = 'main-server killSession called'): Promise<boolean> {
  const session = db
    .select()
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, sessionId))
    .get();

  if (!session || (session.status !== 'running' && session.status !== 'pending')) {
    return false;
  }

  // If session is on a sprite, kill via sprite-sessions
  if (session.spriteConfigId && isSpriteSession(sessionId)) {
    killSpriteSession(sessionId);
    appendSessionAuditMarker(sessionId, `${reason}; sprite session marked killed`);
    db.update(schema.agentSessions)
      .set({ status: 'killed', completedAt: new Date().toISOString() })
      .where(eq(schema.agentSessions.id, sessionId))
      .run();
    updateFeedbackOnSessionEnd(sessionId, 'killed');
    return true;
  }

  // If session is on a launcher, send kill to launcher. The launcher reports
  // the exit (launcher_session_ended), which is what flips the row — but only
  // for sessions it still holds. A launcher that restarted has forgotten its
  // old sessions and silently ignores the kill, so a row it no longer lists
  // would stay 'running' forever and Kill/Resolve would look dead. When the
  // connected launcher has settled and does not list the session, fall
  // through and mark the row killed here.
  if (session.launcherId) {
    const launcher = getLauncher(session.launcherId);
    if (launcher && launcher.ws.readyState === 1) {
      launcher.ws.send(JSON.stringify({ type: 'kill_session', sessionId }));
      const ctx: LivenessContext = {
        activeSvcSessions: null, serviceTmuxSessions: null, tmuxAvailable: undefined,
        launcherSessions: new Set(launcher.activeSessions),
      };
      if (isSessionAliveNow(sessionId, session.launcherId, ctx) !== false) return true;
      reason = `${reason}; launcher ${session.launcherId} no longer lists the session`;
    }
  }

  // Local session — try session-service, then always update DB as safety net
  try {
    await killSessionRemote(sessionId);
  } catch {
    // Session service unreachable — DB update below handles it
  }

  // Always update DB directly so the main server sees 'killed' immediately,
  // even if the session-service already did it (idempotent)
  appendSessionAuditMarker(sessionId, `${reason}; main-server marked session killed`);
  db.update(schema.agentSessions)
    .set({ status: 'killed', completedAt: new Date().toISOString() })
    .where(eq(schema.agentSessions.id, sessionId))
    .run();

  updateFeedbackOnSessionEnd(sessionId, 'killed');

  // Detect and cache JSONL continuation chains (fire-and-forget)
  try {
    if (session.claudeSessionId) {
      const app = db.select({ projectDir: schema.applications.projectDir })
        .from(schema.feedbackItems)
        .leftJoin(schema.applications, eq(schema.feedbackItems.appId, schema.applications.id))
        .where(eq(schema.feedbackItems.id, session.feedbackId!))
        .get();
      if (app?.projectDir) {
        detectAndStoreJsonlContinuations(session.claudeSessionId, app.projectDir);
      }
    }
  } catch { /* non-critical */ }

  return true;
}

export interface LivenessContext {
  activeSvcSessions: Set<string> | null;
  serviceTmuxSessions: Set<string> | null;
  tmuxAvailable: boolean | undefined;
  launcherSessions: Set<string>;
}

/**
 * Snapshot the same three liveness signals cleanupOrphanedSessions uses
 * (session-service's active/tmux session lists, connected-launcher session
 * lists), taken fresh at call time. Shared so the restart/restore queue
 * (restore-queue.ts) re-checks liveness with the exact same rules instead of
 * duplicating them — and so a session mis-marked during a transient blip in
 * the original sweep can be recognized as alive later, when the queue is
 * actually viewed.
 */
/** A reconnected launcher lists its sessions on its first heartbeat (30 s). */
export const LAUNCHER_REPORT_GRACE_MS = 90_000;

export async function snapshotLiveness(): Promise<LivenessContext> {
  const serviceHealth = await getSessionServiceHealthSnapshot();

  const launcherSessions = new Set<string>();
  for (const launcher of listLaunchers()) {
    if (launcher.ws.readyState === 1) {
      for (const sid of launcher.activeSessions) {
        launcherSessions.add(sid);
      }
    }
  }

  return {
    activeSvcSessions: serviceHealth ? new Set(serviceHealth.sessions || []) : null,
    serviceTmuxSessions: serviceHealth?.tmuxSessions ? new Set(serviceHealth.tmuxSessions) : null,
    tmuxAvailable: serviceHealth?.tmuxAvailable,
    launcherSessions,
  };
}

/**
 * Is this session alive right now per `ctx`? `null` means inconclusive (the
 * service was unreachable, or reports tmux unavailable) rather than "dead" —
 * callers must decide separately whether inconclusive counts as alive for
 * their purpose (cleanupOrphanedSessions treats it as "don't touch";
 * restore-queue treats it as "not confirmed alive, still show it").
 */
export function isSessionAliveNow(
  sessionId: string,
  launcherId: string | null | undefined,
  ctx: LivenessContext,
): boolean | null {
  if (ctx.activeSvcSessions?.has(sessionId)) return true;
  // Session-service can see the backing tmux session even if it has not
  // reattached yet — that's recoverable, not dead.
  if (ctx.serviceTmuxSessions?.has(sessionId)) return true;
  if (isSpriteSession(sessionId)) return true;
  if (launcherId && ctx.launcherSessions.has(sessionId)) return true;
  if (launcherId) {
    // A remote session is dead only when its launcher is connected, has had
    // time to report its sessions, and does not list it. A disconnected or
    // just-reconnected launcher (it registers with an empty session list and
    // fills it in on the first heartbeat) is inconclusive, never "dead".
    const launcher = getLauncher(launcherId);
    if (!launcher || launcher.ws.readyState !== 1) return null;
    if (Date.now() - Date.parse(launcher.connectedAt) < LAUNCHER_REPORT_GRACE_MS) return null;
    return false;
  }
  if (!ctx.activeSvcSessions) return null; // service unreachable: inconclusive
  if (ctx.tmuxAvailable === false) return null; // tmux itself unavailable: inconclusive
  return false;
}

export async function cleanupOrphanedSessions(): Promise<void> {
  const runningSessions = db
    .select({ id: schema.agentSessions.id, launcherId: schema.agentSessions.launcherId })
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.status, 'running'))
    .all();

  if (runningSessions.length === 0) return;

  const ctx = await snapshotLiveness();

  const now = new Date().toISOString();
  for (const session of runningSessions) {
    const alive = isSessionAliveNow(session.id, session.launcherId, ctx);
    if (alive !== false) continue; // true (alive) or null (inconclusive): leave it

    appendSessionAuditMarker(
      session.id,
      `main-server cleanupOrphanedSessions marked failed; activeService=false tmuxSession=${ctx.serviceTmuxSessions ? 'missing' : 'unknown'} launcherSession=${session.launcherId ? 'missing' : 'none'}`
    );
    db.update(schema.agentSessions)
      .set({ status: 'failed', completedAt: now, failureReason: 'orphaned_restart' })
      .where(eq(schema.agentSessions.id, session.id))
      .run();
    updateFeedbackOnSessionEnd(session.id, 'failed');
  }
}

export function getSessionStatus(sessionId: string): string | null {
  const session = db
    .select()
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, sessionId))
    .get();
  return session?.status || null;
}
