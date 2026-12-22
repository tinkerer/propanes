import { signal, computed, effect } from '@preact/signals';
import { api } from './api.js';
import { timed, bindRouteSignal } from './perf.js';
import { isolatedComponent } from './isolate.js';
import { openPageView, openSettingsPanel } from './companion-state.js';
import { initEmbedGestures } from './embed-gestures.js';
import { COS_WORKSPACE_ID } from './app-id.js';
import { SETUP_APP_ID } from './setup-app.js';
import { alphaFeaturesEnabled } from './settings.js';
export { COS_WORKSPACE_ID } from './app-id.js';

// Embed mode detection
const params = new URLSearchParams(window.location.search);
export const isPanes = signal(params.get('embed') === 'panes');
export const isCosEmbed = signal(params.get('embed') === 'cos');
export const isEmbedded = signal(params.get('embed') === 'true' || isPanes.value || isCosEmbed.value);
export const isCompanion = signal(params.get('companion') === 'true');
// Widget overlay panels (`?embed=true`): PageView only, no pane tree or Layout.
export const isPlainEmbed = params.get('embed') === 'true' && !isCompanion.value;
const embedAppId = params.get('appId');

if (isPanes.value) {
  document.body.classList.add('pw-panes');
  // Two-finger pan + pinch-zoom relay so iOS Safari can move/zoom the popout
  initEmbedGestures();
} else if (isCosEmbed.value) {
  document.body.classList.add('pw-embed', 'pw-cos-embed');
} else if (isEmbedded.value) {
  document.body.classList.add('pw-embed');
}
if (isCompanion.value) {
  document.body.classList.add('pw-companion');
}
if (isolatedComponent.value) {
  document.body.classList.add('pw-isolate');
}

export const isAuthenticated = signal(!!localStorage.getItem('pw-admin-token'));
export const currentUser = signal<any | null>(null);
export const isAdminUser = computed(() => currentUser.value?.role === 'admin');
/** The org-less operator — the only account whose sessions may move to the amirobot Slack bot. */
export const isGlobalAdminUser = computed(() => currentUser.value?.role === 'admin' && !currentUser.value?.orgId);
// The operator, or a user whose Slack account is linked to the shared Slack bot.
export const canMoveToSlack = computed(() => isGlobalAdminUser.value || !!currentUser.value?.slackLinked);
// api.ts dispatches `pw-admin-401` on any 401 response. Flip the signal here
// so the App shell re-renders LoginPage immediately (no manual refresh).
window.addEventListener('pw-admin-401', () => {
  rememberAuthReturnRoute();
  isAuthenticated.value = false;
  currentUser.value = null;
  localStorage.removeItem('pw-selected-app-id');
});
// Where the operator was when their login expired. The 401 paths fire the
// event before they rewrite the hash to #/login, so the route is still
// readable here. sessionStorage keeps it per-tab and across a full-page login.
const AUTH_RETURN_KEY = 'pw-auth-return-route';
function rememberAuthReturnRoute() {
  const route = window.location.hash.slice(1);
  if (!route || route === '/' || route.startsWith('/login')) return;
  try { sessionStorage.setItem(AUTH_RETURN_KEY, route); } catch { /* best-effort */ }
}
/** Route to reopen after logging back in; null when the logout was deliberate. */
export function takeAuthReturnRoute(): string | null {
  try {
    const route = sessionStorage.getItem(AUTH_RETURN_KEY);
    sessionStorage.removeItem(AUTH_RETURN_KEY);
    return route && route.startsWith('/') ? route : null;
  } catch {
    return null;
  }
}
export const currentRoute = signal(window.location.hash.slice(1) || '/');
bindRouteSignal(currentRoute);

function extractAppIdFromRoute(route: string): string | null {
  const m = route.match(/^\/app\/([^/]+)\//);
  return m ? m[1] : null;
}

function extractChannelSlugFromRoute(route: string): string | null {
  const m = route.match(/^\/app\/[^/]+\/c\/([^/]+)/);
  return m ? m[1] : null;
}

const initialAppId = embedAppId
  || extractAppIdFromRoute(window.location.hash.slice(1) || '/')
  || localStorage.getItem('pw-selected-app-id');
export const selectedAppId = signal<string | null>(initialAppId);
export const applications = signal<any[]>([]);

// Display name that keeps a member's copy of an app (ownerName is set by the
// server only for rows another user owns) distinct from the operator's own.
export function appLabel(app: { name?: string; ownerName?: string | null } | null | undefined): string {
  if (!app?.name) return '';
  return app.ownerName ? `${app.name} (${app.ownerName})` : app.name;
}
export const unlinkedCount = signal(0);
export const appFeedbackCounts = signal<Record<string, { total: number; new: number; running: number }>>({});
export const addAppModalOpen = signal(false);
export const spotlightOpen = signal(false);

// Channels (CoS workspace-scoped thread buckets). Loaded per-workspace; the
// active channel is resolved either from the URL slug (#/app/X/c/SLUG) or
// from the operator's last selection persisted in localStorage.
export type ChannelKind = 'prod' | 'staging' | 'exploratory';
export type ChannelRow = {
  id: string;
  appId: string;
  slug: string;
  name: string;
  description: string;
  kind: ChannelKind;
  policy: {
    classification: ChannelKind;
    allowedProfiles: string[];
    allowedAgentIds: string[] | null;
    requireApproval: boolean;
    pathGuards: string[];
    powwow: { enabled: boolean; providers: string[] };
    retention?: { archiveAfterDays?: number };
  };
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  threadCount: number;
  openCount: number;
};

const initialChannelSlug = extractChannelSlugFromRoute(window.location.hash.slice(1) || '/');

export const channelsByApp = signal<Record<string, ChannelRow[]>>({});
export const unsortedCountByApp = signal<Record<string, { threadCount: number; openCount: number }>>({});
export const activeChannelSlug = signal<string | null>(initialChannelSlug);
export const channelOrgProposalOpen = signal(false);

// Pending approvals per workspace. Populated by loadApprovals(appId), polled
// by ApprovalQueuePage every 15s while visible. Used for the sidebar badge.
export const pendingApprovalCountByApp = signal<Record<string, number>>({});
let approvalsEndpointMissing = false;

export const activeChannel = computed(() => {
  const appId = selectedAppId.value;
  const slug = activeChannelSlug.value;
  if (!appId || !slug) return null;
  return (channelsByApp.value[appId] || []).find((c) => c.slug === slug) ?? null;
});

export async function loadChannels(appId: string): Promise<void> {
  try {
    const res = await api.getChannels(appId);
    channelsByApp.value = { ...channelsByApp.value, [appId]: res.channels };
    unsortedCountByApp.value = { ...unsortedCountByApp.value, [appId]: res.unsorted };
  } catch {
    // ignore — caller can retry
  }
}

export async function loadApprovals(appId: string): Promise<typeof api.getApprovals extends (...args: any[]) => Promise<infer R> ? R : never> {
  if (approvalsEndpointMissing) return { approvals: [] } as any;
  try {
    const res = await api.getApprovals(appId, 'pending');
    pendingApprovalCountByApp.value = { ...pendingApprovalCountByApp.value, [appId]: res.approvals.length };
    return res as any;
  } catch (err) {
    if (err instanceof Error && err.message === 'HTTP 404') approvalsEndpointMissing = true;
    return { approvals: [] } as any;
  }
}

// Whenever the selected workspace changes, refresh its channel list.
effect(() => {
  const id = selectedAppId.value;
  if (id && id !== COS_WORKSPACE_ID && id !== SETUP_APP_ID) loadChannels(id);
});

export function openSpotlight() { spotlightOpen.value = true; }
export function closeSpotlight() { spotlightOpen.value = false; }
export function toggleSpotlight() { spotlightOpen.value = !spotlightOpen.value; }

effect(() => {
  const id = selectedAppId.value;
  if (id) localStorage.setItem('pw-selected-app-id', id);
  else localStorage.removeItem('pw-selected-app-id');
});

export async function loadApplications() {
  try {
    const apps = await timed('apps:list', () => api.getApplications());
    applications.value = apps;

    // The widget passes its public apiKey (pw_…) as the appId when it opens
    // an embedded admin overlay (Settings, Feedback, etc.). Translate that
    // to the real app id once we've loaded applications, so AppSettingsPage
    // and friends can find the matching row instead of rendering blank.
    const cur = selectedAppId.value;
    if (cur && cur.startsWith('pw_')) {
      const match = apps.find((a: any) => a.apiKey === cur);
      if (match) selectedAppId.value = match.id;
    }

    // Auto-select first app if none selected, or CoS workspace if no apps exist
    if (!selectedAppId.value) {
      selectedAppId.value = apps.length > 0 ? apps[0].id : COS_WORKSPACE_ID;
    }

    // Defer feedback counts so visible page content loads first
    requestAnimationFrame(() => {
      loadFeedbackCounts(apps);
    });
  } catch {
    // ignore on auth failure etc
  }
}

async function loadFeedbackCounts(apps: any[]) {
  try {
    await timed('apps:feedbackCounts', async () => {
      const counts: Record<string, { total: number; new: number; running: number }> = {};
      const results = await Promise.all([
        ...apps.map((app: any) => api.getFeedback({ appId: app.id, limit: 1 })),
        ...apps.map((app: any) => api.getFeedback({ appId: app.id, status: 'new', limit: 1 })),
        ...apps.map((app: any) => api.getFeedback({ appId: app.id, dispatchStatus: 'running', limit: 1 })),
        api.getFeedback({ appId: '__unlinked__', limit: 1 }),
      ]);
      const n = apps.length;
      apps.forEach((app: any, i: number) => {
        counts[app.id] = {
          total: results[i].total,
          new: results[n + i].total,
          running: results[2 * n + i].total,
        };
      });
      appFeedbackCounts.value = counts;
      unlinkedCount.value = results[3 * n].total;
    });
  } catch {
    // ignore
  }
}

export async function loadCurrentUser() {
  if (!localStorage.getItem('pw-admin-token')) {
    currentUser.value = null;
    return null;
  }
  const res = await api.me();
  currentUser.value = res.user;
  return res.user;
}

export function setToken(token: string, user?: any) {
  localStorage.setItem('pw-admin-token', token);
  if (user) currentUser.value = user;
  isAuthenticated.value = true;
}

export function clearToken() {
  try { sessionStorage.removeItem(AUTH_RETURN_KEY); } catch { /* best-effort */ }
  localStorage.removeItem('pw-admin-token');
  localStorage.removeItem('pw-selected-app-id');
  currentUser.value = null;
  isAuthenticated.value = false;
}

function routeToViewId(route: string): string | null {
  if (route.startsWith('/settings/')) {
    return null;
  }
  // Channel routes — `/app/:appId/c/:slug[/...]` open the Channels pane.
  if (/^\/app\/[^/]+\/c\//.test(route)) {
    return 'view:channel';
  }
  const m = route.match(/^\/app\/[^/]+\/([^/]+)/);
  if (!m) return null;
  const map: Record<string, string> = {
    tickets: 'view:feedback',
    feedback: 'view:feedback',
    sessions: 'view:sessions-page',
    live: 'view:live',
    flatter: 'view:flatter',
    approvals: 'view:approvals',
    settings: 'view:app-settings',
    spec: 'view:spec',
  };
  return map[m[1]] || null;
}

// Settings pages render as pane tabs (settings:<key>), not through PageView —
// and PageView is itself a lazy tab that may not be mounted. Route side
// effects must therefore fire here, or deep links (e.g. the widget's ⚙
// agent-settings link opening #/settings/agents in a new browser tab) are
// silently swallowed whenever another pane tab is active.
const SETTINGS_PANEL_KEYS = new Set([
  'users', 'usage', 'agents', 'infrastructure', 'wiggum', 'restore-queue',
  'user-guide', 'getting-started', 'preferences',
]);

function openPanelsForRoute(route: string) {
  const viewId = routeToViewId(route);
  if (viewId) {
    openPageView(viewId);
    // `/app/:appId/sessions/:sessionId` deep-links a specific session: open the
    // sessions view scoped to the app AND dock that session. Used by the
    // widget's "Open session" post-dispatch flow. Dynamic import because
    // sessions.ts imports state.ts.
    const sessionMatch = route.match(/^\/app\/[^/]+\/sessions\/([^/?#]+)/);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      import('./sessions.js').then((m) => m.openSession(sessionId)).catch(() => {});
    }
    return;
  }
  // `/agents` is the legacy pre-settings route; deployed widget builds still
  // link to it.
  const key = route === '/agents' ? 'agents' : route.match(/^\/settings\/([^/]+)/)?.[1];
  // The plain widget embed (`?embed=true`) has no pane tree — PageView renders
  // the settings page directly, and a settings: tab would only surface an
  // empty GlobalTerminalPanel over it.
  if (key && SETTINGS_PANEL_KEYS.has(key) && !isPlainEmbed) openSettingsPanel(key);
}

export function navigate(path: string) {
  window.location.hash = path;
  currentRoute.value = path;
  const appId = extractAppIdFromRoute(path);
  if (appId) selectedAppId.value = appId;
  activeChannelSlug.value = extractChannelSlugFromRoute(path);
  openPanelsForRoute(path);
}

window.addEventListener('hashchange', () => {
  const route = window.location.hash.slice(1) || '/';
  currentRoute.value = route;
  const appId = extractAppIdFromRoute(route);
  if (appId) selectedAppId.value = appId;
  activeChannelSlug.value = extractChannelSlugFromRoute(route);
  openPanelsForRoute(route);
});

// Honor deep links on first load even when the persisted pane tree's active
// tab is a different page view.
queueMicrotask(() => {
  openPanelsForRoute(currentRoute.value);
});

window.addEventListener('pw-navigate-view', ((e: CustomEvent) => {
  if (e.detail?.viewId) openPageView(e.detail.viewId);
}) as EventListener);

// Embed postMessage bridge
/** Overlay windows the host widget could bring back after a reload
 *  (overlay-panels.ts `restorablePanels`); drives Settings → Overlay windows. */
export const embedRestorablePanels = signal<{ type: string; title: string }[]>([]);
function readRestorable(v: unknown): { type: string; title: string }[] {
  if (!Array.isArray(v)) return [];
  return v.filter((p) => p && typeof p.type === 'string').map((p) => ({ type: String(p.type), title: typeof p.title === 'string' ? p.title : String(p.type) }));
}
// Browser-local preferences the host widget mirrors (see overlay-panels.ts
// 'pw-embed-prefs'). Sent on init and whenever the preference changes so the
// widget's admin menu tracks the toggle without a reload.
function postPrefsTo(target: Window, origin: string) {
  try {
    target.postMessage({ type: 'pw-embed-prefs', alphaFeatures: alphaFeaturesEnabled.value }, origin);
  } catch { /* ignore */ }
}
if (isEmbedded.value) {
  effect(() => {
    if (window.parent !== window) postPrefsTo(window.parent, '*');
  });
  window.addEventListener('message', (e) => {
    if (e.data?.type === 'pw-embed-init') {
      if (e.data.token) {
        setToken(e.data.token);
      }
      if (e.data.appId) {
        selectedAppId.value = e.data.appId;
      }
      if ('restorablePanels' in e.data) embedRestorablePanels.value = readRestorable(e.data.restorablePanels);
      if (e.source) postPrefsTo(e.source as Window, e.origin || '*');
      // Hand our token back when the host didn't supply one. LoginPage only
      // posts pw-embed-auth after an *interactive* login, so a remembered
      // login left the host widget 401-ing against admin APIs (and showing
      // "sign in" hints) even though the embed is visibly signed in. Same
      // trust model as the LoginPage post, but targeted at the init sender.
      if (!e.data.token) {
        const token = localStorage.getItem('pw-admin-token');
        if (token && e.source) {
          (e.source as Window).postMessage({ type: 'pw-embed-auth', token }, e.origin || '*');
        }
      }
    } else if (e.data?.type === 'pw-embed-navigate') {
      if (e.data.route) {
        navigate(e.data.route);
      }
    } else if (e.data?.type === 'pw-embed-overlay-state') {
      embedRestorablePanels.value = readRestorable(e.data.restorablePanels);
    }
  });

  // Notify parent when route changes
  const origNavigate = navigate;
  const notifyParent = () => {
    window.parent.postMessage({
      type: 'pw-embed-title',
      route: currentRoute.value,
      title: document.title,
    }, '*');
  };
  window.addEventListener('hashchange', notifyParent);
}
