// sessions.ts — cross-cutting session functions + barrel re-exports
//
// This module contains functions that depend on multiple sub-modules
// (session-state, popout-state, companion-state, terminal-state).
// It also re-exports everything for backwards compatibility.

import { signal } from '@preact/signals';
import { api } from './api.js';
import { subscribeAdmin } from './admin-ws.js';
import { autoNavigateToFeedback, autoJumpWaiting, autoJumpInterrupt, autoJumpDelay, autoJumpLogs, autoOpenChildCompanions, localBridgeUrl, sshConfigs } from './settings.js';
import { navigate, selectedAppId, isEmbedded } from './state.js';
import { fileSetupSessions, realAppId } from './setup-app.js';
import { isMobile } from './viewport.js';
import { timed } from './perf.js';
import { PROFILE_MATRIX } from './agent-matrix.js';
import {
  findLeafWithTab,
  addTabToLeaf,
  removeTabFromLeaf,
  replaceTabInLeaf,
  ensureSessionsLeaf,
  showSessionsLeaf,
  setActiveTab,
  setFocusedLeaf,
  batch as batchTreeOps,
} from './pane-tree.js';

import {
  openTabs,
  activeTabId,
  previousTabId,
  panelMinimized,
  splitEnabled,
  rightPaneTabs,
  rightPaneActiveId,
  exitedSessions,
  allSessions,
  sessionsLoading,
  sessionsInitialized,
  sessionInputStates,
  quickDispatchState,
  cachedAgents,
  includeDeletedInPolling,
  lastTerminalInput,
  persistTabs,
  persistPanelState,
  persistSplitState,
  nudgeResize,
  leftPaneTabs,
  showActionToast,
} from './session-state.js';

import {
  getTerminalCompanion,
  setTerminalCompanion,
  syncCompanionsToRightPane,
  terminalCompanionMap,
  transferSessionCompanions,
  companionTabId,
  extractCompanionType,
  extractSessionFromTab,
} from './companion-state.js';

import {
  popoutPanels,
  findPanelForSession,
  updatePanel,
  removePanel,
  bringToFront,
  persistPopoutState,
  AUTOJUMP_PANEL_ID,
  saveAutoJumpDimsForActiveSession,
  syncAutoJumpPanel,
  type PopoutPanelState,
} from './popout-state.js';

import { setOpenSessionCallback } from './terminal-state.js';
import { trackSessionOpen, handleSessionExit } from './autofix.js';

// Last error from resumeSession(). InterruptBar reads this when resumeSession
// returns null so it can surface the real server-side reason in the toast
// instead of the generic "Resume failed".
export const lastResumeError = signal<{ sessionId: string; message: string } | null>(null);

// --- Focus Session Terminal ---

export function focusSessionTerminal(sessionId: string) {
  requestAnimationFrame(() => {
    // A sidebar row's click schedules this, and so does each click of a
    // double-click. Don't pull focus out of the rename box that double-click
    // just opened: its blur commits and closes it before anyone can type.
    if (document.activeElement?.classList.contains('session-label-rename-input')) return;
    // Try to find the exact terminal container for this session first.
    // Each AgentTerminal renders a div with data-session-id, and xterm.js
    // creates its .xterm-helper-textarea inside it.
    const sessionContainer = document.querySelector(`[data-session-id="${CSS.escape(sessionId)}"]`);
    if (sessionContainer) {
      const textarea = sessionContainer.querySelector('.xterm-helper-textarea') as HTMLElement | null;
      if (textarea) { textarea.focus(); return; }
    }
    // Fallback: find the panel/pane container and grab the first textarea
    let container: Element | null = null;
    if (splitEnabled.value && rightPaneTabs.value.includes(sessionId)) {
      container = document.querySelector('[data-split-pane="split-right"]');
    } else {
      const panel = findPanelForSession(sessionId);
      if (panel) {
        container = document.querySelector(`[data-panel-id="${panel.id}"]`);
      } else {
        container = document.querySelector('.global-terminal-panel');
      }
    }
    if (container) {
      const textarea = container.querySelector('.xterm-helper-textarea') as HTMLElement | null;
      if (textarea) textarea.focus();
    }
  });
}

// --- Open Session ---

export function openSession(sessionId: string) {
  autoJumpLogs.value && console.log(`[auto-jump] openSession: ${sessionId.slice(-6)}, currentActive=${activeTabId.value?.slice(-6) ?? 'null'}, alreadyOpen=${openTabs.value.includes(sessionId)}`);
  trackSessionOpen(sessionId);

  // Mobile: skip pane-tree and push a dedicated route that renders StandaloneSessionPage.
  if (isMobile.value) {
    navigate(`/session/${sessionId}`);
    return;
  }

  const panel = findPanelForSession(sessionId);
  if (panel) {
    updatePanel(panel.id, { activeSessionId: sessionId, visible: true });
    bringToFront(panel.id);
    persistPopoutState();
    focusSessionTerminal(sessionId);
    return;
  }

  const existingLeaf = findLeafWithTab(sessionId);
  if (existingLeaf) {
    const current = activeTabId.value;
    setActiveTab(existingLeaf.id, sessionId);
    setFocusedLeaf(existingLeaf.id);
    showSessionsLeaf();
    // Re-activating an already-open tab must still move the split's companion
    // (struct / jsonl) pane to follow the now-active session. This early
    // return previously skipped syncCompanionsToRightPane, so the PTY would
    // switch while the right pane stayed pinned to the previously-synced
    // session — the "structure view of a different session next to the pty"
    // desync. Mirror the main open path so the left (PTY) and right (struct)
    // panes never drift apart.
    if (current !== sessionId) {
      if (current) previousTabId.value = current;
      activeTabId.value = sessionId;
      syncCompanionsToRightPane(sessionId, current);
      persistTabs();
    }
    focusSessionTerminal(sessionId);
    return;
  }

  if (!openTabs.value.includes(sessionId)) {
    openTabs.value = [...openTabs.value, sessionId];
  }
  const current = activeTabId.value;
  if (current && current !== sessionId) {
    previousTabId.value = current;
  }
  activeTabId.value = sessionId;
  panelMinimized.value = false;
  persistTabs();

  batchTreeOps(() => {
    const leafId = ensureSessionsLeaf();
    addTabToLeaf(leafId, sessionId, true);
    showSessionsLeaf();
  });

  const sess = allSessions.value.find((s) => s.id === sessionId);
  if (sess?.companionSessionId && !getTerminalCompanion(sessionId)) {
    setTerminalCompanion(sessionId, sess.companionSessionId);
  }

  // No auto-open of a JSONL companion here: the session tab itself defaults to
  // the in-tab split view (PTY + structured conversation) whenever a transcript
  // exists — see getViewMode(). Splitting the pane leaf for a companion on top
  // of that duplicated the conversation view on every session-list selection.

  syncCompanionsToRightPane(sessionId, current);

  if (autoNavigateToFeedback.value) {
    const session = allSessions.value.find((s) => s.id === sessionId);
    if (session?.feedbackId) {
      const appId = selectedAppId.value;
      const path = appId
        ? `/app/${appId}/tickets/${session.feedbackId}`
        : `/tickets/${session.feedbackId}`;
      navigate(path);
    }
  }
}

// Wire up the callback for terminal-state's tab digit navigation
setOpenSessionCallback(openSession);

// --- Focus or Dock Session ---

export function focusOrDockSession(sessionId: string) {
  const panel = findPanelForSession(sessionId);
  if (panel) {
    if (panel.activeSessionId === sessionId && panel.visible) {
      bringToFront(panel.id);
      focusSessionTerminal(sessionId);
      return;
    }
    updatePanel(panel.id, { activeSessionId: sessionId, visible: true, alwaysOnTop: true });
    bringToFront(panel.id);
    persistPopoutState();
    nudgeResize();
    focusSessionTerminal(sessionId);
    return;
  }
  if (splitEnabled.value && rightPaneTabs.value.includes(sessionId)) {
    rightPaneActiveId.value = sessionId;
    persistSplitState();
    focusSessionTerminal(sessionId);
    return;
  }
  if (openTabs.value.includes(sessionId)) {
    openSession(sessionId);
    focusSessionTerminal(sessionId);
    return;
  }
  const ajPanel = popoutPanels.value.find((p) => p.id === AUTOJUMP_PANEL_ID);
  if (ajPanel) {
    const ids = ajPanel.sessionIds.includes(sessionId)
      ? ajPanel.sessionIds
      : [...ajPanel.sessionIds, sessionId];
    updatePanel(AUTOJUMP_PANEL_ID, {
      sessionIds: ids,
      activeSessionId: sessionId,
      visible: true,
      dockedSide: 'left',
      alwaysOnTop: true,
      autoOpened: false,
    });
  } else {
    const newPanel: PopoutPanelState = {
      id: AUTOJUMP_PANEL_ID,
      sessionIds: [sessionId],
      activeSessionId: sessionId,
      docked: true,
      visible: true,
      floatingRect: { x: 200, y: 100, w: 500, h: 500 },
      dockedHeight: 500,
      dockedWidth: 500,
      dockedSide: 'left',
      alwaysOnTop: true,
      autoOpened: false,
    };
    popoutPanels.value = [newPanel, ...popoutPanels.value];
  }
  bringToFront(AUTOJUMP_PANEL_ID);
  persistPopoutState();
  nudgeResize();
  focusSessionTerminal(sessionId);
}

// --- Close Tab ---

export function closeTab(sessionId: string) {
  const panel = findPanelForSession(sessionId);
  if (panel) {
    const remaining = panel.sessionIds.filter((id) => id !== sessionId);
    if (remaining.length === 0) {
      removePanel(panel.id);
    } else {
      updatePanel(panel.id, {
        sessionIds: remaining,
        activeSessionId: panel.activeSessionId === sessionId
          ? remaining[remaining.length - 1]
          : panel.activeSessionId,
      });
    }
    persistPopoutState();
  }
  if (rightPaneTabs.value.includes(sessionId)) {
    const remaining = rightPaneTabs.value.filter((id) => id !== sessionId);
    rightPaneTabs.value = remaining;
    if (rightPaneActiveId.value === sessionId) {
      rightPaneActiveId.value = remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }
    if (remaining.length === 0 && splitEnabled.value) {
      splitEnabled.value = false;
    }
    persistSplitState();
  }
  const oldTabs = openTabs.value;
  const idx = oldTabs.indexOf(sessionId);
  const tabs = oldTabs.filter((id) => id !== sessionId);
  openTabs.value = tabs;
  if (activeTabId.value === sessionId) {
    const left = splitEnabled.value ? leftPaneTabs() : tabs;
    const neighbor = left[Math.min(idx, left.length - 1)] ?? null;
    activeTabId.value = neighbor;
  }
  persistTabs();

  // Remove from every leaf that contains the tab. Defensive: normally a tab
  // lives in at most one leaf, but if stale state has duplicates, close all.
  let leaf = findLeafWithTab(sessionId);
  const visited = new Set<string>();
  while (leaf && !visited.has(leaf.id)) {
    visited.add(leaf.id);
    removeTabFromLeaf(leaf.id, sessionId);
    leaf = findLeafWithTab(sessionId);
  }
}

// --- Go To Previous Tab ---

export function goToPreviousTab() {
  const prev = previousTabId.value;
  if (!prev) return;
  if (openTabs.value.includes(prev)) {
    openSession(prev);
  }
}

// --- Session CRUD ---

// Optimistic status overrides. Incoming session lists (REST poll + WS push)
// replace allSessions wholesale, so a locally-killed session would flip back
// to 'running' until the backend kill lands. Overrides are applied to every
// incoming list until the server itself reports a terminal status (or the
// override expires — safety valve in case the kill silently failed).
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'killed', 'deleted']);
const OVERRIDE_TTL_MS = 60_000;
const localStatusOverrides = new Map<string, { status: string; at: number }>();

function setLocalStatus(sessionId: string, status: string) {
  localStatusOverrides.set(sessionId, { status, at: Date.now() });
  allSessions.value = allSessions.value.map((s) =>
    s.id === sessionId ? { ...s, status } : s
  );
}

export function applyLocalStatusOverrides(sessions: any[]): any[] {
  if (localStatusOverrides.size === 0) return sessions;
  return sessions.map((s) => {
    const ov = localStatusOverrides.get(s.id);
    if (!ov) return s;
    if (TERMINAL_STATUSES.has(s.status) || Date.now() - ov.at > OVERRIDE_TTL_MS) {
      localStatusOverrides.delete(s.id);
      return s;
    }
    return { ...s, status: ov.status };
  });
}

export async function resolveSession(sessionId: string, feedbackId?: string) {
  // Optimistic UI: reflect the resolve immediately. The kill round-trip can
  // take seconds when the session-service is busy, and serializing
  // kill → feedback-update → closeTab made the button look dead.
  //
  // Always send the kill. The local `exitedSessions` marker is persisted in
  // localStorage and outlives the run it described: a session the terminal saw
  // exit (e.g. across a session-service restart) can be recovered under the
  // same id and be running again. Trusting the marker skipped the kill, so the
  // feedback resolved while the session kept running in the sidebar. The
  // server ignores a kill for a session that is not running.
  const wasMarkedExited = exitedSessions.value.has(sessionId);
  const known = allSessions.value.find((s) => s.id === sessionId)?.status;
  if (!known || !TERMINAL_STATUSES.has(known)) setLocalStatus(sessionId, 'killed');
  if (!wasMarkedExited) markSessionExited(sessionId);
  closeTab(sessionId);
  await Promise.all([
    api.killAgentSession(sessionId).catch((err: any) => {
      // An already-finished session answers 404; that is the expected case.
      if (!wasMarkedExited) console.error('Kill failed:', err.message);
    }),
    feedbackId
      ? api.updateFeedback(feedbackId, { status: 'resolved' }).catch((err: any) => {
          console.error('Resolve feedback failed:', err.message);
        })
      : Promise.resolve(),
  ]);
}

export async function deleteSession(sessionId: string) {
  setLocalStatus(sessionId, 'deleted');
  closeTab(sessionId);
  try {
    await api.archiveAgentSession(sessionId);
  } catch (err: any) {
    console.error('Archive session failed:', err.message);
  }
}

export async function permanentlyDeleteSession(sessionId: string) {
  try {
    await api.deleteAgentSession(sessionId);
    allSessions.value = allSessions.value.filter((s) => s.id !== sessionId);
    closeTab(sessionId);
  } catch (err: any) {
    console.error('Delete session failed:', err.message);
  }
}

/** "Move to Slack": queue the session for the amirobot Slack listener, which
 * opens a thread for it, then report the outcome as a toast. The listener
 * polls the server every few seconds, so the result normally lands quickly. */
export async function moveSessionToSlack(sessionId: string) {
  showActionToast('\u2192', 'Moving to Slack\u2026', 'var(--pw-accent, var(--pw-primary))', 30_000);
  try {
    let h = await api.requestSlackHandoff(sessionId);
    const deadline = Date.now() + 30_000;
    while ((h.status === 'queued' || h.status === 'claimed') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      h = await api.getSlackHandoff(h.id);
    }
    if (h.status === 'done') {
      showActionToast('\u2713', h.message || 'Moved to Slack', 'var(--pw-success, var(--pw-primary))', 4000);
    } else if (h.status === 'failed') {
      showActionToast('\u2715', h.message || 'Could not move the session to Slack', 'var(--pw-error)', 6000);
    } else {
      showActionToast('\u2715', 'Slack has not confirmed the move yet; check the Slack bot', 'var(--pw-error)', 6000);
    }
  } catch (err: any) {
    // A server restart drops queued requests; the poll then 404s.
    const message = err?.message === 'Not found' ? 'The Slack request expired; try again' : err?.message || 'Could not move the session to Slack';
    showActionToast('\u2715', message, 'var(--pw-error)', 6000);
  }
}

export async function killSession(sessionId: string) {
  setLocalStatus(sessionId, 'killed');
  markSessionExited(sessionId);
  closeTab(sessionId);
  try {
    await api.killAgentSession(sessionId);
  } catch (err: any) {
    console.error('Kill failed:', err.message);
  }
}

export function markSessionExited(sessionId: string, exitCode?: number, terminalText?: string) {
  const next = new Set(exitedSessions.value);
  next.add(sessionId);
  exitedSessions.value = next;
  persistTabs();
  if (exitCode !== undefined && exitCode !== 0 && terminalText) {
    handleSessionExit(sessionId, exitCode, terminalText);
  }
}

export async function resumeSession(sessionId: string, opts?: { permissionProfile?: string; runtime?: 'claude' | 'codex'; additionalPrompt?: string; source?: string }): Promise<string | null> {
  try {
    lastResumeError.value = null;
    // Kill running session first before resuming with new profile
    const sess = allSessions.value.find((s) => s.id === sessionId);
    // Headless sessions are one-shot: a plain Resume would just spin up another
    // background run that exits after a single turn. Every resumeSession caller
    // without an explicit profile is a user-facing Resume action (button, menu,
    // follow-up input), where the user expects the conversation back as a live
    // interactive TTY — so promote headless profiles to their interactive
    // counterpart, preserving the yolo/require axis. Explicit choices
    // ("Resume as...") pass a profile and are honored as-is.
    if (!opts?.permissionProfile && sess?.permissionProfile) {
      const pd = PROFILE_MATRIX[sess.permissionProfile];
      if (pd && (pd.mode === 'headless' || pd.mode === 'headless-stream')) {
        opts = { ...opts, permissionProfile: pd.yolo ? 'interactive-yolo' : 'interactive-require' };
      }
    }
    if (sess && (sess.status === 'running' || sess.status === 'pending')) {
      await api.killAgentSession(sessionId);
      allSessions.value = allSessions.value.map((s) =>
        s.id === sessionId ? { ...s, status: 'killed' } : s
      );
      markSessionExited(sessionId);
    }
    const { sessionId: newId } = await api.resumeAgentSession(sessionId, opts);

    // Re-key any per-session UI state from oldId → newId so the new session
    // inherits the user's open companions (JSONL, terminal, etc.) and the
    // PopoutPanel's syncPanelCompanions effect doesn't wipe the split pane.
    transferSessionCompanions(sessionId, newId);
    const renameTab = (tabId: string): string => {
      const ct = extractCompanionType(tabId);
      if (ct && extractSessionFromTab(tabId) === sessionId) return companionTabId(newId, ct);
      return tabId === sessionId ? newId : tabId;
    };

    const panel = findPanelForSession(sessionId);
    if (panel) {
      const newRightTabs = (panel.rightPaneTabs || []).map(renameTab);
      const newRightActive = panel.rightPaneActiveId ? renameTab(panel.rightPaneActiveId) : null;
      updatePanel(panel.id, {
        sessionIds: panel.sessionIds.map((id) => id === sessionId ? newId : id),
        activeSessionId: panel.activeSessionId === sessionId ? newId : panel.activeSessionId,
        rightPaneTabs: newRightTabs,
        rightPaneActiveId: newRightActive,
      });
      persistPopoutState();
    } else {
      openTabs.value = openTabs.value.map(renameTab);
      const sessionInRightPane = rightPaneTabs.value.includes(sessionId);
      const rightPaneTouched = rightPaneTabs.value.some(
        (id) => id === sessionId || extractSessionFromTab(id) === sessionId,
      );
      if (rightPaneTouched) {
        rightPaneTabs.value = rightPaneTabs.value.map(renameTab);
        if (rightPaneActiveId.value) rightPaneActiveId.value = renameTab(rightPaneActiveId.value);
        persistSplitState();
      }
      if (!sessionInRightPane) {
        activeTabId.value = newId;
      }
      const leaf = findLeafWithTab(sessionId);
      if (leaf) replaceTabInLeaf(leaf.id, sessionId, newId);
      for (const ct of (['jsonl', 'summary', 'feedback', 'iframe', 'terminal', 'isolate', 'wiggum-runs', 'artifact', 'tasks', 'files'] as const)) {
        const oldTab = companionTabId(sessionId, ct);
        const compLeaf = findLeafWithTab(oldTab);
        if (compLeaf) replaceTabInLeaf(compLeaf.id, oldTab, companionTabId(newId, ct));
      }
    }
    const next = new Set(exitedSessions.value);
    next.delete(sessionId);
    exitedSessions.value = next;
    persistTabs();
    openSession(newId);
    // If the resume was triggered from a standalone-session window/tab
    // (e.g. a popped-out window showing just one session), the page is
    // keyed by the URL hash — navigate it to the new session so the
    // popout continues to follow it.
    if (window.location.hash === `#/session/${sessionId}`) {
      navigate(`/session/${newId}`);
    }
    loadAllSessions();
    return newId;
  } catch (err: any) {
    console.error('Resume failed:', err.message);
    lastResumeError.value = { sessionId, message: err?.message || String(err) };
    return null;
  }
}

/**
 * Promote a CoS thread to a live interactive (TTY + interactive-yolo) panel.
 *
 * Routes through `POST /admin/chief-of-staff/threads/:id/spawn-interactive`,
 * which either resumes the thread's backing agent session with override
 * profile `interactive-yolo` (preferred — preserves prior context via
 * `--resume <claudeSid>`) or spawns a fresh interactive session if the thread
 * has no resumable session yet.
 *
 * Returns the new sessionId on success and opens it in the active pane.
 */
export async function openThreadAsInteractive(threadId: string): Promise<string | null> {
  try {
    const { sessionId } = await api.spawnInteractiveForThread(threadId);
    openSession(sessionId);
    loadAllSessions();
    return sessionId;
  } catch (err: any) {
    console.error('Open thread as interactive failed:', err?.message || err);
    return null;
  }
}

export async function spawnTerminal(appId?: string | null, launcherId?: string, harnessConfigId?: string, permissionProfile?: string, skipOpen?: boolean) {
  try {
    const data: { appId?: string; launcherId?: string; harnessConfigId?: string; permissionProfile?: string } = {};
    data.appId = realAppId(appId);
    if (launcherId) data.launcherId = launcherId;
    if (harnessConfigId) data.harnessConfigId = harnessConfigId;
    if (permissionProfile) data.permissionProfile = permissionProfile;
    const { sessionId } = await api.spawnTerminal(data);
    if (!skipOpen) openSession(sessionId);
    loadAllSessions();
    return sessionId;
  } catch (err: any) {
    console.error('Spawn terminal failed:', err.message);
    return null;
  }
}

// --- Quick Dispatch ---

let agentsLoading: Promise<any[]> | null = null;

export async function ensureAgentsLoaded(): Promise<any[]> {
  if (cachedAgents.value.length > 0) return cachedAgents.value;
  if (agentsLoading) return agentsLoading;
  agentsLoading = api.getAgents().then((agents) => {
    cachedAgents.value = agents;
    agentsLoading = null;
    return agents;
  });
  return agentsLoading;
}

export async function quickDispatch(feedbackId: string, appId?: string | null) {
  quickDispatchState.value = { ...quickDispatchState.value, [feedbackId]: 'loading' };
  try {
    const allAgents = appId
      ? await api.getAgents(appId)
      : await ensureAgentsLoaded();
    // Skip webhook endpoints with no URL — they'd fail dispatch immediately.
    const agents = (allAgents as any[]).filter((a: any) => a.mode !== 'webhook' || !!a.url);
    const appDefault = appId ? agents.find((a: any) => a.isDefault && a.appId === appId) : null;
    const globalDefault = agents.find((a: any) => a.isDefault && !a.appId);
    const defaultAgent = appDefault || globalDefault || agents[0];
    if (!defaultAgent) {
      quickDispatchState.value = { ...quickDispatchState.value, [feedbackId]: 'error' };
      setTimeout(() => {
        quickDispatchState.value = { ...quickDispatchState.value, [feedbackId]: 'idle' };
      }, 2000);
      return;
    }
    const result = await api.dispatch({ feedbackId, agentEndpointId: defaultAgent.id });
    quickDispatchState.value = { ...quickDispatchState.value, [feedbackId]: 'success' };
    if (result.sessionId) {
      openSession(result.sessionId);
    }
  } catch {
    quickDispatchState.value = { ...quickDispatchState.value, [feedbackId]: 'error' };
  }
  setTimeout(() => {
    quickDispatchState.value = { ...quickDispatchState.value, [feedbackId]: 'idle' };
  }, 2000);
}

export async function batchQuickDispatch(feedbackIds: string[], appId?: string | null) {
  await Promise.all(feedbackIds.map((id) => quickDispatch(id, appId)));
}

// --- Session Loading & Polling ---

// Track sessions we've already observed so we only auto-open *newly arrived*
// children. Initialised on the first session-list update so pre-existing
// children don't get auto-opened on every page load.
const seenSessionIds = new Set<string>();
let firstSessionUpdate = true;

function autoOpenChildSessions(sessions: any[]) {
  const isFirst = firstSessionUpdate;
  firstSessionUpdate = false;

  if (!isFirst && autoOpenChildCompanions.value) {
    const termCompanionSids = new Set(Object.values(terminalCompanionMap.value));
    for (const s of sessions) {
      if (seenSessionIds.has(s.id)) continue;
      const parentId = s.parentSessionId;
      if (!parentId) continue;
      // Skip children that are already wired as a terminal companion — they're
      // rendered via the `terminal:<parent>` companion tab, not as their own tab.
      if (termCompanionSids.has(s.id)) continue;
      // Skip if the child is already represented somewhere in the UI.
      if (openTabs.value.includes(s.id)) continue;
      if (rightPaneTabs.value.includes(s.id)) continue;
      if (findPanelForSession(s.id)) continue;

      const parentPanel = findPanelForSession(parentId);
      if (parentPanel) {
        if (!parentPanel.sessionIds.includes(s.id)) {
          updatePanel(parentPanel.id, { sessionIds: [...parentPanel.sessionIds, s.id] });
          persistPopoutState();
        }
        continue;
      }

      const parentLeaf = findLeafWithTab(parentId);
      if (parentLeaf) {
        openTabs.value = [...openTabs.value, s.id];
        persistTabs();
        addTabToLeaf(parentLeaf.id, s.id, false);
        continue;
      }

      if (rightPaneTabs.value.includes(parentId)) {
        openTabs.value = [...openTabs.value, s.id];
        rightPaneTabs.value = [...rightPaneTabs.value, s.id];
        persistTabs();
        persistSplitState();
        continue;
      }
    }
  }

  for (const s of sessions) seenSessionIds.add(s.id);
}

export async function loadAllSessions(includeDeleted = false, isAutoPoll = false) {
  if (isAutoPoll && lastTerminalInput.value > 0 && Date.now() - lastTerminalInput.value < 5000) {
    return;
  }
  sessionsLoading.value = true;
  try {
    const tabs = [...openTabs.value];
    for (const panel of popoutPanels.value) {
      for (const sid of panel.sessionIds) {
        if (!tabs.includes(sid)) tabs.push(sid);
      }
    }
    const fetched = await timed('sessions:list', () => api.getAgentSessions(undefined, tabs.length > 0 ? tabs : undefined, includeDeleted));
    const sessions = applyLocalStatusOverrides(fileSetupSessions(fetched));

    autoOpenChildSessions(sessions);

    const prevSessions = allSessions.value;
    const sessionsChanged = sessions.length !== prevSessions.length || sessions.some((s, i) => {
      const p = prevSessions[i];
      return !p || s.id !== p.id || s.status !== p.status || s.inputState !== p.inputState
        || s.companionSessionId !== p.companionSessionId
        || s.paneTitle !== p.paneTitle || s.paneCommand !== p.paneCommand;
    });
    if (sessionsChanged) {
      allSessions.value = sessions;
    }

    const prev = sessionInputStates.value;
    const next = new Map(prev);
    let changed = false;
    for (const s of sessions) {
      const had = prev.get(s.id);
      if (s.inputState && s.inputState !== 'active') {
        if (had !== s.inputState) { next.set(s.id, s.inputState); changed = true; }
      } else {
        if (had !== undefined) { next.delete(s.id); changed = true; }
      }
    }
    if (changed) sessionInputStates.value = next;
    syncAutoJumpPanel();
    sessionsInitialized.value = true;
  } catch {
    // ignore
  } finally {
    sessionsLoading.value = false;
  }
}

export function startSessionPolling(): () => void {
  // Initial load via REST, then subscribe to WS push updates
  loadAllSessions(includeDeletedInPolling.value);

  const unsub = subscribeAdmin('sessions', (pushed: any[]) => {
    if (lastTerminalInput.value > 0 && Date.now() - lastTerminalInput.value < 5000) return;

    const sessions = applyLocalStatusOverrides(fileSetupSessions(pushed));
    autoOpenChildSessions(sessions);

    const prevSessions = allSessions.value;
    const sessionsChanged = sessions.length !== prevSessions.length || sessions.some((s, i) => {
      const p = prevSessions[i];
      return !p || s.id !== p.id || s.status !== p.status || s.inputState !== p.inputState
        || s.companionSessionId !== p.companionSessionId
        || s.paneTitle !== p.paneTitle || s.paneCommand !== p.paneCommand;
    });
    if (sessionsChanged) {
      allSessions.value = sessions;
    }

    const prev = sessionInputStates.value;
    const next = new Map(prev);
    let changed = false;
    for (const s of sessions) {
      const had = prev.get(s.id);
      if (s.inputState && s.inputState !== 'active') {
        if (had !== s.inputState) { next.set(s.id, s.inputState); changed = true; }
      } else {
        if (had !== undefined) { next.delete(s.id); changed = true; }
      }
    }
    if (changed) sessionInputStates.value = next;
    syncAutoJumpPanel();
    sessionsInitialized.value = true;
  });

  return unsub;
}

// --- Autojump Execution ---

export const pendingAutoJump = signal<string | null>(null);
export const autoJumpCountdown = signal<number>(0);
export const autoJumpPaused = signal(false);
let autoJumpTimer: ReturnType<typeof setInterval> | null = null;

function clearAutoJumpTimer() {
  if (autoJumpTimer) { clearInterval(autoJumpTimer); autoJumpTimer = null; }
}

function isUserTyping(): boolean {
  let el: Element | null = document.activeElement;
  if (!el) return false;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || (el as HTMLElement).isContentEditable) return true;
  if (el.closest?.('.xterm')) return true;
  return false;
}

export function activateSessionInPlace(sessionId: string) {
  autoJumpLogs.value && console.log(`[auto-jump] activateSessionInPlace: ${sessionId.slice(-6)}, splitEnabled=${splitEnabled.value}, inRightPane=${rightPaneTabs.value.includes(sessionId)}`);

  const panel = findPanelForSession(sessionId);
  if (panel) {
    autoJumpLogs.value && console.log(`[auto-jump] session ${sessionId.slice(-6)} found in panel ${panel.id}, bringing to front`);
    if (panel.id === AUTOJUMP_PANEL_ID && panel.activeSessionId !== sessionId) {
      saveAutoJumpDimsForActiveSession();
      updatePanel(panel.id, { activeSessionId: sessionId, visible: true });
      // Apply dims inline to avoid importing from popout-state (the function is internal)
    } else {
      updatePanel(panel.id, { activeSessionId: sessionId, visible: true });
    }
    bringToFront(panel.id);
    persistPopoutState();
    nudgeResize();
    focusSessionTerminal(sessionId);
    return;
  }

  if (splitEnabled.value && rightPaneTabs.value.includes(sessionId)) {
    rightPaneActiveId.value = sessionId;
    persistSplitState();
    autoJumpLogs.value && console.log(`[auto-jump] activated in right pane: ${sessionId.slice(-6)}`);
    return;
  }
  openSession(sessionId);
}

function executePendingAutoJump() {
  const targetId = pendingAutoJump.value;
  autoJumpLogs.value && console.log(`[auto-jump] executePendingAutoJump called, targetId=${targetId?.slice(-6) ?? 'null'}`);
  if (!targetId) return;

  if (!autoJumpInterrupt.value && isUserTyping()) {
    autoJumpLogs.value && console.log(`[auto-jump] user is typing, interrupt OFF — pausing auto-jump for ${targetId.slice(-6)}`);
    autoJumpPaused.value = true;
    return;
  }

  autoJumpPaused.value = false;

  if (autoJumpDelay.value) {
    autoJumpLogs.value && console.log(`[auto-jump] starting 3s countdown for ${targetId.slice(-6)}`);
    autoJumpCountdown.value = 3;
    clearAutoJumpTimer();
    autoJumpTimer = setInterval(() => {
      if (!autoJumpInterrupt.value && isUserTyping()) {
        autoJumpLogs.value && console.log(`[auto-jump] user started typing during countdown — pausing`);
        clearAutoJumpTimer();
        autoJumpCountdown.value = 0;
        autoJumpPaused.value = true;
        return;
      }
      const next = autoJumpCountdown.value - 1;
      autoJumpCountdown.value = next;
      if (next <= 0) {
        clearAutoJumpTimer();
        const id = pendingAutoJump.value;
        pendingAutoJump.value = null;
        autoJumpPaused.value = false;
        autoJumpLogs.value && console.log(`[auto-jump] countdown done, jumping to ${id?.slice(-6) ?? 'null'}`);
        if (id) activateSessionInPlace(id);
      }
    }, 1000);
  } else {
    autoJumpLogs.value && console.log(`[auto-jump] immediate jump to ${targetId.slice(-6)}`);
    pendingAutoJump.value = null;
    activateSessionInPlace(targetId);
  }
}

export function cancelAutoJump() {
  clearAutoJumpTimer();
  pendingAutoJump.value = null;
  autoJumpCountdown.value = 0;
  autoJumpPaused.value = false;
  showActionToast('\u2715', 'Auto-jump cancelled', 'var(--pw-text-muted)');
}

export function hideAutoJumpPopup() {
  autoJumpPaused.value = false;
  pendingAutoJump.value = null;
}

// --- Set Session Input State ---

export function setSessionInputState(sessionId: string, state: import('./session-state.js').InputState) {
  const prev = sessionInputStates.value;
  const prevState = prev.get(sessionId) || 'active';
  if (prevState === state) return;
  const wasWaiting = prevState === 'waiting';
  const next = new Map(prev);
  if (state === 'active') next.delete(sessionId);
  else next.set(sessionId, state);
  sessionInputStates.value = next;

  if (wasWaiting && state !== 'waiting' && pendingAutoJump.value === sessionId) {
    clearAutoJumpTimer();
    pendingAutoJump.value = null;
    autoJumpCountdown.value = 0;
    autoJumpPaused.value = false;
  }

  autoJumpLogs.value && console.log(`[auto-jump] inputState changed: session=${sessionId.slice(-6)} ${prevState} → ${state} (wasWaiting=${wasWaiting})`, {
    allStates: Object.fromEntries(next),
    autoJumpEnabled: autoJumpWaiting.value,
    activeTab: activeTabId.value?.slice(-6),
  });

  if (wasWaiting && state !== 'waiting' && autoJumpWaiting.value) {
    const waitingSessions = allSessions.value.filter(
      (s: any) => s.id !== sessionId && s.status === 'running' && next.get(s.id) === 'waiting'
    );
    autoJumpLogs.value && console.log(`[auto-jump] session ${sessionId.slice(-6)} left waiting. Other waiting sessions:`, waitingSessions.map((s: any) => s.id.slice(-6)));
    if (waitingSessions.length === 0) {
      autoJumpLogs.value && console.log(`[auto-jump] no other waiting sessions, skipping auto-jump`);
      return;
    }
    const targetId = waitingSessions[0].id;
    pendingAutoJump.value = targetId;
    const delay = autoJumpInterrupt.value ? 100 : 500;
    autoJumpLogs.value && console.log(`[auto-jump] scheduling jump to ${targetId.slice(-6)} in ${delay}ms (interrupt=${autoJumpInterrupt.value})`);
    setTimeout(() => executePendingAutoJump(), delay);
  } else if (wasWaiting && state !== 'waiting') {
    autoJumpLogs.value && console.log(`[auto-jump] session left waiting but autoJumpWaiting is OFF`);
  } else if (state === 'waiting' && !wasWaiting && autoJumpWaiting.value) {
    const activeId = activeTabId.value;
    const activeState = activeId ? (next.get(activeId) || 'active') : 'active';
    if (activeId !== sessionId && activeState !== 'waiting') {
      autoJumpLogs.value && console.log(`[auto-jump] session ${sessionId.slice(-6)} entered waiting, active tab ${activeId?.slice(-6)} is ${activeState} — jumping`);
      pendingAutoJump.value = sessionId;
      const delay = autoJumpInterrupt.value ? 100 : 500;
      setTimeout(() => executePendingAutoJump(), delay);
    }
  }
  syncAutoJumpPanel();

  // Notify widget parent about waiting session changes
  if (isEmbedded.value && window.parent !== window) {
    const waitingCount = Array.from(next.values()).filter(s => s === 'waiting').length;
    window.parent.postMessage({
      type: 'pw-embed-waiting',
      sessionId,
      state,
      waitingCount,
    }, '*');
  }
}

// --- Cycle Waiting Session ---

export function cycleWaitingSession() {
  const waiting = allSessions.value.filter(
    (s: any) => s.status === 'running' && sessionInputStates.value.get(s.id) === 'waiting'
  );
  if (waiting.length === 0) return;
  const current = splitEnabled.value
    ? (rightPaneActiveId.value && waiting.some((s: any) => s.id === rightPaneActiveId.value)
      ? rightPaneActiveId.value
      : activeTabId.value)
    : activeTabId.value;
  const currentIdx = waiting.findIndex((s: any) => s.id === current);
  const next = waiting[(currentIdx + 1) % waiting.length];
  activateSessionInPlace(next.id);
}

// --- Local Terminal Bridge ---

export type KubeTerminalTarget = { namespace: string; pod: string; container: string | null; command: string };

export const sshSetupDialog = signal<{ hostname: string; sessionId: string; kubernetes: KubeTerminalTarget | null } | null>(null);

let bridgeWindow: Window | null = null;
let bridgeReady = false;
let pendingBridgeCommands: Array<{ params: Record<string, unknown>; reqId: string }> = [];
let bridgeListenerAttached = false;

function ensureBridgeListener() {
  if (bridgeListenerAttached) return;
  bridgeListenerAttached = true;
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.source !== 'pw-local-bridge') return;
    if (d.type === 'ready') {
      bridgeReady = true;
      for (const cmd of pendingBridgeCommands) {
        bridgeWindow?.postMessage({ source: 'pw-local-bridge-cmd', type: 'open-terminal', params: cmd.params, reqId: cmd.reqId }, '*');
      }
      pendingBridgeCommands = [];
    } else if (d.type === 'result') {
      bridgeWindow = null;
      bridgeReady = false;
      if (d.ok) {
        showActionToast('\u2713', 'Terminal opened', 'var(--pw-accent, #facc15)');
      } else {
        console.error('[local-bridge]', d.error);
        showActionToast('\u2715', d.error || 'Failed to open terminal', 'var(--pw-error)');
      }
    }
  });
}

function sendBridgeCommand(params: Record<string, unknown>) {
  ensureBridgeListener();
  const reqId = Math.random().toString(36).slice(2);

  if (bridgeWindow && !bridgeWindow.closed) {
    if (bridgeReady) {
      bridgeWindow.postMessage({ source: 'pw-local-bridge-cmd', type: 'open-terminal', params, reqId }, '*');
    } else {
      pendingBridgeCommands.push({ params, reqId });
    }
    return true;
  }

  bridgeReady = false;
  pendingBridgeCommands = [{ params, reqId }];
  const bridgeUrl = localBridgeUrl.value;
  bridgeWindow = window.open(`${bridgeUrl}/api/v1/local/bridge`, 'pw-local-bridge', 'width=400,height=200,menubar=no,toolbar=no');
  if (!bridgeWindow) {
    showActionToast('\u2715', 'Popup blocked \u2014 allow popups and try again', 'var(--pw-error)');
    return false;
  }
  return true;
}

export function openLocalTerminal(sessionId: string) {
  const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';

  if (isLocal) {
    fetch('/api/v1/local/open-terminal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    }).then(async (res) => {
      if (res.ok) return;
      let message = `Failed to open terminal (${res.status})`;
      try {
        const body = await res.json();
        if (body?.error) message = body.error;
      } catch {}
      console.error('[local-bridge]', message);
      showActionToast('\u2715', message, 'var(--pw-error)');
    }).catch((err) => {
      console.error('[local-bridge] Failed to open terminal:', err.message);
      showActionToast('\u2715', 'Failed to open terminal', 'var(--pw-error)');
    });
  } else {
    const config = sshConfigs.value[location.hostname];
    if (!config) {
      // Ask the server whether this session lives on a K8s pod so the setup
      // dialog can offer kubectl exec (no sshd needed) as the default mode.
      api.getTerminalTarget(sessionId)
        .then((d) => { sshSetupDialog.value = { hostname: location.hostname, sessionId, kubernetes: d.kubernetes }; })
        .catch(() => { sshSetupDialog.value = { hostname: location.hostname, sessionId, kubernetes: null }; });
      return;
    }
    sendBridgeCommandForConfig(config, sessionId);
  }
}

// The kubectl target (pod name) changes across restarts/launchers, so it is
// fetched fresh per click rather than stored with the config.
function sendBridgeCommandForConfig(config: import('./settings.js').SshConfig, sessionId: string) {
  if (config.mode === 'cli') {
    // Deep link into the @propanes/cli protocol handler — Terminal.app opens
    // running `propanes attach`, no local bridge server involved. If the
    // handler isn't installed the browser shows its "no app" dialog.
    window.location.href = `propanes://attach?session=${encodeURIComponent(sessionId)}&server=${encodeURIComponent(window.location.origin)}`;
    showActionToast('→', 'Launching Terminal.app via propanes://', 'var(--pw-accent, #facc15)');
    return;
  }
  if (config.mode === 'kubectl') {
    api.getTerminalTarget(sessionId).then((d) => {
      if (!d.kubernetes) {
        showActionToast('✕', 'Server did not report a Kubernetes target for this session', 'var(--pw-error)');
        return;
      }
      sendBridgeCommand({
        ...(config.kubeContext ? { kubeContext: config.kubeContext } : {}),
        kubeNamespace: d.kubernetes.namespace,
        kubePod: d.kubernetes.pod,
        ...(d.kubernetes.container ? { kubeContainer: d.kubernetes.container } : {}),
        sessionId,
      });
    }).catch((err) => {
      console.error('[local-bridge] terminal-target fetch failed:', err);
      showActionToast('✕', 'Failed to resolve Kubernetes target', 'var(--pw-error)');
    });
    return;
  }
  sendBridgeCommand({ sshUser: config.sshUser, sshHost: config.sshHost, ...(config.sshPort ? { sshPort: config.sshPort } : {}), sessionId });
}

export function completeSshSetup(hostname: string, config: import('./settings.js').SshConfig, sessionId: string) {
  sshConfigs.value = { ...sshConfigs.value, [hostname]: config };
  sshSetupDialog.value = null;
  sendBridgeCommandForConfig(config, sessionId);
}

// --- Re-exports ---

export * from './session-state.js';
export * from './companion-state.js';
export * from './popout-state.js';
export * from './terminal-state.js';
