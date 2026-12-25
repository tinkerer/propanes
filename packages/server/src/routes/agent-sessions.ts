import { Hono, type Context } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { resumeRequestContext, requiresResumeClientRefresh } from '../resume-audit.js';
import { ResumeConflictError } from '../resume-conflicts.js';
import { eq, desc, ne, and, inArray, or, sql } from 'drizzle-orm';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { basename, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { db, schema } from '../db/index.js';
import { MODEL_ID_PATTERN } from '@propanes/shared';
import { killSession } from '../agent-sessions.js';
import { forkAgentSession, resumeAgentSession, dispatchTerminalSession, transferSession, getTransfer } from '../dispatch.js';
import {
  listRestoreQueue,
  restoreQueueItem,
  dismissRestoreQueueItem,
  startBulkRestore,
  getBulkRestoreProgress,
  getSessionOutcome,
  DEFAULT_RESTORE_PROMPT,
} from '../restore-queue.js';
import { getSessionLiveStates, inputSessionRemote, killSessionRemote, sendKeysSessionRemote } from '../session-service-client.js';
import { getLauncher, sendAndWait } from '../launcher-registry.js';
import { getTmuxPanePid } from '../tmux-pty.js';
import { storeUploads } from './uploads.js';
import { listSessions, sendCommand } from '../sessions.js';
import { getAdminUser, memberSessionScope, visibleToMember } from '../admin-auth.js';
import { applyPrOverride, defaultRepoForSession, effectivePrUrls, normalizePrInput, parseUrlList } from '../pr-overrides.js';
import { feedbackTagsSubquery, parseFeedbackTags } from '../session-source.js';
import {
  computeJsonlPath,
  computeJsonlDir,
  resolveSessionJsonlPath,
  readJsonlWithSubagents,
  filterJsonlLines,
  extractArtifactPaths,
  exportSessionFiles,
  listJsonlFiles,
  collectJsonlUnits,
  readJsonlUnitsDelta,
  type JsonlUnit,
  trimJsonlDeltaTail,
  readJsonlHistoryChunk,
  jsonlHistoryState,
  addSubagentHeads,
  decodeJsonlHistoryCursor,
  DEFAULT_JSONL_HISTORY_CHUNK_BYTES,
} from '../jsonl-utils.js';
import { findContinuationJsonlsCached } from '../jsonl-continuations.js';

// Resolve the JSONL path, falling back to session cwd when the app's projectDir doesn't match.
// Fafo runs use a temp directory as cwd, so the JSONL file lives under that path, not the app's projectDir.
// For codex runtime, look under ~/.codex/sessions/ instead of ~/.claude/projects/.
function resolveJsonlPath(
  appProjectDir: string | null,
  sessionCwd: string | null,
  claudeSessionId: string | null,
  runtime?: string | null,
  startedAt?: string | null,
  status?: string | null,
  agentSessionId?: string,
): string | null {
  const liveProcessId = agentSessionId && (status === 'running' || status === 'pending')
    ? getTmuxPanePid(agentSessionId)
    : null;
  return resolveSessionJsonlPath(appProjectDir, sessionCwd, runtime, claudeSessionId, startedAt, status, undefined, liveProcessId);
}

export const agentSessionRoutes = new Hono();

// Transfer status route — must be before /:id to avoid being caught by the param
agentSessionRoutes.get('/transfers/:transferId', async (c) => {
  const transferId = c.req.param('transferId');
  const transfer = getTransfer(transferId);

  if (!transfer) {
    return c.json({ error: 'Transfer not found' }, 404);
  }

  return c.json({
    transferId: transfer.id,
    status: transfer.status,
    sessionId: transfer.sessionId,
    parentSessionId: transfer.parentSessionId,
    error: transfer.error,
  });
});

// Restart/restore workflow — admin-only, cluster-wide (not member-scoped: an
// orphaned session belongs to whoever owned it, but triaging a service
// restart is an operator task). Registered before /:id so these literal
// paths aren't swallowed by the :id param route below.
agentSessionRoutes.get('/restore-queue', async (c) => {
  if (getAdminUser(c).role !== 'admin') return c.json({ error: 'Unauthorized' }, 403);
  const items = await listRestoreQueue();
  return c.json({ items, defaultPrompt: DEFAULT_RESTORE_PROMPT });
});

agentSessionRoutes.get('/restore-queue/outcomes', async (c) => {
  if (getAdminUser(c).role !== 'admin') return c.json({ error: 'Unauthorized' }, 403);
  const idsParam = c.req.query('ids') || '';
  const ids = idsParam.split(',').map((s) => s.trim()).filter(Boolean);
  const outcomes: Record<string, string> = {};
  for (const id of ids) outcomes[id] = getSessionOutcome(id);
  return c.json({ outcomes });
});

agentSessionRoutes.post('/restore-queue/:id/restore', async (c) => {
  if (getAdminUser(c).role !== 'admin') return c.json({ error: 'Unauthorized' }, 403);
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const prompt = typeof body.prompt === 'string' ? body.prompt : undefined;
  try {
    const result = await restoreQueueItem(id, { prompt });
    return c.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Restore failed';
    return c.json({ error: msg }, 400);
  }
});

agentSessionRoutes.post('/restore-queue/:id/dismiss', async (c) => {
  if (getAdminUser(c).role !== 'admin') return c.json({ error: 'Unauthorized' }, 403);
  const id = c.req.param('id');
  const ok = dismissRestoreQueueItem(id);
  if (!ok) return c.json({ error: 'Not an open restore-queue item' }, 404);
  return c.json({ id, dismissed: true });
});

agentSessionRoutes.post('/restore-queue/restore-all', async (c) => {
  if (getAdminUser(c).role !== 'admin') return c.json({ error: 'Unauthorized' }, 403);
  const body = await c.req.json().catch(() => ({}));
  let ids: string[] = Array.isArray(body.ids) ? body.ids.filter((v: unknown) => typeof v === 'string') : [];
  if (ids.length === 0) {
    const items = await listRestoreQueue();
    ids = items.map((i) => i.id);
  }
  if (ids.length === 0) return c.json({ error: 'Nothing to restore' }, 400);
  const prompt = typeof body.prompt === 'string' ? body.prompt : undefined;
  const intervalMs = typeof body.intervalMs === 'number' ? body.intervalMs : undefined;
  const runId = startBulkRestore(ids, { prompt, intervalMs });
  return c.json({ runId, total: ids.length });
});

agentSessionRoutes.get('/restore-queue/bulk/:runId', async (c) => {
  if (getAdminUser(c).role !== 'admin') return c.json({ error: 'Unauthorized' }, 403);
  const progress = getBulkRestoreProgress(c.req.param('runId'));
  if (!progress) return c.json({ error: 'Unknown or expired run' }, 404);
  return c.json(progress);
});

// Search JSONL content across all sessions
agentSessionRoutes.post('/search-content', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { query, errorsOnly, limit: rawLimit } = body as {
    query?: string;
    errorsOnly?: boolean;
    limit?: number;
  };

  const maxResults = Math.min(rawLimit || 20, 50);

  // Get recent non-deleted sessions
  const rows = db
    .select({
      session: schema.agentSessions,
      feedbackTitle: schema.feedbackItems.title,
      feedbackAppId: schema.feedbackItems.appId,
      agentName: schema.agentEndpoints.name,
      endpointRuntime: schema.agentEndpoints.runtime,
      appProjectDir: schema.applications.projectDir,
    })
    .from(schema.agentSessions)
    .leftJoin(schema.feedbackItems, eq(schema.agentSessions.feedbackId, schema.feedbackItems.id))
    .leftJoin(schema.agentEndpoints, eq(schema.agentSessions.agentEndpointId, schema.agentEndpoints.id))
    .leftJoin(schema.applications, eq(schema.feedbackItems.appId, schema.applications.id))
    .where(and(ne(schema.agentSessions.status, 'deleted'), memberSessionScope(getAdminUser(c))))
    .orderBy(desc(schema.agentSessions.createdAt))
    .limit(100)
    .all();

  const results: Array<{
    sessionId: string;
    feedbackTitle: string | null;
    agentName: string | null;
    status: string;
    createdAt: string | null;
    errorCount: number;
    matches: Array<{ line: number; content: string; isError: boolean; toolName?: string }>;
  }> = [];

  const queryLower = query?.toLowerCase();

  for (const row of rows) {
    const effectiveRuntime = row.session.runtime || row.endpointRuntime;
    const jsonlPath = resolveJsonlPath(row.appProjectDir, row.session.cwd, row.session.claudeSessionId, effectiveRuntime, row.session.startedAt);
    if (!jsonlPath || !existsSync(jsonlPath)) continue;

    const allLines: string[] = [];
    try {
      const continuations = effectiveRuntime === 'codex' ? [] : findContinuationJsonlsCached(jsonlPath);
      for (const fp of [jsonlPath, ...continuations]) {
        readJsonlWithSubagents(fp, allLines);
      }
    } catch { continue; }

    const matches: Array<{ line: number; content: string; isError: boolean; toolName?: string }> = [];
    let errorCount = 0;

    for (let i = 0; i < allLines.length; i++) {
      try {
        const obj = JSON.parse(allLines[i]);
        const isError = !!obj.is_error || obj.subtype === 'error_message';

        if (isError) errorCount++;

        // Extract readable content for matching
        let content = '';
        let toolName: string | undefined;

        if (obj.type === 'assistant' && obj.message?.content) {
          for (const block of obj.message.content) {
            if (block.type === 'tool_use') {
              toolName = block.name;
            } else if (block.type === 'text') {
              content += block.text + '\n';
            }
          }
        } else if (obj.type === 'result') {
          if (typeof obj.result === 'string') content = obj.result;
          else if (obj.result?.content) {
            for (const b of obj.result.content) {
              if (b.type === 'text') content += b.text + '\n';
            }
          }
          if (obj.tool_name) toolName = obj.tool_name;
        }

        const shouldInclude = errorsOnly
          ? isError
          : (queryLower ? content.toLowerCase().includes(queryLower) || (toolName?.toLowerCase().includes(queryLower) ?? false) : isError);

        if (shouldInclude && content.trim()) {
          matches.push({
            line: i,
            content: content.slice(0, 500),
            isError,
            toolName,
          });
        }
      } catch { /* skip unparseable */ }
    }

    if (matches.length > 0 || (errorsOnly && errorCount > 0)) {
      results.push({
        sessionId: row.session.id,
        feedbackTitle: row.feedbackTitle || null,
        agentName: row.agentName || null,
        status: row.session.status,
        createdAt: row.session.createdAt,
        errorCount,
        matches: matches.slice(0, 10),
      });
    }

    if (results.length >= maxResults) break;
  }

  // Sort by error count descending
  results.sort((a, b) => b.errorCount - a.errorCount);

  return c.json({ results, total: results.length });
});

// Get error summary across all sessions
agentSessionRoutes.get('/error-summary', async (c) => {
  const rows = db
    .select({
      session: schema.agentSessions,
      feedbackTitle: schema.feedbackItems.title,
      agentName: schema.agentEndpoints.name,
      endpointRuntime: schema.agentEndpoints.runtime,
      appProjectDir: schema.applications.projectDir,
    })
    .from(schema.agentSessions)
    .leftJoin(schema.feedbackItems, eq(schema.agentSessions.feedbackId, schema.feedbackItems.id))
    .leftJoin(schema.agentEndpoints, eq(schema.agentSessions.agentEndpointId, schema.agentEndpoints.id))
    .leftJoin(schema.applications, eq(schema.feedbackItems.appId, schema.applications.id))
    .where(and(ne(schema.agentSessions.status, 'deleted'), memberSessionScope(getAdminUser(c))))
    .orderBy(desc(schema.agentSessions.createdAt))
    .limit(50)
    .all();

  const sessions: Array<{
    sessionId: string;
    feedbackTitle: string | null;
    agentName: string | null;
    status: string;
    errorCount: number;
    errors: Array<{ content: string; toolName?: string }>;
  }> = [];

  for (const row of rows) {
    const effectiveRuntime = row.session.runtime || row.endpointRuntime;
    const jsonlPath = resolveJsonlPath(row.appProjectDir, row.session.cwd, row.session.claudeSessionId, effectiveRuntime, row.session.startedAt);
    if (!jsonlPath || !existsSync(jsonlPath)) continue;

    const allLines: string[] = [];
    try {
      const continuations = effectiveRuntime === 'codex' ? [] : findContinuationJsonlsCached(jsonlPath);
      for (const fp of [jsonlPath, ...continuations]) {
        readJsonlWithSubagents(fp, allLines);
      }
    } catch { continue; }

    const errors: Array<{ content: string; toolName?: string }> = [];

    for (const line of allLines) {
      try {
        const obj = JSON.parse(line);
        if (!obj.is_error && obj.subtype !== 'error_message') continue;

        let content = '';
        let toolName: string | undefined;

        if (obj.type === 'result') {
          if (typeof obj.result === 'string') content = obj.result;
          else if (obj.result?.content) {
            for (const b of obj.result.content) {
              if (b.type === 'text') content += b.text + '\n';
            }
          }
          if (obj.tool_name) toolName = obj.tool_name;
        } else if (obj.type === 'assistant' && obj.message?.content) {
          for (const block of obj.message.content) {
            if (block.type === 'text') content += block.text + '\n';
          }
        }

        if (content.trim()) {
          errors.push({ content: content.slice(0, 300), toolName });
        }
      } catch { /* skip */ }
    }

    if (errors.length > 0) {
      sessions.push({
        sessionId: row.session.id,
        feedbackTitle: row.feedbackTitle || null,
        agentName: row.agentName || null,
        status: row.session.status,
        errorCount: errors.length,
        errors: errors.slice(0, 5),
      });
    }
  }

  sessions.sort((a, b) => b.errorCount - a.errorCount);

  // Also gather console errors from live widget sessions
  const consoleErrors: Array<{ widgetSessionId: string; url: string | null; errors: Array<{ level: string; message: string; source?: string }> }> = [];
  try {
    const liveSessions = listSessions();
    const errorPromises = liveSessions.map(async (ls) => {
      try {
        const result = await sendCommand(ls.sessionId, 'getConsole', {}, 3000) as { logs?: Array<{ level: string; message: string; source?: string }> };
        const errorLogs = (result?.logs || []).filter((l: any) => l.level === 'error' || l.level === 'warn');
        if (errorLogs.length > 0) {
          consoleErrors.push({
            widgetSessionId: ls.sessionId,
            url: ls.url || null,
            errors: errorLogs.slice(0, 10),
          });
        }
      } catch { /* session may not respond */ }
    });
    await Promise.allSettled(errorPromises);
  } catch { /* ignore */ }

  return c.json({ sessions, totalErrorSessions: sessions.length, consoleErrors });
});

// Select specific columns — exclude output_log (up to 512KB per row) for list queries
// Runtime: the session row records what was actually launched, so it wins over
// the endpoint's default. "Resume as Codex/Claude" switches runtime away from
// the endpoint's, and reading the endpoint first sent JSONL lookups to the
// wrong transcript store (no structured view for the resumed session).
const sessionSelectFields = {
  id: schema.agentSessions.id,
  feedbackId: schema.agentSessions.feedbackId,
  agentEndpointId: schema.agentSessions.agentEndpointId,
  runtime: sql<string>`coalesce(${schema.agentSessions.runtime}, ${schema.agentEndpoints.runtime}, 'claude')`,
  permissionProfile: schema.agentSessions.permissionProfile,
  parentSessionId: schema.agentSessions.parentSessionId,
  status: schema.agentSessions.status,
  pid: schema.agentSessions.pid,
  exitCode: schema.agentSessions.exitCode,
  outputBytes: schema.agentSessions.outputBytes,
  lastOutputSeq: schema.agentSessions.lastOutputSeq,
  lastInputSeq: schema.agentSessions.lastInputSeq,
  launcherId: schema.agentSessions.launcherId,
  machineId: schema.agentSessions.machineId,
  ownerUserId: schema.agentSessions.ownerUserId,
  orgId: schema.agentSessions.orgId,
  claudeSessionId: schema.agentSessions.claudeSessionId,
  companionSessionId: schema.agentSessions.companionSessionId,
  cwd: schema.agentSessions.cwd,
  spriteConfigId: schema.agentSessions.spriteConfigId,
  spriteExecSessionId: schema.agentSessions.spriteExecSessionId,
  cosThreadId: schema.agentSessions.cosThreadId,
  title: schema.agentSessions.title,
  prUrls: schema.agentSessions.prUrls,
  prUrlsAdded: schema.agentSessions.prUrlsAdded,
  prUrlsHidden: schema.agentSessions.prUrlsHidden,
  createdAt: schema.agentSessions.createdAt,
  startedAt: schema.agentSessions.startedAt,
  completedAt: schema.agentSessions.completedAt,
  lastActivityAt: schema.agentSessions.lastActivityAt,
  feedbackTitle: schema.feedbackItems.title,
  feedbackAppId: schema.feedbackItems.appId,
  isSetup: schema.feedbackItems.isSetup,
  // Tags on the linked feedback row, comma-joined by SQLite. The Slack bridge
  // tags every thread it dispatches `slack` + `amirobot`, which is how the
  // admin tells an amirobot thread apart from a session someone dispatched by
  // hand (session-source.ts).
  feedbackTags: feedbackTagsSubquery(schema.agentSessions.feedbackId),
  agentName: schema.agentEndpoints.name,
  agentAppId: schema.agentEndpoints.appId,
  appProjectDir: schema.applications.projectDir,
  cosThreadName: schema.cosThreads.name,
  cosThreadAgentId: schema.cosThreads.agentId,
  cosThreadAppId: schema.cosThreads.appId,
};

function sessionBaseQuery() {
  return db
    .select(sessionSelectFields)
    .from(schema.agentSessions)
    .leftJoin(schema.feedbackItems, eq(schema.agentSessions.feedbackId, schema.feedbackItems.id))
    .leftJoin(schema.agentEndpoints, eq(schema.agentSessions.agentEndpointId, schema.agentEndpoints.id))
    .leftJoin(schema.applications, eq(schema.feedbackItems.appId, schema.applications.id))
    .leftJoin(schema.cosThreads, eq(schema.agentSessions.cosThreadId, schema.cosThreads.id));
}

type SessionRow = ReturnType<typeof sessionBaseQuery>['_']['result'][number];

async function enrichSessions(rows: SessionRow[]) {
  const liveStates = await getSessionLiveStates();

  // Build session→swarm/run lookup from wiggumRuns
  const allRunsForLookup = db.select({
    id: schema.wiggumRuns.id,
    sessionId: schema.wiggumRuns.sessionId,
    swarmId: schema.wiggumRuns.swarmId,
    iterations: schema.wiggumRuns.iterations,
  }).from(schema.wiggumRuns).all();
  const runBySessionId = new Map<string, { runId: string; swarmId: string | null }>();
  for (const r of allRunsForLookup) {
    if (r.sessionId) runBySessionId.set(r.sessionId, { runId: r.id, swarmId: r.swarmId });
    // Also check iterations JSON for legacy wiggum runs
    try {
      const iters = JSON.parse(r.iterations || '[]');
      for (const iter of iters) {
        if (iter.sessionId && !runBySessionId.has(iter.sessionId)) {
          runBySessionId.set(iter.sessionId, { runId: r.id, swarmId: r.swarmId });
        }
      }
    } catch { /* ignore */ }
  }
  const allSwarms = db.select({ id: schema.wiggumSwarms.id, name: schema.wiggumSwarms.name }).from(schema.wiggumSwarms).all();
  const swarmNameMap = new Map(allSwarms.map(s => [s.id, s.name]));

  const allMachines = db.select().from(schema.machines).all();
  const machineMap = new Map(allMachines.map(m => [m.id, m]));
  const allHarnessConfigs = db.select().from(schema.harnessConfigs).all();
  const harnessConfigMap = new Map(allHarnessConfigs.map(h => [h.id, h]));

  // A setup assistant's companion terminal has no feedback of its own.
  const setupSessionIds = new Set(rows.filter((r) => r.isSetup).map((r) => r.id));

  return rows.map((r) => {
    const live = liveStates[r.id];

    let launcherName: string | null = null;
    let launcherHostname: string | null = null;
    let machineName: string | null = null;
    let harnessName: string | null = null;
    let harnessAppPort: number | null = null;
    let isRemote = false;
    let isHarness = false;

    if (r.launcherId) {
      const launcher = getLauncher(r.launcherId);
      if (launcher) {
        launcherName = launcher.name;
        launcherHostname = launcher.hostname;
        isRemote = !launcher.isLocal;
        isHarness = !!launcher.harness;
        if (launcher.harness?.appPort) harnessAppPort = launcher.harness.appPort;
        if (launcher.machineId) {
          const machine = machineMap.get(launcher.machineId);
          if (machine) machineName = machine.name;
        }
        if (launcher.harnessConfigId) {
          const harness = harnessConfigMap.get(launcher.harnessConfigId);
          if (harness) {
            harnessName = harness.name;
            if (!harnessAppPort && harness.appPort) harnessAppPort = harness.appPort;
          }
        }
      } else {
        if (r.machineId) {
          const machine = machineMap.get(r.machineId);
          if (machine) { machineName = machine.name; isRemote = machine.type !== 'local'; }
        }
      }
    }

    return {
      id: r.id,
      ownerUserId: r.ownerUserId ?? null,
      orgId: r.orgId ?? null,
      feedbackId: r.feedbackId,
      agentEndpointId: r.agentEndpointId,
      runtime: r.runtime || 'claude',
      permissionProfile: r.permissionProfile,
      parentSessionId: r.parentSessionId,
      status: r.status,
      pid: r.pid,
      exitCode: r.exitCode,
      outputBytes: r.outputBytes,
      lastOutputSeq: r.lastOutputSeq,
      lastInputSeq: r.lastInputSeq,
      launcherId: r.launcherId,
      machineId: r.machineId,
      claudeSessionId: r.claudeSessionId,
      companionSessionId: r.companionSessionId,
      cwd: r.cwd || null,
      spriteConfigId: r.spriteConfigId,
      spriteExecSessionId: r.spriteExecSessionId,
      createdAt: r.createdAt,
      startedAt: r.startedAt,
      completedAt: r.completedAt,
      lastActivityAt: r.lastActivityAt,
      feedbackTitle: r.feedbackTitle || null,
      feedbackTags: parseFeedbackTags(r.feedbackTags),
      agentName: r.agentName || null,
      title: r.title || null,
      prUrls: (() => {
        const urls = effectivePrUrls(r.prUrls, r.prUrlsAdded, r.prUrlsHidden);
        return urls.length ? urls : null;
      })(),
      appId: r.feedbackAppId || r.agentAppId || r.cosThreadAppId || null,
      isSetup: !!r.isSetup || (!r.feedbackId && !!r.parentSessionId && setupSessionIds.has(r.parentSessionId)),
      cosThreadId: r.cosThreadId || null,
      cosThreadName: r.cosThreadName || null,
      cosThreadAgentId: r.cosThreadAgentId || null,
      inputState: live?.inputState || (r.status === 'running' ? 'active' : null),
      paneTitle: live?.paneTitle || null,
      paneCommand: live?.paneCommand || null,
      panePath: live?.panePath || null,
      // A remote transcript lives on the launcher's private agent-home disk;
      // expose an availability marker so Codex sessions (which cannot be
      // resolved by scanning the control-plane filesystem) still get the
      // structured-view controls. Plain shells never produce a transcript.
      jsonlPath: isRemote && r.permissionProfile !== 'plain'
        ? `remote://${r.launcherId}/${r.id}`
        : resolveJsonlPath(r.appProjectDir, r.cwd, r.claudeSessionId, r.runtime, r.startedAt, r.status),
      launcherName,
      launcherHostname,
      machineName,
      harnessName,
      isRemote,
      isHarness,
      harnessAppPort,
      // Swarm/wiggum run linkage
      ...((() => {
        const runInfo = runBySessionId.get(r.id);
        if (!runInfo) return {};
        return {
          wiggumRunId: runInfo.runId,
          swarmId: runInfo.swarmId || null,
          swarmName: runInfo.swarmId ? (swarmNameMap.get(runInfo.swarmId) || null) : null,
        };
      })()),
    };
  });
}

/** Build the full session list (no filters). Used by admin-push for WebSocket broadcast. */
export async function buildSessionList() {
  const rows = sessionBaseQuery()
    .where(ne(schema.agentSessions.status, 'deleted'))
    .orderBy(desc(schema.agentSessions.createdAt))
    .all();
  return enrichSessions(rows);
}

agentSessionRoutes.get('/', async (c) => {
  const scope = memberSessionScope(getAdminUser(c));
  const feedbackId = c.req.query('feedbackId');
  const includeDeleted = c.req.query('includeDeleted') === 'true';
  const includeParam = c.req.query('include');
  const includeIds = includeParam ? includeParam.split(',').filter(Boolean) : [];
  const limitParam = c.req.query('limit');
  const limit = limitParam ? Math.min(parseInt(limitParam, 10) || 200, 1000) : 0;

  let rows;
  if (feedbackId) {
    const where = includeDeleted
      ? eq(schema.agentSessions.feedbackId, feedbackId)
      : and(eq(schema.agentSessions.feedbackId, feedbackId), ne(schema.agentSessions.status, 'deleted'));
    rows = sessionBaseQuery()
      .where(and(where, scope))
      .orderBy(desc(schema.agentSessions.createdAt))
      .all();
  } else if (includeIds.length > 0) {
    const activeStatuses = ['running', 'pending', 'dispatching'];
    const notDeleted = ne(schema.agentSessions.status, 'deleted');
    const isActive = inArray(schema.agentSessions.status, activeStatuses);
    const isIncluded = inArray(schema.agentSessions.id, includeIds);
    const where = includeDeleted
      ? or(isActive, isIncluded)
      : and(notDeleted, or(isActive, isIncluded));
    rows = sessionBaseQuery()
      .where(and(where, scope))
      .orderBy(desc(schema.agentSessions.createdAt))
      .all();
    const recentLimit = limit || 100;
    const existingIds = new Set(rows.map(r => r.id));
    const recentWhere = includeDeleted ? scope : and(notDeleted, scope);
    const recentRows = sessionBaseQuery()
      .where(recentWhere)
      .orderBy(desc(schema.agentSessions.createdAt))
      .limit(recentLimit)
      .all();
    for (const r of recentRows) {
      if (!existingIds.has(r.id)) {
        rows.push(r);
        existingIds.add(r.id);
      }
    }
  } else {
    const where = includeDeleted ? scope : and(ne(schema.agentSessions.status, 'deleted'), scope);
    const q = sessionBaseQuery()
      .where(where)
      .orderBy(desc(schema.agentSessions.createdAt));
    rows = limit ? q.limit(limit).all() : q.all();
  }

  const sessions = await enrichSessions(rows);
  return c.json(sessions);
});

agentSessionRoutes.get('/:id', async (c) => {
  const id = c.req.param('id');
  const session = db
    .select()
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, id))
    .get();

  if (!session) {
    return c.json({ error: 'Not found' }, 404);
  }
  if (!visibleToMember(session, getAdminUser(c))) {
    return c.json({ error: 'Not found' }, 404);
  }

  const prUrls = effectivePrUrls(session.prUrls, session.prUrlsAdded, session.prUrlsHidden);
  const feedbackTags = session.feedbackId
    ? parseFeedbackTags(
      db.select({ tags: feedbackTagsSubquery(schema.feedbackItems.id) })
        .from(schema.feedbackItems)
        .where(eq(schema.feedbackItems.id, session.feedbackId))
        .get()?.tags,
    )
    : null;
  return c.json({ ...session, feedbackTags, prUrls: prUrls.length ? JSON.stringify(prUrls) : null });
});

// Correct the session's PR badges by hand: `{ add }` takes a PR URL,
// `owner/repo#123` or a bare number (resolved against the session's repo);
// `{ remove }` takes a URL currently shown. See pr-overrides.ts.
agentSessionRoutes.post('/:id/pr-urls', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({})) as { add?: unknown; remove?: unknown };
  const session = db.select().from(schema.agentSessions).where(eq(schema.agentSessions.id, id)).get();
  if (!session || !visibleToMember(session, getAdminUser(c))) {
    return c.json({ error: 'Not found' }, 404);
  }
  const detected = parseUrlList(session.prUrls);
  const added = parseUrlList(session.prUrlsAdded);
  const hidden = parseUrlList(session.prUrlsHidden);

  let add: string | undefined;
  if (typeof body.add === 'string' && body.add.trim()) {
    const bareNumber = /^\s*(?:PR\s*)?#?\d+\s*$/i.test(body.add);
    const repo = bareNumber ? await defaultRepoForSession([...added, ...detected], session.cwd) : null;
    const url = normalizePrInput(body.add, repo);
    if (!url) {
      return c.json({ error: bareNumber
        ? 'Could not tell which repo this PR number is in; paste the full PR URL'
        : 'Expected a GitHub PR URL, owner/repo#123, or a PR number' }, 400);
    }
    add = url;
  }
  const remove = typeof body.remove === 'string' && body.remove ? body.remove : undefined;
  if (!add && !remove) return c.json({ error: 'Nothing to change: pass add or remove' }, 400);

  const next = applyPrOverride(detected, added, hidden, { add, remove });
  const addedJson = next.added.length ? JSON.stringify(next.added) : null;
  const hiddenJson = next.hidden.length ? JSON.stringify(next.hidden) : null;
  db.update(schema.agentSessions)
    .set({ prUrlsAdded: addedJson, prUrlsHidden: hiddenJson })
    .where(eq(schema.agentSessions.id, id))
    .run();
  return c.json({ id, prUrls: effectivePrUrls(session.prUrls, addedJson, hiddenJson), added: add || null });
});

agentSessionRoutes.post('/:id/kill', async (c) => {
  const id = c.req.param('id');
  const session = db.select().from(schema.agentSessions).where(eq(schema.agentSessions.id, id)).get();
  if (!session || !visibleToMember(session, getAdminUser(c))) {
    return c.json({ error: 'Session not running or not found' }, 404);
  }
  const killed = await killSession(id);

  if (!killed) {
    return c.json({ error: 'Session not running or not found' }, 404);
  }

  return c.json({ id, killed: true });
});

agentSessionRoutes.post('/:id/fork', async (c) => {
  const id = c.req.param('id');
  const user = getAdminUser(c);
  const parent = db.select().from(schema.agentSessions).where(eq(schema.agentSessions.id, id)).get();
  if (!parent || !visibleToMember(parent, user)) return c.json({ error: 'Session not found' }, 404);
  if (user.role === 'member' && user.launcherId && parent.launcherId !== user.launcherId) {
    return c.json({ error: 'Fork on your assigned machine only' }, 403);
  }
  const body = await c.req.json().catch(() => ({}));
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Expected an object' }, 400);
  if (body.additionalPrompt !== undefined && typeof body.additionalPrompt !== 'string') {
    return c.json({ error: 'additionalPrompt must be a string' }, 400);
  }
  try {
    return c.json(await forkAgentSession(id, body.additionalPrompt));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Fork failed' }, 400);
  }
});

agentSessionRoutes.post('/:id/resume', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const parent = db.select().from(schema.agentSessions).where(eq(schema.agentSessions.id, id)).get();
  const user = getAdminUser(c);
  if (!parent || !visibleToMember(parent, user)) return c.json({ error: 'Session not found' }, 404);
  const targetLauncherId = user.role === 'member' && user.launcherId ? user.launcherId : body.launcherId || undefined;
  const permissionProfile = body.permissionProfile || undefined;
  const runtime = body.runtime || undefined;
  const additionalPrompt = typeof body.additionalPrompt === 'string' ? body.additionalPrompt : undefined;
  if (body.model !== undefined && (typeof body.model !== 'string' || !MODEL_ID_PATTERN.test(body.model))) {
    return c.json({ error: 'Invalid model identifier' }, 400);
  }
  try {
    let peerAddress: string | null = null;
    try { peerAddress = getConnInfo(c).remote.address ?? null; } catch { /* non-Node test adapter */ }
    const context = resumeRequestContext(c.req.raw.headers, user, peerAddress);
    if (requiresResumeClientRefresh(context.source)) {
      console.log(`[resume-audit] ${JSON.stringify({ timestamp: new Date().toISOString(), event: 'blocked_stale_client', parentSessionId: id, request: context })}`);
      return c.json({ error: 'Refresh this ProPanes page before resuming. Its composer needs the explicit-resume update.' }, 409);
    }
    const { sessionId } = await resumeAgentSession(id, targetLauncherId, permissionProfile, additionalPrompt, runtime, body.model, context);
    return c.json({ sessionId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Resume failed';
    return c.json({ error: msg }, err instanceof ResumeConflictError ? 409 : 400);
  }
});

agentSessionRoutes.post('/:id/archive', async (c) => {
  const id = c.req.param('id');
  const session = db
    .select()
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, id))
    .get();

  if (!session) {
    return c.json({ error: 'Not found' }, 404);
  }
  if (!visibleToMember(session, getAdminUser(c))) {
    return c.json({ error: 'Not found' }, 404);
  }

  if (session.status === 'running' || session.status === 'pending') {
    await killSession(id);
  }

  db.update(schema.agentSessions)
    .set({ status: 'deleted', completedAt: session.completedAt || new Date().toISOString() })
    .where(eq(schema.agentSessions.id, id))
    .run();

  return c.json({ id, archived: true });
});

// Where does this session's tmux actually live? On Kubernetes deployments the
// answer is a pod, not an SSH host — the admin UI calls this to build a
// `kubectl exec` attach command instead of requiring sshd on the pod. Returns
// { kubernetes: null } when the server isn't in a cluster or the session runs
// on an SSH-reachable machine launcher (the SSH flow stays correct there).
agentSessionRoutes.get('/:id/terminal-target', async (c) => {
  const id = c.req.param('id');
  const session = db
    .select()
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, id))
    .get();
  if (!session || !visibleToMember(session, getAdminUser(c))) {
    return c.json({ error: 'Not found' }, 404);
  }

  // The pod hostname IS the pod name, both for this control-plane pod and for
  // per-user launcher pods (which report os.hostname() on registration).
  let pod = osHostname();
  let container: string | null = process.env.PROPANES_K8S_CONTAINER || null;
  if (session.launcherId) {
    const launcher = getLauncher(session.launcherId);
    if (launcher && !launcher.isLocal) {
      if (launcher.machineId) return c.json({ kubernetes: null }); // SSH machine, not a pod
      if (launcher.hostname) {
        pod = launcher.hostname;
        container = 'launcher'; // charts/propanes-agent container name
      }
    }
  }

  let namespace: string | null = process.env.PROPANES_K8S_NAMESPACE || null;
  if (!namespace && process.env.KUBERNETES_SERVICE_HOST) {
    try {
      namespace = readFileSync('/var/run/secrets/kubernetes.io/serviceaccount/namespace', 'utf8').trim() || null;
    } catch {
      namespace = null;
    }
  }
  if (!namespace) return c.json({ kubernetes: null });

  return c.json({
    kubernetes: {
      namespace,
      pod,
      container,
      command: `kubectl exec -it -n ${namespace}${container ? ` -c ${container}` : ''} ${pod} -- tmux -L propanes attach-session -t pw-${id}`,
    },
  });
});

agentSessionRoutes.post('/:id/open-terminal', async (c) => {
  if (process.platform !== 'darwin') {
    return c.json({ error: 'Open in Terminal.app is only supported on macOS' }, 400);
  }
  const sessionId = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const { sshUser, sshHost, sshPort } = body as { sshUser?: string; sshHost?: string; sshPort?: number };

  let command: string;
  if (sshUser && sshHost) {
    if (!/^[a-zA-Z0-9._-]+$/.test(sshUser) || !/^[a-zA-Z0-9._-]+$/.test(sshHost)) {
      return c.json({ error: 'Invalid sshUser or sshHost' }, 400);
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
      return c.json({ error: 'Invalid sessionId' }, 400);
    }
    const portFlag = sshPort ? ` -p ${Number(sshPort)}` : '';
    command = `ssh ${sshUser}@${sshHost}${portFlag} -t "tmux -L propanes attach-session -t pw-${sessionId}"`;
  } else {
    command = `tmux -L propanes attach-session -t pw-${sessionId}`;
  }

  const { exec } = await import('node:child_process');
  const escaped = command.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  exec(`osascript -e 'tell application "Terminal" to do script "${escaped}"' -e 'tell application "Terminal" to activate'`);
  return c.json({ ok: true, command });
});

agentSessionRoutes.post('/:id/send-keys', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const { keys, enter } = body as { keys?: string; enter?: boolean };
  if (!keys) return c.json({ error: 'keys is required' }, 400);

  const session = db.select().from(schema.agentSessions).where(eq(schema.agentSessions.id, id)).get();
  if (!session || !visibleToMember(session, getAdminUser(c))) return c.json({ error: 'Session not found' }, 404);

  if (session.launcherId) {
    const launcher = getLauncher(session.launcherId);
    if (launcher && !launcher.isLocal) {
      try {
        const { ulid } = await import('ulidx');
        const reqId = ulid();
        const result = await sendAndWait(session.launcherId, {
          type: 'send_keys' as const,
          sessionId: reqId,
          targetSessionId: id,
          keys,
          enter,
        }, 'send_keys_result', 10_000) as any;
        return c.json({ ok: result.ok, error: result.error });
      } catch (err: any) {
        return c.json({ ok: false, error: err.message }, 500);
      }
    }
  }

  // Local — write to PTY via session-service
  try {
    await sendKeysSessionRemote(id, keys, enter !== false);
    return c.json({ ok: true });
  } catch (err: any) {
    return c.json({ ok: false, error: err.message }, 500);
  }
});

// Drag-and-drop / paste uploads targeted at a session: store on the server,
// and when the session runs on a remote launcher, also materialize the file
// in that machine's temp dir so the pasted path resolves where the agent runs.
const WRITE_FILE_MAX_BYTES = 50 * 1024 * 1024;

agentSessionRoutes.post('/:id/drop-files', async (c) => {
  const id = c.req.param('id');
  const contentType = c.req.header('content-type') || '';
  if (!contentType.includes('multipart/form-data')) {
    return c.json({ error: 'Expected multipart/form-data' }, 400);
  }

  const session = db.select().from(schema.agentSessions).where(eq(schema.agentSessions.id, id)).get();
  if (!session || !visibleToMember(session, getAdminUser(c))) return c.json({ error: 'Session not found' }, 404);

  const formData = await c.req.formData();
  const files = formData.getAll('files').filter((f): f is File => f instanceof File);
  if (files.length === 0) return c.json({ error: 'No files provided' }, 400);

  const stored = await storeUploads(files, { sessionId: id });

  const launcher = session.launcherId ? getLauncher(session.launcherId) : null;
  if (launcher && !launcher.isLocal) {
    const { readFile } = await import('node:fs/promises');
    const { ulid } = await import('ulidx');
    const remote: typeof stored = [];
    for (const f of stored) {
      if (f.size > WRITE_FILE_MAX_BYTES) {
        return c.json({ error: `${f.originalName} is too large for remote transfer (max ${WRITE_FILE_MAX_BYTES / (1024 * 1024)}MB)` }, 413);
      }
      try {
        const buf = await readFile(f.path);
        const result = await sendAndWait(session.launcherId!, {
          type: 'write_file' as const,
          sessionId: ulid(),
          filename: f.filename,
          contentBase64: buf.toString('base64'),
        }, 'write_file_result', 30_000) as any;
        if (!result.ok || !result.path) {
          return c.json({ error: result.error || 'Launcher failed to write file' }, 502);
        }
        remote.push({ ...f, path: result.path });
      } catch (err: any) {
        return c.json({ error: err.message }, 502);
      }
    }
    return c.json({ files: remote }, 201);
  }

  return c.json({ files: stored }, 201);
});

agentSessionRoutes.post('/:id/capture-pane', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const { lastN } = body as { lastN?: number };

  const session = db.select().from(schema.agentSessions).where(eq(schema.agentSessions.id, id)).get();
  if (!session || !visibleToMember(session, getAdminUser(c))) return c.json({ error: 'Session not found' }, 404);

  if (session.launcherId) {
    const launcher = getLauncher(session.launcherId);
    if (launcher && !launcher.isLocal) {
      try {
        const { ulid } = await import('ulidx');
        const reqId = ulid();
        const result = await sendAndWait(session.launcherId, {
          type: 'capture_pane' as const,
          sessionId: reqId,
          targetSessionId: id,
          lastN,
        }, 'capture_pane_result', 10_000) as any;
        return c.json({ ok: result.ok, content: result.content, error: result.error });
      } catch (err: any) {
        return c.json({ ok: false, error: err.message }, 500);
      }
    }
  }

  // Local — get output buffer from session-service
  try {
    const { captureSessionOutput } = await import('../session-service-client.js');
    const content = await captureSessionOutput(id);
    return c.json({ ok: true, content });
  } catch (err: any) {
    return c.json({ ok: false, error: err.message }, 500);
  }
});

agentSessionRoutes.get('/:id/jsonl-files', async (c) => {
  const id = c.req.param('id');
  const row = db
    .select({
      claudeSessionId: schema.agentSessions.claudeSessionId,
      runtime: sql<string>`coalesce(${schema.agentSessions.runtime}, ${schema.agentEndpoints.runtime}, 'claude')`,
      status: schema.agentSessions.status,
      cwd: schema.agentSessions.cwd,
      ownerUserId: schema.agentSessions.ownerUserId,
      orgId: schema.agentSessions.orgId,
      startedAt: schema.agentSessions.startedAt,
      appProjectDir: schema.applications.projectDir,
    })
    .from(schema.agentSessions)
    .leftJoin(schema.feedbackItems, eq(schema.agentSessions.feedbackId, schema.feedbackItems.id))
    .leftJoin(schema.agentEndpoints, eq(schema.agentSessions.agentEndpointId, schema.agentEndpoints.id))
    .leftJoin(schema.applications, eq(schema.feedbackItems.appId, schema.applications.id))
    .where(eq(schema.agentSessions.id, id))
    .get();

  if (!row) {
    return c.json({ error: 'Session not found' }, 404);
  }
  if (!visibleToMember(row, getAdminUser(c))) {
    return c.json({ error: 'Session not found' }, 404);
  }

  const jsonlPath = resolveJsonlPath(row.appProjectDir, row.cwd, row.claudeSessionId, row.runtime, row.startedAt, row.status, id);
  if (!jsonlPath) {
    return c.json({ error: 'No JSONL path available' }, 400);
  }

  // Codex sessions don't have continuations or subagents — there's just one
  // rollout file per session. List it directly.
  const isCodex = row.runtime === 'codex';
  const resolvedSessionId = isCodex && jsonlPath
    ? basename(jsonlPath, '.jsonl').replace(/^rollout-\d{4}-\d{2}-\d{2}T[\d-]+-/, '')
    : basename(jsonlPath, '.jsonl');
  const files = existsSync(jsonlPath)
    ? (isCodex
        ? [{ id: `main:${resolvedSessionId || basename(jsonlPath, '.jsonl')}`, claudeSessionId: resolvedSessionId || basename(jsonlPath, '.jsonl'), type: 'main' as const, label: `Codex: ${basename(jsonlPath)}`, filePath: jsonlPath, order: 0, parentSessionId: undefined, agentId: undefined }]
        : listJsonlFiles(jsonlPath, findContinuationJsonlsCached))
    : [];
  return c.json({
    claudeSessionId: resolvedSessionId,
    runtime: row.runtime || 'claude',
    files: files.map(f => ({
      id: f.id,
      claudeSessionId: f.claudeSessionId,
      type: f.type,
      label: f.label,
      parentSessionId: f.parentSessionId || null,
      agentId: f.agentId || null,
      order: f.order,
    })),
  });
});

// MCP tools that return embedded resources (e.g. Google Drive downloads, file
// attachments) persist the full binary payload under `mcpMeta.structuredContent`
// — a single 15MB+ line is enough to freeze mobile Safari's JSON parser.
// The admin client never reads this field, so drop it unconditionally.
// On mobile (tail requested) we also elide inline base64 image `source.data`:
// a transcript with 100+ screenshots easily crosses the 5MB mark even after
// tailing. Instead of dropping the image entirely, we replace the payload
// with a `_redacted.url` pointing at /:id/jsonl-image/:uuid/:imgIndex so the
// client can lazy-load each image individually via a plain <img src>.
function redactJsonlLine(line: string, dropImageData: boolean, sessionId: string): string {
  if (line.length < 8192) return line;
  let obj: any;
  try { obj = JSON.parse(line); } catch { return line; }
  let mutated = false;
  if (obj && typeof obj === 'object' && obj.mcpMeta && typeof obj.mcpMeta === 'object' && obj.mcpMeta.structuredContent) {
    obj.mcpMeta = { ...obj.mcpMeta, structuredContent: { _elided: true } };
    mutated = true;
  }
  if (dropImageData && obj && Array.isArray(obj.message?.content)) {
    // imgIdx counts every base64 image block in document order — the
    // jsonl-image endpoint must walk the same order to resolve the index.
    let imgIdx = 0;
    for (const block of obj.message.content) {
      if (!block || typeof block !== 'object' || !Array.isArray(block.content)) continue;
      for (const inner of block.content) {
        if (inner?.type !== 'image' || inner.source?.type !== 'base64') continue;
        if (typeof inner.source.data === 'string' && inner.source.data.length > 0) {
          inner._redacted = {
            originalSize: inner.source.data.length,
            ...(typeof obj.uuid === 'string' && obj.uuid
              ? { url: `/api/v1/admin/agent-sessions/${sessionId}/jsonl-image/${obj.uuid}/${imgIdx}` }
              : {}),
          };
          inner.source.data = '';
          mutated = true;
        }
        imgIdx++;
      }
    }
  }
  return mutated ? JSON.stringify(obj) : line;
}

function redactLines(lines: string[], dropImageData: boolean, sessionId: string): string[] {
  return lines.map(l => redactJsonlLine(l, dropImageData, sessionId));
}

// Decode a differential-update cursor (opaque base64url of {v:1, o:{key:byteOffset}}).
// Returns null for 'init' / malformed cursors — callers fall back to a full snapshot.
function decodeJsonlCursor(cursorParam: string): Record<string, number> | null {
  if (cursorParam === 'init') return null;
  try {
    const decoded = JSON.parse(Buffer.from(cursorParam, 'base64url').toString('utf-8'));
    if (decoded?.v === 1 && decoded.o && typeof decoded.o === 'object') {
      const offsets: Record<string, number> = {};
      for (const [k, v] of Object.entries(decoded.o)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) offsets[k] = v;
      }
      return offsets;
    }
  } catch { /* malformed → full snapshot */ }
  return null;
}

function injectSubagentId(line: string, agentId: string | undefined): string {
  if (!agentId) return line;
  try {
    const obj = JSON.parse(line);
    obj._subagentId = agentId;
    return JSON.stringify(obj);
  } catch {
    return line;
  }
}

// Weak ETag over the involved files' identity + size + mtime, so unchanged
// polls in the legacy full-text mode can be answered with an empty 304
// instead of re-shipping a multi-MB body.
function computeJsonlEtag(units: JsonlUnit[], tailN: number): string {
  const h = createHash('sha1');
  for (const u of units) {
    try {
      const s = statSync(u.path);
      h.update(`${u.key}:${s.size}:${s.mtimeMs};`);
    } catch {
      h.update(`${u.key}:gone;`);
    }
  }
  h.update(`tail=${tailN}`);
  return `W/"${h.digest('hex')}"`;
}

interface JsonlRequestParams {
  /** optional: specific file id like "main:uuid", "cont:uuid", "sub:uuid:agentId" */
  fileFilter?: string;
  /** Optional: return only the last N lines of the merged output. Keeps the
   *  initial payload small for mobile clients that freeze parsing multi-MB
   *  JSONL synchronously. Desktop callers can omit it for the full history. */
  tail?: string;
  /** Differential updates: 'init' (first poll) or an opaque cursor from a
   *  previous response. Switches the response to JSON with only the bytes
   *  appended since the cursor, instead of the entire merged transcript. */
  cursor?: string;
  /** Load earlier history: a `historyCursor` from a snapshot or a previous
   *  history page. Answers one bounded page of the lines just below it. */
  history?: string;
  /** Byte budget for one history page (clamped server-side). */
  historyBytes?: string;
}

const MIN_HISTORY_PAGE_BYTES = 64 * 1024;
const MAX_HISTORY_PAGE_BYTES = 8 * 1024 * 1024;

const handleJsonlRequest = async (c: Context, params: JsonlRequestParams) => {
  const id = c.req.param('id');
  if (!id) {
    return c.json({ error: 'Missing session id' }, 400);
  }
  const fileFilter = params.fileFilter;
  const tailParam = params.tail;
  const tailN = tailParam ? Math.max(0, parseInt(tailParam, 10) || 0) : 0;
  // Treat any tail request as a mobile client for redaction purposes.
  const dropImageData = tailN > 0;
  const cursorParam = params.cursor;
  const historyParam = params.history || undefined;
  const isDifferential = (cursorParam !== undefined && cursorParam !== '') || !!historyParam;
  const historyBytes = Math.min(MAX_HISTORY_PAGE_BYTES, Math.max(MIN_HISTORY_PAGE_BYTES,
    parseInt(params.historyBytes || '', 10) || DEFAULT_JSONL_HISTORY_CHUNK_BYTES));
  // Expected-missing transcript: the agent is still spinning up, the session
  // has no resolvable JSONL path (plain terminal), or a filtered file vanished.
  // Differential pollers hit this every few seconds and Chrome logs every
  // non-2xx request to the console, so answer with an empty 200 delta flagged
  // `pending` instead of a 404/400. The cursor is echoed back untouched so the
  // client keeps its offsets if the file reappears. Legacy full-text consumers
  // keep the original error contract.
  const pendingDelta = () =>
    c.json({ cursor: cursorParam || 'init', reset: false, order: [], files: [], pending: true });
  const row = db
    .select({
      claudeSessionId: schema.agentSessions.claudeSessionId,
      cwd: schema.agentSessions.cwd,
      status: schema.agentSessions.status,
      ownerUserId: schema.agentSessions.ownerUserId,
      orgId: schema.agentSessions.orgId,
      runtime: sql<string>`coalesce(${schema.agentSessions.runtime}, ${schema.agentEndpoints.runtime}, 'claude')`,
      startedAt: schema.agentSessions.startedAt,
      launcherId: schema.agentSessions.launcherId,
      appProjectDir: schema.applications.projectDir,
    })
    .from(schema.agentSessions)
    .leftJoin(schema.feedbackItems, eq(schema.agentSessions.feedbackId, schema.feedbackItems.id))
    .leftJoin(schema.agentEndpoints, eq(schema.agentSessions.agentEndpointId, schema.agentEndpoints.id))
    .leftJoin(schema.applications, eq(schema.feedbackItems.appId, schema.applications.id))
    .where(eq(schema.agentSessions.id, id))
    .get();

  if (!row) {
    return c.json({ error: 'Session not found' }, 404);
  }
  if (!visibleToMember(row, getAdminUser(c))) {
    return c.json({ error: 'Session not found' }, 404);
  }

  // Remote launcher sessions keep CLI state and transcripts on their private
  // agent-home PVC. Ask that launcher for the same differential snapshot the
  // local path below would produce; the control plane cannot read that disk.
  const launcher = row.launcherId ? getLauncher(row.launcherId) : null;
  if (isDifferential && launcher && !launcher.isLocal) {
    try {
      const { ulid } = await import('ulidx');
      const result = await sendAndWait(row.launcherId!, {
        type: 'read_session_jsonl' as const,
        sessionId: ulid(),
        targetSessionId: id,
        projectDir: row.appProjectDir,
        cwd: row.cwd,
        claudeSessionId: row.claudeSessionId,
        runtime: (row.runtime === 'codex' ? 'codex' : 'claude'),
        startedAt: row.startedAt,
        status: row.status,
        fileFilter,
        tail: tailN,
        cursor: cursorParam || 'init',
        ...(historyParam ? { history: historyParam, historyBytes } : {}),
      }, 'read_session_jsonl_result', 10_000) as any;
      if (!result.ok) return c.json({ error: result.error || 'Remote transcript read failed' }, 502);
      if (result.pending) return pendingDelta();
      if (historyParam && !result.historyPage) {
        return c.json({ error: 'This launcher is too old to page transcript history' }, 501);
      }
      const files = (result.files || []).map((file: { key: string; lines: string }) => ({
        key: file.key,
        lines: redactLines(file.lines.split('\n'), dropImageData, id).join('\n'),
      }));
      return c.json({
        cursor: result.cursor || cursorParam || 'init',
        reset: !!result.reset,
        order: result.order || [],
        files,
        ...(result.more ? { more: true } : {}),
        ...(result.skippedBytes > 0 ? { skippedBytes: result.skippedBytes } : {}),
        ...(result.earlierBytes != null ? { earlierBytes: result.earlierBytes } : {}),
        ...(result.historyCursor ? { historyCursor: result.historyCursor } : {}),
      });
    } catch (err: any) {
      return c.json({ error: err?.message || 'Remote launcher unavailable' }, 502);
    }
  }

  const jsonlPath = resolveJsonlPath(row.appProjectDir, row.cwd, row.claudeSessionId, row.runtime, row.startedAt, row.status, id);
  if (!jsonlPath) {
    if (isDifferential) return pendingDelta();
    return c.json({ error: 'No JSONL path available' }, 400);
  }
  if (!existsSync(jsonlPath)) {
    if (isDifferential) return pendingDelta();
    return c.json({ error: `JSONL file not found: ${jsonlPath}` }, 404);
  }

  const isCodex = row.runtime === 'codex';
  const isLive = row.status === 'running' || row.status === 'pending';
  // Codex rollout lines are served unfiltered (no progress/file-history-snapshot
  // noise to strip); claude transcripts go through filterJsonlLines.
  const splitLines = (text: string) =>
    isCodex ? text.split('\n').filter(l => l.trim()) : filterJsonlLines(text);

  // Resolve the ordered list of physical files in merge order.
  let units: JsonlUnit[];
  if (fileFilter && !isCodex) {
    const allFiles = listJsonlFiles(jsonlPath, findContinuationJsonlsCached);
    const target = allFiles.find(f => f.id === fileFilter);
    if (!target) {
      if (isDifferential) return pendingDelta();
      return c.json({ error: `File not found: ${fileFilter}` }, 404);
    }
    if (!existsSync(target.filePath)) {
      if (isDifferential) return pendingDelta();
      return c.json({ error: `File missing on disk: ${target.filePath}` }, 404);
    }
    // Single file, no _subagentId injection — matches the legacy ?file= behavior.
    const baseDir = dirname(jsonlPath);
    const key = target.filePath.startsWith(baseDir + '/')
      ? target.filePath.slice(baseDir.length + 1)
      : target.filePath;
    units = [{ key, path: target.filePath }];
  } else {
    // Merged view (codex always has just the one rollout file).
    units = collectJsonlUnits(jsonlPath, isCodex, findContinuationJsonlsCached);
  }

  // History page: one bounded chunk of the lines just below the history
  // cursor, for a viewer that scrolled to the top of a snapshot that skipped
  // old history. The client prepends these per file.
  if (historyParam) {
    const floor = decodeJsonlHistoryCursor(historyParam);
    if (!floor) return c.json({ error: 'Malformed history cursor' }, 400);
    const page = readJsonlHistoryChunk(units, floor, historyBytes);
    const files = page.chunks
      .map(ch => ({
        key: ch.unit.key,
        lines: redactLines(
          splitLines(ch.text).map(l => injectSubagentId(l, ch.unit.subagentId)),
          dropImageData,
          id,
        ).join('\n'),
      }))
      .filter(f => f.lines.length > 0);
    return c.json({
      history: true,
      order: units.map(u => u.key),
      files,
      earlierBytes: page.remainingBytes,
      ...(page.cursor ? { historyCursor: page.cursor } : {}),
    });
  }

  // Differential mode: ship only bytes appended past the cursor's per-file
  // offsets. The merged stream is NOT append-only (subagent lines interleave
  // after each file's lines), so the cursor tracks byte offsets per physical
  // file and the client rebuilds the merge locally from `order`.
  if (cursorParam !== undefined && cursorParam !== '') {
    // For terminal-status sessions consume a trailing partial line too —
    // nothing will ever complete it.
    const consumePartial = !isLive;
    // A cursor naming a file that no longer exists means the main transcript
    // rotated (not merely that a subagent/continuation was added); that, a
    // shrunken file, or no cursor at all yields a snapshot (`reset`), so
    // mobile tailing applies and the browser drops pre-clear buffers.
    //
    // The read is bounded: at most a response budget of file bytes per call
    // (`more` tells the client to poll again immediately), and a snapshot
    // skips the oldest history of oversized files. Unbounded, a session with
    // hundreds of MB of subagent transcripts blocked the event loop for
    // seconds per poll and then failed to serialize ("Invalid string length").
    const delta = readJsonlUnitsDelta(units, decodeJsonlCursor(cursorParam), {
      consumePartial,
      // The tail trim below needs the whole snapshot in one response.
      unpagedSnapshot: tailN > 0,
    });
    // Tail applies only to the snapshot (reset) response; subsequent deltas
    // are naturally small. The trimmed lines stay loadable as history.
    trimJsonlDeltaTail(delta, tailN, isCodex);
    addSubagentHeads(delta, units);
    const reset = delta.reset;
    const result = {
      newOffsets: delta.newOffsets,
      chunks: delta.chunks
        .map(ch => ({ unit: ch.unit, lines: splitLines(ch.text) }))
        .filter(ch => ch.lines.length > 0),
    };

    const files = result.chunks
      .filter(ch => ch.lines.length > 0)
      .map(ch => ({
        key: ch.unit.key,
        lines: redactLines(
          ch.lines.map(l => injectSubagentId(l, ch.unit.subagentId)),
          dropImageData,
          id,
        ).join('\n'),
      }));

    const cursor = Buffer.from(JSON.stringify({ v: 1, o: result.newOffsets })).toString('base64url');
    const history = reset ? jsonlHistoryState(units, delta.floorOffsets) : null;
    return c.json({
      cursor,
      reset,
      order: units.map(u => u.key),
      files,
      ...(delta.more ? { more: true } : {}),
      ...(delta.skippedBytes > 0 ? { skippedBytes: delta.skippedBytes } : {}),
      ...(history ? { earlierBytes: history.remainingBytes } : {}),
      ...(history?.cursor ? { historyCursor: history.cursor } : {}),
    });
  }

  // Legacy full-text mode (one-shot consumers like the session summary view).
  // A stat-based weak ETag lets unchanged re-fetches answer with an empty 304.
  const etag = computeJsonlEtag(units, tailN);
  if (c.req.header('if-none-match') === etag) {
    c.header('ETag', etag);
    return c.body(null, 304);
  }
  // Same snapshot bounds as the differential path, so an oversized session
  // answers with its newest history instead of failing to build the body.
  const snapshot = readJsonlUnitsDelta(units, null, { consumePartial: true, unpagedSnapshot: true });
  const allLines: string[] = [];
  for (const ch of snapshot.chunks) {
    for (const line of splitLines(ch.text)) allLines.push(injectSubagentId(line, ch.unit.subagentId));
  }
  const out = tailN > 0 ? allLines.slice(-tailN) : allLines;
  c.header('ETag', etag);
  return c.text(redactLines(out, dropImageData, id).join('\n'));
};

agentSessionRoutes.get('/:id/jsonl', (c) =>
  handleJsonlRequest(c, {
    fileFilter: c.req.query('file'),
    tail: c.req.query('tail'),
    cursor: c.req.query('cursor'),
  }),
);

// Same handler, cursor in the body. The differential cursor carries a byte
// offset per physical transcript file, so a session with hundreds of subagent
// JSONLs produces a cursor tens of kilobytes long — far past Node's 16 KB
// header cap, which answers the poll with an unhelpful HTTP 431. Posting the
// cursor keeps long sessions pollable regardless of how many files they span.
agentSessionRoutes.post('/:id/jsonl', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const { file, tail, cursor, history, historyBytes } = body as Record<string, unknown>;
  return handleJsonlRequest(c, {
    fileFilter: typeof file === 'string' && file ? file : undefined,
    tail: typeof tail === 'number' || typeof tail === 'string' ? String(tail) : undefined,
    cursor: typeof cursor === 'string' ? cursor : undefined,
    history: typeof history === 'string' && history ? history : undefined,
    historyBytes: typeof historyBytes === 'number' || typeof historyBytes === 'string' ? String(historyBytes) : undefined,
  });
});

// Serve a single inline image out of a session's JSONL transcript. The mobile
// tail path above elides base64 payloads and stamps each with a URL pointing
// here, so the browser lazy-loads images one at a time instead of parsing
// them all inside one multi-MB JSONL response. `uuid` is the JSONL line's
// message uuid; `imgIndex` is the image's document-order position within that
// line (same walk order as redactJsonlLine).
agentSessionRoutes.get('/:id/jsonl-image/:uuid/:imgIndex', async (c) => {
  const id = c.req.param('id');
  const uuid = c.req.param('uuid');
  const imgIndex = parseInt(c.req.param('imgIndex'), 10);
  if (!/^[A-Za-z0-9_-]+$/.test(uuid) || !Number.isInteger(imgIndex) || imgIndex < 0) {
    return c.json({ error: 'Bad image reference' }, 400);
  }
  const row = db
    .select({
      claudeSessionId: schema.agentSessions.claudeSessionId,
      cwd: schema.agentSessions.cwd,
      status: schema.agentSessions.status,
      ownerUserId: schema.agentSessions.ownerUserId,
      orgId: schema.agentSessions.orgId,
      runtime: sql<string>`coalesce(${schema.agentSessions.runtime}, ${schema.agentEndpoints.runtime}, 'claude')`,
      startedAt: schema.agentSessions.startedAt,
      appProjectDir: schema.applications.projectDir,
    })
    .from(schema.agentSessions)
    .leftJoin(schema.feedbackItems, eq(schema.agentSessions.feedbackId, schema.feedbackItems.id))
    .leftJoin(schema.agentEndpoints, eq(schema.agentSessions.agentEndpointId, schema.agentEndpoints.id))
    .leftJoin(schema.applications, eq(schema.feedbackItems.appId, schema.applications.id))
    .where(eq(schema.agentSessions.id, id))
    .get();

  if (!row) {
    return c.json({ error: 'Session not found' }, 404);
  }
  if (!visibleToMember(row, getAdminUser(c))) {
    return c.json({ error: 'Session not found' }, 404);
  }

  const jsonlPath = resolveJsonlPath(row.appProjectDir, row.cwd, row.claudeSessionId, row.runtime, row.startedAt, row.status, id);
  if (!jsonlPath || !existsSync(jsonlPath)) {
    return c.json({ error: 'JSONL file not found' }, 404);
  }

  // Codex rollout lines never get image-redaction URLs (different shape).
  const allLines: string[] = [];
  if (row.runtime === 'codex') {
    return c.json({ error: 'Not available for codex sessions' }, 404);
  }
  const jsonlFiles = [jsonlPath, ...findContinuationJsonlsCached(jsonlPath)];
  for (const filePath of jsonlFiles) {
    readJsonlWithSubagents(filePath, allLines);
  }

  for (const line of allLines) {
    if (!line.includes(uuid)) continue;
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj?.uuid !== uuid || !Array.isArray(obj.message?.content)) continue;
    let imgIdx = 0;
    for (const block of obj.message.content) {
      if (!block || typeof block !== 'object' || !Array.isArray(block.content)) continue;
      for (const inner of block.content) {
        if (inner?.type !== 'image' || inner.source?.type !== 'base64') continue;
        if (imgIdx === imgIndex) {
          const data = typeof inner.source.data === 'string' ? inner.source.data : '';
          if (!data) return c.json({ error: 'Image data missing' }, 404);
          c.header('Content-Type', inner.source.media_type || 'image/png');
          // JSONL lines are append-only — once written the payload never
          // changes, so the browser can cache aggressively across polls.
          c.header('Cache-Control', 'private, max-age=86400, immutable');
          return c.body(new Uint8Array(Buffer.from(data, 'base64')));
        }
        imgIdx++;
      }
    }
    return c.json({ error: `Image index ${imgIndex} not found in message` }, 404);
  }
  return c.json({ error: 'Message not found' }, 404);
});

agentSessionRoutes.post('/:id/tail-jsonl', async (c) => {
  const id = c.req.param('id');
  const row = db
    .select({
      claudeSessionId: schema.agentSessions.claudeSessionId,
      cwd: schema.agentSessions.cwd,
      status: schema.agentSessions.status,
      ownerUserId: schema.agentSessions.ownerUserId,
      orgId: schema.agentSessions.orgId,
      runtime: sql<string>`coalesce(${schema.agentSessions.runtime}, ${schema.agentEndpoints.runtime}, 'claude')`,
      startedAt: schema.agentSessions.startedAt,
      appProjectDir: schema.applications.projectDir,
    })
    .from(schema.agentSessions)
    .leftJoin(schema.feedbackItems, eq(schema.agentSessions.feedbackId, schema.feedbackItems.id))
    .leftJoin(schema.agentEndpoints, eq(schema.agentSessions.agentEndpointId, schema.agentEndpoints.id))
    .leftJoin(schema.applications, eq(schema.feedbackItems.appId, schema.applications.id))
    .where(eq(schema.agentSessions.id, id))
    .get();

  if (!row) {
    return c.json({ error: 'Session not found' }, 404);
  }
  if (!visibleToMember(row, getAdminUser(c))) {
    return c.json({ error: 'Session not found' }, 404);
  }

  const jsonlPath = resolveJsonlPath(row.appProjectDir, row.cwd, row.claudeSessionId, row.runtime, row.startedAt, row.status);
  if (!jsonlPath) {
    return c.json({ error: 'No JSONL path available (missing projectDir or claudeSessionId)' }, 400);
  }
  if (!existsSync(jsonlPath)) {
    return c.json({ error: `JSONL file not found: ${jsonlPath}` }, 404);
  }

  const { sessionId } = await dispatchTerminalSession({ cwd: '/tmp' });

  // Send tail command to the new terminal after shell starts
  setTimeout(async () => {
    try {
      await inputSessionRemote(sessionId, `tail -f ${jsonlPath}\r`);
    } catch (err: any) {
      console.error('Failed to send tail command:', err.message);
    }
  }, 800);

  return c.json({ sessionId, jsonlPath });
});

agentSessionRoutes.post('/:id/transfer', async (c) => {
  const id = c.req.param('id');
  const session = db
    .select()
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, id))
    .get();

  if (!session) {
    return c.json({ error: 'Session not found' }, 404);
  }
  if (!visibleToMember(session, getAdminUser(c))) {
    return c.json({ error: 'Session not found' }, 404);
  }

  if (session.status === 'running' || session.status === 'pending') {
    return c.json({ error: 'Cannot transfer an active session' }, 400);
  }

  const body = await c.req.json().catch(() => ({}));
  const user = getAdminUser(c);
  const targetLauncherId = user.role === 'member' && user.launcherId ? user.launcherId : body.targetLauncherId || null;
  const targetCwd = body.targetCwd || undefined;

  try {
    const transferId = await transferSession(id, targetLauncherId, targetCwd);
    return c.json({ transferId, status: 'pending' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Transfer failed';
    return c.json({ error: msg }, 400);
  }
});

agentSessionRoutes.get('/:id/export-context', async (c) => {
  const id = c.req.param('id');
  const row = db
    .select({
      session: schema.agentSessions,
      endpointRuntime: schema.agentEndpoints.runtime,
      appProjectDir: schema.applications.projectDir,
    })
    .from(schema.agentSessions)
    .leftJoin(schema.feedbackItems, eq(schema.agentSessions.feedbackId, schema.feedbackItems.id))
    .leftJoin(schema.agentEndpoints, eq(schema.agentSessions.agentEndpointId, schema.agentEndpoints.id))
    .leftJoin(schema.applications, eq(schema.feedbackItems.appId, schema.applications.id))
    .where(eq(schema.agentSessions.id, id))
    .get();

  if (!row) {
    return c.json({ error: 'Session not found' }, 404);
  }
  if (!visibleToMember(row.session, getAdminUser(c))) {
    return c.json({ error: 'Session not found' }, 404);
  }

  const claudeSessionId = row.session.claudeSessionId;
  if (!claudeSessionId) {
    return c.json({ error: 'Missing claudeSessionId' }, 400);
  }

  const effectiveRuntime = row.session.runtime || row.endpointRuntime;
  const jsonlPath = resolveJsonlPath(row.appProjectDir, row.session.cwd, claudeSessionId, effectiveRuntime, row.session.startedAt);
  if (!jsonlPath || !existsSync(jsonlPath)) {
    return c.json({ error: 'JSONL file not found' }, 404);
  }

  // Derive the effective projectDir from the resolved jsonlPath
  const effectiveProjectDir = computeJsonlPath(row.appProjectDir || process.cwd(), claudeSessionId) === jsonlPath
    ? (row.appProjectDir || process.cwd())
    : (row.session.cwd || row.appProjectDir || process.cwd());
  const pkg = exportSessionFiles(effectiveProjectDir, claudeSessionId, findContinuationJsonlsCached);
  const sanitized = effectiveProjectDir.replaceAll('/', '-').replaceAll('.', '-');

  return c.json({
    claudeSessionId,
    projectDir: effectiveProjectDir,
    sanitizedProjectDir: sanitized,
    jsonlFiles: pkg.jsonlFiles,
    artifactFiles: pkg.artifactFiles,
    sessionMetadata: {
      id: row.session.id,
      status: row.session.status,
      feedbackId: row.session.feedbackId,
      agentEndpointId: row.session.agentEndpointId,
      parentSessionId: row.session.parentSessionId,
      launcherId: row.session.launcherId,
      permissionProfile: row.session.permissionProfile,
    },
  });
});

agentSessionRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const session = db
    .select()
    .from(schema.agentSessions)
    .where(eq(schema.agentSessions.id, id))
    .get();

  if (!session) {
    return c.json({ error: 'Not found' }, 404);
  }
  if (!visibleToMember(session, getAdminUser(c))) {
    return c.json({ error: 'Not found' }, 404);
  }

  if (session.status === 'running' || session.status === 'pending') {
    await killSession(id);
  } else if (!session.launcherId && !session.spriteConfigId) {
    // A row that is already killed/completed/failed can still have its tmux
    // session (and the agent inside) running: the kill path used to drop
    // only the attach client. Ask the service to tear it down before the
    // row goes away, or nothing will ever know the session existed.
    try { await killSessionRemote(id); } catch { /* service unreachable; reaper sweeps later */ }
  }

  await db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, id));
  return c.json({ id, deleted: true });
});
