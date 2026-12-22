import { isMissingRouteResponse, jsonlDeltaQuery } from './jsonl-route.js';

/** A "Move to Slack" request (server: slack-handoffs.ts). */
export interface SlackHandoff {
  id: string;
  sessionId: string;
  status: 'queued' | 'claimed' | 'done' | 'failed';
  message: string | null;
  permalink: string | null;
}

// Diagnostic page-instance ID, not an authentication credential.
const resumeClientId = globalThis.crypto?.randomUUID?.() ?? `page-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const BASE = '/api/v1';

// Set once the server has shown it has no POST /jsonl route (older image).
let jsonlPostUnsupported = false;

function getToken(): string | null {
  return localStorage.getItem('pw-admin-token');
}

/** Low-level fetch that attaches the admin bearer token and centralises 401
 *  handling. Any call that returns 401 trips the `pw-admin-401` event so the
 *  App shell flips to LoginPage without a manual refresh — this is the only
 *  way "sessions failing to sync" auto-logs-out the user. Every direct fetch
 *  in this file MUST go through here; raw `fetch()` calls bypass the redirect.
 *  Returns the Response so callers can read .text() / .blob() / .json(). */
async function authFetch(path: string, opts: RequestInit = {}): Promise<Response> {
  const token = getToken();
  const headers: Record<string, string> = {
    ...(opts.headers as Record<string, string> || {}),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { ...opts, headers });
  if (res.status === 401) {
    localStorage.removeItem('pw-admin-token');
    // state.ts listens for this and flips the isAuthenticated signal so the
    // shell re-renders LoginPage immediately, instead of leaving a stale
    // authenticated view (e.g. a half-loaded terminal) on screen until the
    // user manually refreshes. Custom event avoids a circular import.
    window.dispatchEvent(new CustomEvent('pw-admin-401'));
    window.location.hash = '#/login';
    const err = new Error('Unauthorized') as Error & { status?: number };
    err.status = 401;
    throw err;
  }
  return res;
}

async function request<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...(opts.headers as Record<string, string> || {}),
  };
  if (!headers['Content-Type'] && !(opts.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await authFetch(path, { ...opts, headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Request failed' }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return res.json();
}

export const api = {
  login: (username: string, password: string) =>
    request<{ token: string; expiresAt: string; user: any }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  me: () => request<{ user: any }>('/auth/me'),

  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean }>('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),

  getFeedback: (params: Record<string, string | number> = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    }
    return request<{
      items: any[];
      total: number;
      page: number;
      limit: number;
      totalPages: number;
    }>(`/admin/feedback?${qs}`);
  },

  getFeedbackById: (id: string) => request<any>(`/admin/feedback/${id}`),

  getFeedbackVoiceTrace: (id: string) =>
    request<{
      feedbackId: string;
      voiceSession: {
        id: string;
        appId: string | null;
        startedAt: string;
        lastActivityAt: string;
        stoppedAt: string | null;
        stopReason: string | null;
        status: string;
        sourceUrl: string | null;
      } | null;
      voiceTranscriptId: string | null;
      conversationSummary: string | null;
      classification: {
        actionable: boolean;
        title: string;
        description: string;
        reason: string;
        tags?: string[];
        routedAppId?: string;
        appName?: string;
      } | null;
      transcripts: Array<{
        id: string;
        windowIndex: number;
        text: string;
        startedAt: string;
        endedAt: string;
        classification: {
          actionable: boolean;
          title: string;
          description: string;
          reason: string;
          tags?: string[];
          routedAppId?: string;
          appName?: string;
        } | null;
        feedbackId: string | null;
        createdAt: string;
        isMatch: boolean;
      }>;
    }>(`/admin/feedback/${id}/voice-trace`),

  createFeedback: (data: { title: string; description?: string; type?: string; appId: string; tags?: string[] }) =>
    request<{ id: string; status: string; createdAt: string }>('/admin/feedback', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateFeedback: (id: string, data: Record<string, unknown>) =>
    request(`/admin/feedback/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteFeedback: (id: string) =>
    request(`/admin/feedback/${id}`, { method: 'DELETE' }),

  batchOperation: (data: { ids: string[]; operation: string; value?: string }) =>
    request('/admin/feedback/batch', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getAgents: (appId?: string) => {
    const qs = appId ? `?appId=${encodeURIComponent(appId)}` : '';
    return request<any[]>(`/admin/agents${qs}`);
  },

  createAgent: (data: Record<string, unknown>) =>
    request('/admin/agents', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateAgent: (id: string, data: Record<string, unknown>) =>
    request(`/admin/agents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteAgent: (id: string) =>
    request(`/admin/agents/${id}`, { method: 'DELETE' }),

  getUsers: () => request<{ users: any[] }>('/admin/users'),

  createUser: (data: Record<string, unknown>) =>
    request<{ user: any }>('/admin/users', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateUser: (id: string, data: Record<string, unknown>) =>
    request<{ user: any }>(`/admin/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteUser: (id: string) =>
    request<{ ok: boolean }>(`/admin/users/${id}`, { method: 'DELETE' }),

  resetUserPassword: (id: string, newPassword: string) =>
    request<{ ok: boolean }>(`/admin/users/${id}/reset-password`, {
      method: 'POST',
      body: JSON.stringify({ newPassword }),
    }),

  getUserOnboarding: (id: string) =>
    request<{ owned: Array<{ id: string; name: string; projectDir: string }>; suggestions: any[]; agentPresets: any[]; vmOnboardAvailable?: boolean; vmOnboardJob?: { status: 'running' | 'succeeded' | 'failed'; log: string } | null }>(
      `/admin/users/${id}/onboarding`,
    ),

  startVmOnboarding: (id: string, apps: string[]) =>
    request<{ job: { status: string } }>(`/admin/users/${id}/onboard-vm`, {
      method: 'POST',
      body: JSON.stringify({ apps }),
    }),

  resetUserOnboarding: (id: string) =>
    request<{ apps: Array<{ id: string; name: string }>; agentsRemoved: number; machineRemoved: boolean; launcherCleared: string | null }>(
      `/admin/users/${id}/reset-onboarding`,
      { method: 'POST' },
    ),

  // Phase 4 — per-user pod provisioning (Kubernetes).
  provisionUserPod: (id: string) =>
    request<{ ok: boolean; launcherId: string; resources: any[] }>(`/admin/users/${id}/provision`, {
      method: 'POST',
    }),

  deprovisionUserPod: (id: string, deletePvc = false) =>
    request<{ ok: boolean; resources: any[] }>(`/admin/users/${id}/deprovision`, {
      method: 'POST',
      body: JSON.stringify({ deletePvc }),
    }),

  getUserPodStatus: (id: string) =>
    request<{ available: boolean; exists: boolean; replicas: number; readyReplicas: number; launcherId: string; message?: string }>(
      `/admin/users/${id}/pod-status`,
    ),

  // Phase 5 — session usage meter.
  getUsage: (sinceDays = 30) =>
    request<{
      totals: { sessions: number; totalWallMs: number; activeSessions: number };
      byUser: Array<{ key: string; sessions: number; totalWallMs: number; activeSessions: number }>;
      byOrg: Array<{ key: string; sessions: number; totalWallMs: number; activeSessions: number }>;
      byIsolation: Array<{ key: string; sessions: number; totalWallMs: number; activeSessions: number }>;
      recent: Array<{ sessionId: string; userId: string | null; orgId: string | null; isolation: string; isolateClass: string | null; startedAt: string; endedAt: string | null; wallMs: number | null; status: string | null }>;
    }>(`/admin/usage?sinceDays=${sinceDays}`),

  getOrgs: () => request<{ orgs: any[] }>('/admin/orgs'),

  createOrg: (data: { name: string; nfsShare?: string }) =>
    request<{ org: any }>('/admin/orgs', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  dispatch: (data: {
    feedbackId: string;
    agentEndpointId: string;
    instructions?: string;
    launcherId?: string;
    harnessConfigId?: string;
    permissionProfile?: string;
    channelId?: string | null;
  }) =>
    request<{ dispatched: boolean; sessionId?: string; status: number; response: string; error?: string }>('/admin/dispatch', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  searchCosMessages: (params: { q: string; agentId?: string; appId?: string; role?: 'user' | 'assistant' | 'system'; limit?: number }) => {
    const qs = new URLSearchParams();
    qs.set('q', params.q);
    if (params.agentId) qs.set('agentId', params.agentId);
    if (params.appId) qs.set('appId', params.appId);
    if (params.role) qs.set('role', params.role);
    if (params.limit) qs.set('limit', String(params.limit));
    return request<{
      results: Array<{
        messageId: string;
        threadId: string;
        role: 'user' | 'assistant' | 'system';
        text: string;
        snippet: string;
        createdAt: number;
        agentId: string;
        appId: string | null;
        threadName: string;
      }>;
    }>(`/admin/chief-of-staff/search?${qs}`);
  },

  getCosDispatches: () =>
    request<{
      dispatches: Array<{
        sessionId: string | null;
        feedbackId: string;
        cosThreadId: string;
        cosThreadName: string;
        cosAgentId: string;
        cosAppId: string | null;
        cosMessageId: string;
        createdAt: number;
      }>;
    }>('/admin/chief-of-staff/dispatches'),

  powwow: (data: {
    feedbackId: string;
    moderatorAgentId: string;
    participantAgentIds: string[];
    instructions?: string;
    launcherId?: string;
    harnessConfigId?: string;
    rounds?: number;
  }) =>
    request<{
      dispatched: boolean;
      sessionId?: string;
      moderatorSessionId?: string;
      participantSessions?: Array<{ agentId: string; agentName: string; runtime: string; sessionId: string }>;
      status: number;
      response: string;
    }>('/admin/powwow', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  listNotifications: () =>
    request<{ notifications: any[] }>('/admin/notifications'),

  resolveNotification: (id: string, action: string, response?: unknown) =>
    request<{ notification: any }>(`/admin/notifications/${id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ action, response }),
    }),

  deleteNotification: (id: string) =>
    request<{ ok: boolean }>(`/admin/notifications/${id}`, { method: 'DELETE' }),

  clearResolvedNotifications: () =>
    request<{ removed: number }>('/admin/notifications/clear-resolved', { method: 'POST' }),

  cancelPendingDispatch: (pendingId: string) =>
    request<{ cancelled: boolean; deletedFeedback?: boolean }>(`/voice/pending-dispatches/${pendingId}/cancel`, {
      method: 'POST',
    }),

  launchPendingDispatchNow: (pendingId: string) =>
    request<{ ok: boolean }>(`/voice/pending-dispatches/${pendingId}/launch-now`, {
      method: 'POST',
    }),

  editPendingDispatch: (pendingId: string) =>
    request<{ cancelled: boolean; feedbackId?: string }>(`/voice/pending-dispatches/${pendingId}/edit`, {
      method: 'POST',
    }),

  spawnTerminal: (data?: { cwd?: string; appId?: string; launcherId?: string; harnessConfigId?: string; permissionProfile?: string }) =>
    request<{ sessionId: string }>('/admin/terminal', {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),

  getDispatchTargets: () =>
    request<{
      localTarget: {
        name: string;
        hostname: string | null;
        machineId: string;
      } | null;
      targets: Array<{
        launcherId: string;
        name: string;
        hostname: string;
        machineName: string | null;
        machineId: string | null;
        isHarness: boolean;
        harnessConfigId: string | null;
        isSprite?: boolean;
        spriteConfigId?: string | null;
        activeSessions: number;
        maxSessions: number;
        online: boolean;
      }>
    }>('/admin/dispatch-targets'),

  getApplications: () => request<any[]>('/admin/applications'),

  getApplication: (id: string) => request<any>(`/admin/applications/${id}`),

  createApplication: (data: Record<string, unknown>) =>
    request<{ id: string; apiKey: string }>('/admin/applications', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateApplication: (id: string, data: Record<string, unknown>) =>
    request(`/admin/applications/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteApplication: (id: string) =>
    request(`/admin/applications/${id}`, { method: 'DELETE' }),

  runControlAction: (appId: string, actionId: string) =>
    request<{ sessionId: string; actionId: string }>(`/admin/applications/${appId}/run-action`, {
      method: 'POST',
      body: JSON.stringify({ actionId }),
    }),

  getFlatter: (appId: string) =>
    request<{
      monitors: any[];
      reports: any[];
      items: any[];
      plans: any[];
      runs: any[];
    }>(`/admin/flatter/apps/${appId}`),

  createFlatterMonitor: (appId: string, data: Record<string, unknown>) =>
    request(`/admin/flatter/apps/${appId}/monitors`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  scanFlatterMonitor: (monitorId: string) =>
    request(`/admin/flatter/monitors/${monitorId}/scan`, {
      method: 'POST',
    }),

  updateFlatterItem: (itemId: string, data: Record<string, unknown>) =>
    request(`/admin/flatter/items/${itemId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  createFlatterPlan: (appId: string) =>
    request(`/admin/flatter/apps/${appId}/plans`, {
      method: 'POST',
    }),

  runFlatterPlan: (planId: string) =>
    request(`/admin/flatter/plans/${planId}/run`, {
      method: 'POST',
    }),

  acceptFlatterPlan: (planId: string) =>
    request(`/admin/flatter/plans/${planId}/accept`, {
      method: 'POST',
    }),

  reopenFlatterPlan: (planId: string, sessionId?: string) =>
    request(`/admin/flatter/plans/${planId}/reopen`, {
      method: 'POST',
      body: JSON.stringify(sessionId ? { sessionId } : {}),
    }),

  launchFlatterItem: (itemId: string) =>
    request(`/admin/flatter/items/${itemId}/launch`, {
      method: 'POST',
    }),

  flatterAssist: (appId: string, data: { request: string }) =>
    request<{ sessionId: string; feedbackId: string }>(`/admin/flatter/apps/${appId}/assist`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  submitAppRequest: (appId: string, data: { request: string; preferences?: string[] }) =>
    request<{ sessionId: string; feedbackId: string }>(`/admin/applications/${appId}/request`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  designAssist: (appId: string, data: { request: string; context: string; settingPath?: string }) =>
    request<{ sessionId: string; feedbackId: string }>(`/admin/applications/${appId}/design-assist`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  setupAssist: (data: { request: string; entityType: 'machine' | 'harness' | 'agent' | 'sprite'; entityId?: string }) =>
    request<{ sessionId: string; feedbackId: string; companionSessionId?: string }>('/admin/setup-assist', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  scaffoldApp: (data: { name: string; parentDir: string; projectName: string; port?: number }) =>
    request<{ id: string; apiKey: string; projectDir: string; appUrl: string; port: number }>('/admin/applications/scaffold', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  cloneApp: (data: { name: string; gitUrl: string; parentDir: string; dirName?: string }) =>
    request<{ id: string; apiKey: string; projectDir: string }>('/admin/applications/clone', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  onboardAssist: (data: { request: string }) =>
    request<{ sessionId: string; feedbackId: string }>('/admin/applications/onboard-assist', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  regenerateApplicationKey: (id: string) =>
    request<{ id: string; apiKey: string }>(`/admin/applications/${id}/regenerate-key`, {
      method: 'POST',
    }),

  // Agent sessions
  searchSessionContent: (data: { query?: string; errorsOnly?: boolean; limit?: number }) =>
    request<{
      results: Array<{
        sessionId: string;
        feedbackTitle: string | null;
        agentName: string | null;
        status: string;
        createdAt: string | null;
        errorCount: number;
        matches: Array<{ line: number; content: string; isError: boolean; toolName?: string }>;
      }>;
      total: number;
    }>('/admin/agent-sessions/search-content', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getSessionErrorSummary: () =>
    request<{
      sessions: Array<{
        sessionId: string;
        feedbackTitle: string | null;
        agentName: string | null;
        status: string;
        errorCount: number;
        errors: Array<{ content: string; toolName?: string }>;
      }>;
      totalErrorSessions: number;
      consoleErrors?: Array<{
        widgetSessionId: string;
        url: string | null;
        errors: Array<{ level: string; message: string; source?: string }>;
      }>;
    }>('/admin/agent-sessions/error-summary'),

  getAgentSessions: (feedbackId?: string, includeIds?: string[], includeDeleted?: boolean) => {
    const params = new URLSearchParams();
    if (feedbackId) params.set('feedbackId', feedbackId);
    if (includeIds?.length) params.set('include', includeIds.join(','));
    if (includeDeleted) params.set('includeDeleted', 'true');
    const qs = params.toString();
    return request<any[]>(`/admin/agent-sessions${qs ? `?${qs}` : ''}`);
  },

  getAgentSession: (id: string) =>
    request<any>(`/admin/agent-sessions/${id}`),

  // Where the session's tmux lives when the server runs on Kubernetes; null
  // kubernetes means "not a pod — use SSH". Feeds the Terminal.app bridge.
  getTerminalTarget: (id: string) =>
    request<{ kubernetes: { namespace: string; pod: string; container: string | null; command: string } | null }>(
      `/admin/agent-sessions/${id}/terminal-target`,
    ),

  requestSlackHandoff: (sessionId: string) =>
    request<SlackHandoff>('/admin/slack-handoffs', { method: 'POST', body: JSON.stringify({ sessionId }) }),

  getSlackHandoff: (id: string) => request<SlackHandoff>(`/admin/slack-handoffs/${id}`),

  killAgentSession: (id: string) =>
    request<{ id: string; killed: boolean }>(`/admin/agent-sessions/${id}/kill`, {
      method: 'POST',
    }),

  resumeAgentSession: (id: string, opts?: { permissionProfile?: string; runtime?: 'claude' | 'codex'; additionalPrompt?: string; source?: string }) =>
    request<{ sessionId: string }>(`/admin/agent-sessions/${id}/resume`, {
      method: 'POST',
      body: opts ? JSON.stringify(opts) : undefined,
      headers: {
        'x-propanes-resume-source': opts?.source || 'admin.resume-action',
        'x-propanes-client-id': resumeClientId,
        'x-propanes-resume-page': location.hash.slice(1).split('?')[0].split('/').slice(0, 2).join('/') || '/',
      },
    }),

  // Promote a CoS thread to a live interactive (TTY + interactive-yolo) session.
  // Returns the new agentSession id; admin should `openSession(sessionId)` to
  // surface it in the active pane.
  spawnInteractiveForThread: (threadId: string) =>
    request<{ sessionId: string; mode: 'resumed' | 'fresh' }>(
      `/admin/chief-of-staff/threads/${encodeURIComponent(threadId)}/spawn-interactive`,
      { method: 'POST' },
    ),

  // Hand-correct a session's PR badges. `add` accepts a PR URL,
  // owner/repo#123 or a bare number; `remove` a URL currently shown.
  updateSessionPrUrls: (id: string, change: { add?: string; remove?: string }) =>
    request<{ id: string; prUrls: string[]; added: string | null }>(`/admin/agent-sessions/${id}/pr-urls`, {
      method: 'POST',
      body: JSON.stringify(change),
    }),

  archiveAgentSession: (id: string) =>
    request<{ id: string; archived: boolean }>(`/admin/agent-sessions/${id}/archive`, {
      method: 'POST',
    }),

  deleteAgentSession: (id: string) =>
    request<{ id: string; deleted: boolean }>(`/admin/agent-sessions/${id}`, {
      method: 'DELETE',
    }),

  // Differential JSONL fetch: pass the cursor from the previous response (or
  // omit for the initial snapshot) and the server returns only the lines
  // appended since, keyed by physical file. `order` is the merge order; the
  // caller keeps per-key buffers and rebuilds the merged transcript locally.
  // `reset: true` means previous buffers are stale and must be discarded.
  getJsonlDelta: async (
    id: string,
    opts: { fileFilter?: string; tail?: number; cursor?: string | null } = {},
  ): Promise<{ cursor: string; reset: boolean; order: string[]; files: Array<{ key: string; lines: string }>; pending?: boolean; more?: boolean; skippedBytes?: number; historyCursor?: string; earlierBytes?: number }> => {
    // POST, not GET: the cursor carries a byte offset per physical transcript
    // file, so a session with hundreds of subagent JSONLs produces a cursor
    // tens of kilobytes long. In a query string that overruns Node's header
    // cap and the poll comes back as HTTP 431.
    //
    // The admin bundle is published independently of the server image, so it
    // can run against a server that predates the POST route. That server
    // answers the POST with a bare router 404 — fall back to the GET form
    // (same differential protocol, cursor in the query) and stick with it.
    const cursor = opts.cursor || 'init';
    let res: Response | null = null;
    if (!jsonlPostUnsupported) {
      res = await authFetch(`/admin/agent-sessions/${id}/jsonl`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cursor,
          ...(opts.fileFilter ? { file: opts.fileFilter } : {}),
          ...(opts.tail && opts.tail > 0 ? { tail: opts.tail } : {}),
        }),
      });
      if (await isMissingRouteResponse(res)) {
        jsonlPostUnsupported = true;
        res = null;
      }
    }
    if (!res) {
      res = await authFetch(`/admin/agent-sessions/${id}/jsonl?${jsonlDeltaQuery(cursor, opts)}`);
    }
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = await res.clone().json();
        if (body?.error) detail = body.error;
      } catch {
        const text = await res.text().catch(() => '');
        if (text) detail = text.slice(0, 200);
      }
      const err = new Error(detail) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return res.json();
  },

  // One page of the history below a snapshot that skipped the oldest part of
  // an oversized transcript: pass the snapshot's `historyCursor` (then each
  // page's). `files` hold the lines just below what's loaded, per file; prepend
  // them. `earlierBytes` is what's still unread; no `historyCursor` = all done.
  getJsonlHistory: async (
    id: string,
    opts: { history: string; fileFilter?: string; tail?: number; historyBytes?: number },
  ): Promise<{ order: string[]; files: Array<{ key: string; lines: string }>; pending?: boolean; earlierBytes?: number; historyCursor?: string }> =>
    request(`/admin/agent-sessions/${id}/jsonl`, {
      method: 'POST',
      body: JSON.stringify({
        history: opts.history,
        ...(opts.fileFilter ? { file: opts.fileFilter } : {}),
        ...(opts.tail && opts.tail > 0 ? { tail: opts.tail } : {}),
        ...(opts.historyBytes ? { historyBytes: opts.historyBytes } : {}),
      }),
    }),

  getJsonl: async (id: string, fileFilter?: string, tail?: number): Promise<string> => {
    const params: string[] = [];
    if (fileFilter) params.push(`file=${encodeURIComponent(fileFilter)}`);
    if (tail && tail > 0) params.push(`tail=${tail}`);
    const qs = params.length ? `?${params.join('&')}` : '';
    const res = await authFetch(`/admin/agent-sessions/${id}/jsonl${qs}`);
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = await res.clone().json();
        if (body?.error) detail = body.error;
      } catch {
        const text = await res.text().catch(() => '');
        if (text) detail = text.slice(0, 200);
      }
      const err = new Error(detail) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return res.text();
  },

  getJsonlFiles: (id: string) =>
    request<{
      claudeSessionId: string;
      runtime: string;
      files: Array<{
        id: string;
        claudeSessionId: string;
        type: 'main' | 'continuation' | 'subagent';
        label: string;
        parentSessionId: string | null;
        agentId: string | null;
        order: number;
      }>;
    }>(`/admin/agent-sessions/${id}/jsonl-files`),

  tailJsonl: (id: string) =>
    request<{ sessionId: string; jsonlPath: string }>(`/admin/agent-sessions/${id}/tail-jsonl`, {
      method: 'POST',
    }),

  // Upload files dropped/pasted onto a session pane. The server stores them
  // and — for sessions on remote launchers — also writes them to the remote
  // machine's temp dir, returning paths valid where the session runs.
  sessionDropFiles: (id: string, files: File[]) => {
    const fd = new FormData();
    for (const f of files) fd.append('files', f, f.name);
    return request<{
      files: { id: string; filename: string; originalName: string; path: string; size: number; mimeType: string }[];
      error?: string;
    }>(`/admin/agent-sessions/${id}/drop-files`, { method: 'POST', body: fd });
  },

  sendKeys: (id: string, data: { keys: string; enter?: boolean }) =>
    request<{ ok: boolean; error?: string }>(`/admin/agent-sessions/${id}/send-keys`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  capturePane: (id: string, data?: { lastN?: number }) =>
    request<{ ok: boolean; content?: string; error?: string }>(`/admin/agent-sessions/${id}/capture-pane`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),

  // Aggregate / clustering
  getAggregate: (params: Record<string, string | number> = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    }
    return request<{
      clusters: any[];
      totalGroups: number;
      totalItems: number;
    }>(`/admin/aggregate?${qs}`);
  },

  clusterAndTag: (data: { appId: string; excludeAlreadyAggregated?: boolean }) =>
    request<{ clustersFound: number; itemsTagged: number; themes: string[] }>('/admin/aggregate/cluster-and-tag', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateSpec: (data: { appId: string; additionalInstructions?: string; preferYolo?: boolean }) =>
    request<{
      ok: boolean;
      mode?: 'session' | 'generated';
      sessionId?: string;
      feedbackId?: string;
      agentEndpointId?: string;
      agentName?: string;
      wikiDir: string;
      indexPath: string;
      files?: string[];
      ticketCount?: number;
      cosMessageCount?: number;
      sessionCount?: number;
      jsonlFileCount?: number;
      jsonlInputCount?: number;
      themeCount?: number;
      updatedAt: string;
    }>('/admin/aggregate/spec/update', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getSpec: (appId: string, file = 'index.md') =>
    request<{
      exists: boolean;
      wikiDir: string;
      file: string;
      files: string[];
      content: string;
    }>(`/admin/aggregate/spec?appId=${encodeURIComponent(appId)}&file=${encodeURIComponent(file)}`),

  getFeedbackTags: (appId?: string) => {
    const qs = appId ? `?appId=${encodeURIComponent(appId)}` : '';
    return request<{ tag: string; count: number }[]>(`/admin/feedback/tags${qs}`);
  },

  analyzeAggregate: (data: { appId: string; agentEndpointId: string }) =>
    request<{ sessionId: string; feedbackId: string; itemCount: number }>('/admin/aggregate/analyze', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  analyzeCluster: (data: { appId: string; agentEndpointId: string; feedbackIds: string[]; clusterTitle: string }) =>
    request<{ sessionId: string; feedbackId: string; itemCount: number }>('/admin/aggregate/analyze-cluster', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getPlans: (appId?: string) => {
    const qs = appId ? `?appId=${encodeURIComponent(appId)}` : '';
    return request<any[]>(`/admin/aggregate/plans${qs}`);
  },

  createPlan: (data: Record<string, unknown>) =>
    request<{ id: string }>('/admin/aggregate/plans', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updatePlan: (id: string, data: Record<string, unknown>) =>
    request(`/admin/aggregate/plans/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deletePlan: (id: string) =>
    request(`/admin/aggregate/plans/${id}`, { method: 'DELETE' }),

  // Live widget connections
  getLiveConnections: () =>
    request<{
      sessionId: string;
      connectedAt: string;
      lastActivity: string;
      userAgent: string | null;
      url: string | null;
      viewport: string | null;
      userId: string | null;
      appId: string | null;
      name: string | null;
      tags: string[];
      activityLog: { ts: string; command: string; category: string; ok: boolean; durationMs: number }[];
    }[]>('/agent/sessions'),

  // Launchers
  getLaunchers: () =>
    request<{ launchers: any[] }>('/admin/launchers'),

  getHarnesses: () =>
    request<{ harnesses: any[] }>('/admin/launchers/harnesses'),

  getLauncher: (id: string) =>
    request<any>(`/admin/launchers/${id}`),

  deleteLauncher: (id: string) =>
    request<{ ok: boolean; id: string }>(`/admin/launchers/${id}`, { method: 'DELETE' }),

  restartLauncher: (id: string) =>
    request<{ ok: boolean }>(`/admin/launchers/${id}/restart`, { method: 'POST' }),

  getSystemdTemplate: async (id: string): Promise<string> => {
    const res = await authFetch(`/admin/launchers/${id}/systemd-template`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  },

  getLauncherHealth: (id: string) =>
    request<{
      uptime: number;
      nodeVersion: string;
      launcherVersion: string;
      platform: string;
      arch: string;
      cpu?: { cores: number; loadAverage: number[] };
      memory: { total: number; free: number };
      disks?: Array<{ filesystem: string; mount: string; total: number; used: number; available: number; usePercent: number }>;
      network?: Array<{ interface: string; rxBytes: number; txBytes: number }>;
      activeSessions: number;
      capabilities: { maxSessions: number; hasClaudeCli: boolean; hasDocker?: boolean };
      claudeCliVersion?: string;
      dockerVersion?: string;
      claudeHomeExists: boolean;
    }>(`/admin/launchers/${id}/health`),

  // Machines
  getMachines: () => request<any[]>('/admin/machines'),

  getMachineSystemHealth: (id: string) =>
    request<{
      uptime: number;
      nodeVersion: string;
      platform: string;
      arch: string;
      cpu?: { cores: number; loadAverage: number[] };
      memory: { total: number; free: number };
      disks?: Array<{ filesystem: string; mount: string; total: number; used: number; available: number; usePercent: number }>;
      network?: Array<{ interface: string; rxBytes: number; txBytes: number }>;
    }>(`/admin/machines/${id}/system-health`),

  createMachine: (data: Record<string, unknown>) =>
    request<any>('/admin/machines', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateMachine: (id: string, data: Record<string, unknown>) =>
    request<any>(`/admin/machines/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteMachine: (id: string) =>
    request<{ ok: boolean; id: string }>(`/admin/machines/${id}`, { method: 'DELETE' }),

  checkMachineAdminHealth: (id: string) =>
    request<{ alive: boolean; gated?: boolean; status?: number; reason?: string }>(`/admin/machines/${id}/admin-health`),

  startMachineAdmin: (id: string) =>
    request<{ ok: boolean; sessionId: string }>(`/admin/machines/${id}/admin-start`, { method: 'POST' }),

  stopMachineAdmin: (id: string) =>
    request<{ ok: boolean; sessionId: string }>(`/admin/machines/${id}/admin-stop`, { method: 'POST' }),

  // Harness configs
  getHarnessConfigs: (appId?: string) => {
    const qs = appId ? `?appId=${encodeURIComponent(appId)}` : '';
    return request<any[]>(`/admin/harness-configs${qs}`);
  },

  createHarnessConfig: (data: Record<string, unknown>) =>
    request<any>('/admin/harness-configs', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateHarnessConfig: (id: string, data: Record<string, unknown>) =>
    request<any>(`/admin/harness-configs/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteHarnessConfig: (id: string) =>
    request<{ ok: boolean; id: string }>(`/admin/harness-configs/${id}`, { method: 'DELETE' }),

  startHarness: (id: string) =>
    request<{ ok: boolean; status: string }>(`/admin/harness-configs/${id}/start`, { method: 'POST' }),

  stopHarness: (id: string) =>
    request<{ ok: boolean; status: string }>(`/admin/harness-configs/${id}/stop`, { method: 'POST' }),

  launchHarnessSession: (id: string, data?: { prompt?: string; permissionProfile?: string; serviceName?: string }) =>
    request<{ ok: boolean; sessionId: string }>(`/admin/harness-configs/${id}/session`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),

  checkClaudeAuth: (harnessConfigId: string) =>
    request<{
      hasClaudeDir: boolean;
      hasCredentials: boolean;
      claudeVersion?: string;
      error?: string;
    }>(`/admin/harness-configs/${harnessConfigId}/check-auth`, { method: 'POST' }),

  checkContainerClaude: (harnessConfigId: string) =>
    request<{
      hasClaudeCli: boolean;
      claudeVersion?: string;
      hasCredentials: boolean;
      error?: string;
    }>(`/admin/harness-configs/${harnessConfigId}/check-container-claude`, { method: 'POST' }),

  // Sprite configs
  getSpriteConfigs: (appId?: string) => {
    const qs = appId ? `?appId=${encodeURIComponent(appId)}` : '';
    return request<any[]>(`/admin/sprite-configs${qs}`);
  },

  createSpriteConfig: (data: Record<string, unknown>) =>
    request<any>('/admin/sprite-configs', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateSpriteConfig: (id: string, data: Record<string, unknown>) =>
    request<any>(`/admin/sprite-configs/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteSpriteConfig: (id: string) =>
    request<{ ok: boolean; id: string }>(`/admin/sprite-configs/${id}`, { method: 'DELETE' }),

  provisionSprite: (id: string) =>
    request<{ ok: boolean; status: string; spriteId?: string }>(`/admin/sprite-configs/${id}/provision`, { method: 'POST' }),

  destroySprite: (id: string) =>
    request<{ ok: boolean; status: string }>(`/admin/sprite-configs/${id}/destroy`, { method: 'POST' }),

  checkSpriteStatus: (id: string) =>
    request<{ ok: boolean; status: string; spriteId?: string }>(`/admin/sprite-configs/${id}/status`, { method: 'POST' }),

  launchSpriteSession: (id: string, data?: { prompt?: string; permissionProfile?: string }) =>
    request<{ ok: boolean; sessionId: string }>(`/admin/sprite-configs/${id}/session`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),

  getDefaultPromptTemplate: () =>
    request<{ template: string }>('/admin/default-prompt-template'),

  readFile: (path: string) =>
    request<{ path: string; content: string; size: number }>(`/admin/read-file?path=${encodeURIComponent(path)}`),

  readFileImage: async (path: string): Promise<string> => {
    const res = await authFetch(`/admin/read-file?path=${encodeURIComponent(path)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  },

  browseDirs: (path?: string) => {
    const qs = path ? `?path=${encodeURIComponent(path)}` : '';
    return request<{ path: string; parent: string | null; dirs: string[] }>(`/admin/browse-dirs${qs}`);
  },

  browseFiles: (appId: string, path?: string) => {
    const params = new URLSearchParams({ appId });
    if (path) params.set('path', path);
    return request<{ path: string; relativePath: string; parent: string | null; entries: { name: string; type: 'file' | 'dir'; size?: number; ext?: string }[]; isGitRepo: boolean }>(`/admin/browse-files?${params}`);
  },

  gitStatus: (appId: string) =>
    request<{ isGitRepo: boolean; branch: string | null; files: { path: string; status: string; staged: string; unstaged: string }[] }>(`/admin/git-status?appId=${encodeURIComponent(appId)}`),

  gitDiff: (appId: string, path?: string, staged?: boolean) => {
    const params = new URLSearchParams({ appId });
    if (path) params.set('path', path);
    if (staged) params.set('staged', 'true');
    return request<{ diff: string }>(`/admin/git-diff?${params}`);
  },

  deleteScreenshot: (id: string) =>
    request<{ id: string; deleted: boolean }>(`/images/${id}`, { method: 'DELETE' }),

  triggerAppendMode: (sessionId: string, feedbackId: string) =>
    request<{ appendMode: boolean; feedbackId: string }>(
      `/agent/sessions/${sessionId}/append-feedback`,
      { method: 'POST', body: JSON.stringify({ feedbackId }) }
    ),

  captureSessionScreenshot: (sessionId: string) =>
    request<{ dataUrl: string }>(`/agent/sessions/${sessionId}/screenshot`, { method: 'POST' }),

  getSessionConsole: (sessionId: string) =>
    request<{ logs: any[] }>(`/agent/sessions/${sessionId}/console`),

  getSessionNetwork: (sessionId: string) =>
    request<{ errors: any[] }>(`/agent/sessions/${sessionId}/network`),

  replaceImage: (imageId: string, blob: Blob) => {
    const fd = new FormData();
    fd.append('image', blob, 'crop.png');
    return request<{ id: string; size: number; replaced: boolean }>(`/images/${imageId}`, {
      method: 'PUT',
      body: fd,
    });
  },

  saveImageAsNew: (feedbackId: string, blob: Blob) => {
    const fd = new FormData();
    fd.append('image', blob, 'crop.png');
    fd.append('feedbackId', feedbackId);
    return request<{ id: string; feedbackId: string; filename: string; size: number }>('/images', {
      method: 'POST',
      body: fd,
    });
  },

  uploadScreenshots: (
    blobs: Blob[],
    meta: { sessionId?: string; appId?: string; sourceUrl?: string } = {},
  ) => {
    const fd = new FormData();
    for (const [i, b] of blobs.entries()) fd.append('screenshots', b, `attach-${i}.png`);
    fd.append('meta', JSON.stringify(meta));
    return request<{
      appId: string | null;
      createdAt: string;
      screenshots: { id: string; filename: string; path: string }[];
    }>('/screenshots', { method: 'POST', body: fd });
  },

  // Upload arbitrary (non-image) files dragged into the composer. Stored in
  // UPLOAD_DIR and symlinked into /tmp; returns the /tmp path for "copy path".
  uploadFiles: (
    files: File[],
    meta: { sessionId?: string; appId?: string; sourceUrl?: string } = {},
  ) => {
    const fd = new FormData();
    for (const f of files) fd.append('files', f, f.name);
    fd.append('meta', JSON.stringify(meta));
    return request<{
      appId: string | null;
      createdAt: string;
      files: { id: string; filename: string; originalName: string; path: string; size: number; mimeType: string }[];
    }>('/uploads', { method: 'POST', body: fd });
  },

  // Wiggum runs
  getWiggumRuns: () =>
    request<any[]>('/admin/wiggum'),

  createWiggumRun: (data: Record<string, unknown>) =>
    request<any>('/admin/wiggum', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getWiggumRun: (id: string) =>
    request<any>(`/admin/wiggum/${id}`),

  pauseWiggumRun: (id: string) =>
    request<any>(`/admin/wiggum/${id}/pause`, { method: 'POST' }),

  resumeWiggumRun: (id: string) =>
    request<any>(`/admin/wiggum/${id}/resume`, { method: 'POST' }),

  stopWiggumRun: (id: string) =>
    request<any>(`/admin/wiggum/${id}/stop`, { method: 'POST' }),

  deleteWiggumRun: (id: string) =>
    request<{ ok: boolean }>(`/admin/wiggum/${id}`, { method: 'DELETE' }),

  getWiggumRunsByParent: (sessionId: string) =>
    request<any[]>(`/admin/wiggum?parentSessionId=${encodeURIComponent(sessionId)}`),

  getWiggumPrompts: (harnessConfigId: string, promptDir?: string) => {
    const params = new URLSearchParams({ harnessConfigId });
    if (promptDir) params.set('promptDir', promptDir);
    return request<any[]>(`/admin/wiggum/prompts?${params}`);
  },

  getWiggumPromptFile: (harnessConfigId: string, filename: string) =>
    request<{ filename: string; content: string }>(`/admin/wiggum/prompt-file?harnessConfigId=${encodeURIComponent(harnessConfigId)}&filename=${encodeURIComponent(filename)}`),

  updateWiggumPromptFile: (harnessConfigId: string, filename: string, content: string, promptDir?: string) =>
    request<{ ok: boolean }>('/admin/wiggum/prompt-file', {
      method: 'PUT',
      body: JSON.stringify({ harnessConfigId, filename, content, promptDir }),
    }),

  batchCreateWiggumRuns: (data: { harnessConfigId: string; promptFiles: string[]; maxIterations?: number; deployCommand?: string; widgetSessionId?: string; screenshotDelayMs?: number; promptDir?: string }) =>
    request<any[]>('/admin/wiggum/batch', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  batchWiggumAction: (action: 'stop' | 'pause' | 'resume', runIds: string[]) =>
    request<{ results: { id: string; ok: boolean; error?: string }[] }>('/admin/wiggum/batch-action', {
      method: 'POST',
      body: JSON.stringify({ action, runIds }),
    }),

  getWiggumLog: (harnessConfigId: string, logFile: string) =>
    request<{ logFile: string; content: string }>(`/admin/wiggum/log?harnessConfigId=${encodeURIComponent(harnessConfigId)}&logFile=${encodeURIComponent(logFile)}`),

  // FAFO Swarms
  getSwarms: (appId?: string) => {
    const params = appId ? `?appId=${encodeURIComponent(appId)}` : '';
    return request<any[]>(`/admin/wiggum/swarms${params}`);
  },

  createSwarm: (data: Record<string, unknown>) =>
    request<any>('/admin/wiggum/swarms', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getSwarm: (id: string) =>
    request<any>(`/admin/wiggum/swarms/${id}`),

  updateSwarm: (id: string, data: Record<string, unknown>) =>
    request<any>(`/admin/wiggum/swarms/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteSwarm: (id: string) =>
    request<{ ok: boolean }>(`/admin/wiggum/swarms/${id}`, { method: 'DELETE' }),

  getSwarmKnowledge: (id: string) =>
    request<{ knowledge: string }>(`/admin/wiggum/swarms/${id}/knowledge`),

  triggerNextGeneration: (id: string, data?: Record<string, unknown>) =>
    request<any>(`/admin/wiggum/swarms/${id}/next-generation`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),

  // Swarm Paths
  getSwarmPaths: (swarmId: string) =>
    request<any[]>(`/admin/wiggum/swarms/${swarmId}/paths`),

  createSwarmPath: (swarmId: string, data: Record<string, unknown>) =>
    request<any>(`/admin/wiggum/swarms/${swarmId}/paths`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateSwarmPath: (swarmId: string, pathId: string, data: Record<string, unknown>) =>
    request<any>(`/admin/wiggum/swarms/${swarmId}/paths/${pathId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteSwarmPath: (swarmId: string, pathId: string) =>
    request<{ ok: boolean }>(`/admin/wiggum/swarms/${swarmId}/paths/${pathId}`, { method: 'DELETE' }),

  // FAFO Feedback
  getSwarmFeedback: (swarmId: string, generation?: number) => {
    const params = generation != null ? `?generation=${generation}` : '';
    return request<any[]>(`/admin/wiggum/swarms/${swarmId}/feedback${params}`);
  },

  submitSwarmFeedback: (swarmId: string, data: {
    runId?: string;
    generation?: number;
    rating: number;
    annotation?: string;
    regionX?: number;
    regionY?: number;
    regionW?: number;
    regionH?: number;
    screenshotRef?: string;
  }) =>
    request<{ id: string }>(`/admin/wiggum/swarms/${swarmId}/feedback`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  deleteSwarmFeedback: (swarmId: string, feedbackId: string) =>
    request<{ ok: boolean }>(`/admin/wiggum/swarms/${swarmId}/feedback/${feedbackId}`, { method: 'DELETE' }),

  // Auto-decomposition
  decomposeSwarm: (swarmId: string, context?: string) =>
    request<{ sessionId: string; message: string }>(`/admin/wiggum/swarms/${swarmId}/decompose`, {
      method: 'POST',
      body: JSON.stringify({ context }),
    }),

  // Worker diff
  getWorkerDiff: (swarmId: string, gen: number, pathName: string) =>
    authFetch(`/admin/wiggum/swarms/${swarmId}/gen/${gen}/path/${pathName}/diff`)
      .then(r => r.ok ? r.text() : ''),

  // CoS channels
  getChannels: (appId: string, includeArchived = false) => {
    const qs = new URLSearchParams({ appId });
    if (includeArchived) qs.set('includeArchived', '1');
    return request<{
      channels: Array<{
        id: string; appId: string; slug: string; name: string; description: string;
        kind: 'prod' | 'staging' | 'exploratory';
        policy: {
          classification: 'prod' | 'staging' | 'exploratory';
          allowedProfiles: string[];
          allowedAgentIds: string[] | null;
          requireApproval: boolean;
          pathGuards: string[];
          powwow: { enabled: boolean; providers: string[] };
        };
        archivedAt: number | null;
        createdAt: number;
        updatedAt: number;
        threadCount: number;
        openCount: number;
      }>;
      unsorted: { threadCount: number; openCount: number };
    }>(`/admin/chief-of-staff/channels?${qs}`);
  },

  createChannel: (data: {
    appId: string; name: string; slug?: string; description?: string;
    kind?: 'prod' | 'staging' | 'exploratory';
  }) =>
    request<any>('/admin/chief-of-staff/channels', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  patchChannel: (id: string, data: {
    name?: string; description?: string; slug?: string;
    kind?: 'prod' | 'staging' | 'exploratory';
    policy?: Record<string, unknown>;
    archived?: boolean;
  }) =>
    request<any>(`/admin/chief-of-staff/channels/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteChannel: (id: string) =>
    request<{ ok: boolean }>(`/admin/chief-of-staff/channels/${id}`, { method: 'DELETE' }),

  moveThreadToChannel: (channelId: string, threadId: string) =>
    request<{ ok: boolean; threadId: string; channelId: string | null }>(
      `/admin/chief-of-staff/channels/${channelId}/threads`,
      { method: 'POST', body: JSON.stringify({ threadId }) },
    ),

  getChannelMembers: (channelId: string) =>
    request<{ members: Array<{ id: string; channelId: string; kind: 'user' | 'agent'; refId: string; role: string; joinedAt: number }> }>(
      `/admin/chief-of-staff/channels/${channelId}/members`,
    ),

  addChannelMember: (channelId: string, data: { kind: 'user' | 'agent'; refId: string; role?: 'owner' | 'member' }) =>
    request<any>(`/admin/chief-of-staff/channels/${channelId}/members`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  removeChannelMember: (channelId: string, memberId: string) =>
    request<{ ok: boolean }>(`/admin/chief-of-staff/channels/${channelId}/members/${memberId}`, {
      method: 'DELETE',
    }),

  autoOrganizeChannels: (appId: string) =>
    request<{
      id: string; appId: string; status: string; createdAt: number;
      proposal: {
        channels: Array<{ slug: string; name: string; description: string; kind: string; threadIds: string[] }>;
        reasoning?: string;
      };
    }>('/admin/chief-of-staff/channels/auto-organize', {
      method: 'POST',
      body: JSON.stringify({ appId }),
    }),

  autoOrganizeChannelsSession: (appId: string) =>
    request<{ sessionId: string; feedbackId: string; appId: string }>(
      '/admin/chief-of-staff/channels/auto-organize-session',
      { method: 'POST', body: JSON.stringify({ appId }) },
    ),

  listOrgProposals: (appId?: string) => {
    const qs = appId ? `?appId=${encodeURIComponent(appId)}` : '';
    return request<{
      proposals: Array<{
        id: string; appId: string; status: 'pending' | 'applied' | 'rejected';
        reasoning: string;
        proposal: {
          channels: Array<{ slug: string; name: string; description: string; kind: string; threadIds: string[] }>;
        };
        createdAt: number;
        appliedAt: number | null;
      }>;
    }>(`/admin/chief-of-staff/org-proposals${qs}`);
  },

  applyOrgProposal: (id: string) =>
    request<{ ok: boolean; channels: Array<{ id: string; slug: string; threadCount: number }> }>(
      `/admin/chief-of-staff/org-proposals/${id}/apply`,
      { method: 'POST' },
    ),

  getThreadByFeedbackId: (feedbackId: string) =>
    request<{
      thread: {
        id: string;
        agentId: string;
        appId: string | null;
        channelId: string | null;
        feedbackId: string | null;
        name: string;
        agentSessionId: string | null;
        createdAt: number;
        updatedAt: number;
      };
      messages: Array<{
        id: string;
        threadId: string;
        role: 'user' | 'assistant' | 'system';
        text: string;
        toolCallsJson: string | null;
        attachmentsJson: string | null;
        mentionsJson: string | null;
        slashCommand: string | null;
        createdAt: number;
      }>;
    }>(`/admin/chief-of-staff/threads/by-feedback/${encodeURIComponent(feedbackId)}`),

  getCosThread: (threadId: string) =>
    request<{
      id: string;
      agentId: string;
      appId: string | null;
      channelId: string | null;
      name: string;
      agentSessionId: string | null;
      latestAgentSessionId: string | null;
      createdAt: number;
      updatedAt: number;
    }>(`/admin/chief-of-staff/threads/${encodeURIComponent(threadId)}`),

  postThreadNote: (threadId: string, text: string) =>
    request<{ id: string; threadId: string; role: 'user'; text: string; createdAt: number }>(
      `/admin/chief-of-staff/threads/${encodeURIComponent(threadId)}/note`,
      { method: 'POST', body: JSON.stringify({ text }) },
    ),

  rejectOrgProposal: (id: string) =>
    request<{ ok: boolean }>(`/admin/chief-of-staff/org-proposals/${id}/reject`, { method: 'POST' }),

  // Approval queue (channels with policy.requireApproval)
  getApprovals: (appId?: string, status: 'pending' | 'all' = 'pending') => {
    const qs = new URLSearchParams();
    if (appId) qs.set('appId', appId);
    if (status) qs.set('status', status);
    return request<{
      approvals: Array<{
        id: string;
        channelId: string;
        channelSlug: string | null;
        channelName: string | null;
        channelKind: 'prod' | 'staging' | 'exploratory' | null;
        appId: string | null;
        feedbackId: string;
        agentEndpointId: string;
        instructions: string | null;
        permissionProfile: string | null;
        requestedBy: string | null;
        status: 'pending' | 'approved' | 'denied' | 'expired';
        denyReason: string | null;
        dispatchedSessionId: string | null;
        createdAt: number;
        resolvedAt: number | null;
        resolvedBy: string | null;
      }>;
    }>(`/admin/chief-of-staff/approvals?${qs}`);
  },

  approveApproval: (id: string) =>
    request<{ ok: boolean; approvalId: string; sessionId?: string; status?: number; response?: string }>(
      `/admin/chief-of-staff/approvals/${id}/approve`,
      { method: 'POST' },
    ),

  denyApproval: (id: string, reason?: string) =>
    request<{ ok: boolean; approvalId: string }>(
      `/admin/chief-of-staff/approvals/${id}/deny`,
      { method: 'POST', body: JSON.stringify({ reason }) },
    ),

  // Restart/restore workflow — sessions cleanupOrphanedSessions marked
  // 'failed' because propanes.service restarted out from under them.
  getRestoreQueue: () =>
    request<{
      items: Array<{
        id: string;
        claudeSessionId: string | null;
        title: string | null;
        cwd: string | null;
        permissionProfile: string;
        runtime: string;
        ownerUserId: string | null;
        orgId: string | null;
        lastActivityAt: string | null;
        createdAt: string;
        completedAt: string | null;
        collapsedRowCount: number;
      }>;
      defaultPrompt: string;
    }>('/admin/agent-sessions/restore-queue'),

  restoreQueueItem: (id: string, prompt?: string) =>
    request<{ sessionId: string }>(
      `/admin/agent-sessions/restore-queue/${id}/restore`,
      { method: 'POST', body: JSON.stringify({ prompt }) },
    ),

  dismissRestoreQueueItem: (id: string) =>
    request<{ id: string; dismissed: boolean }>(
      `/admin/agent-sessions/restore-queue/${id}/dismiss`,
      { method: 'POST' },
    ),

  restoreQueueAll: (ids: string[], prompt?: string, intervalMs?: number) =>
    request<{ runId: string; total: number }>(
      '/admin/agent-sessions/restore-queue/restore-all',
      { method: 'POST', body: JSON.stringify({ ids, prompt, intervalMs }) },
    ),

  getBulkRestoreProgress: (runId: string) =>
    request<{
      total: number;
      attempted: number;
      succeeded: Array<{ parentId: string; sessionId: string }>;
      failed: Array<{ parentId: string; error: string }>;
      done: boolean;
    }>(`/admin/agent-sessions/restore-queue/bulk/${runId}`),

  getRestoreOutcomes: (sessionIds: string[]) =>
    request<{ outcomes: Record<string, string> }>(
      `/admin/agent-sessions/restore-queue/outcomes?ids=${sessionIds.map(encodeURIComponent).join(',')}`,
    ),
};
