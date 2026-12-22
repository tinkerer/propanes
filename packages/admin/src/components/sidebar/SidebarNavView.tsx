import { useEffect, useState } from 'preact/hooks';
import { signal } from '@preact/signals';
import {
  currentRoute, clearToken, navigate, selectedAppId, applications, appLabel, unlinkedCount,
  appFeedbackCounts, addAppModalOpen,
  channelsByApp, unsortedCountByApp, channelOrgProposalOpen, loadChannels,
  pendingApprovalCountByApp, loadApprovals, isAdminUser,
  type ChannelKind,
} from '../../lib/state.js';
import { api } from '../../lib/api.js';
import { subscribeAdmin } from '../../lib/admin-ws.js';
import { sidebarCollapsed, sidebarAnimating, toggleSidebar, sidebarWidth, openSettingsPanel, openPageView } from '../../lib/sessions.js';
import { loadChannelThreads } from '../../pages/ChannelPage.js';
import { Tooltip } from '../ui/Tooltip.js';
import { SETUP_APP_ID, SETUP_APP_NAME } from '../../lib/setup-app.js';
import { alphaFeaturesEnabled } from '../../lib/settings.js';
import { NavIcon, type NavIconName } from '../ui/NavIcon.js';

const KIND_DOT: Record<ChannelKind, string> = {
  prod: '#ef4444',
  staging: '#eab308',
  exploratory: '#1d9bf0',
};

interface LiveConnection {
  sessionId: string;
  connectedAt: string;
  lastActivity: string;
  url: string | null;
  appId: string | null;
}

const liveConnectionCounts = signal<Record<string, number>>({});
const liveSites = signal<{ origin: string; hostname: string; count: number }[]>([]);

function processLiveConnections(conns: LiveConnection[]) {
  const counts: Record<string, number> = {};
  const siteMap = new Map<string, number>();
  const serverOrigin = window.location.origin;
  for (const c of conns) {
    const key = c.appId || '__unlinked__';
    counts[key] = (counts[key] || 0) + 1;
    if (c.url) {
      try {
        const u = new URL(c.url);
        if (u.origin !== serverOrigin) {
          siteMap.set(u.origin, (siteMap.get(u.origin) || 0) + 1);
        }
      } catch { /* invalid url */ }
    }
  }
  liveConnectionCounts.value = counts;
  liveSites.value = [...siteMap.entries()]
    .map(([origin, count]) => ({ origin, hostname: new URL(origin).hostname, count }))
    .sort((a, b) => a.hostname.localeCompare(b.hostname));
}

async function pollLiveConnections() {
  try {
    const conns: LiveConnection[] = await api.getLiveConnections();
    processLiveConnections(conns);
  } catch {
    // ignore
  }
}

const settingsItems: { path: string; label: string; icon: NavIconName; adminOnly?: boolean }[] = [
  { path: '/settings/agents', label: 'Agents', icon: 'agents', adminOnly: true },
  { path: '/settings/infrastructure', label: 'Infrastructure', icon: 'infrastructure', adminOnly: true },
  { path: '/settings/restore-queue', label: 'Restore queue', icon: 'restore', adminOnly: true },
  { path: '/settings/users', label: 'Users', icon: 'users', adminOnly: true },
  { path: '/settings/usage', label: 'Usage', icon: 'usage', adminOnly: true },
  { path: '/settings/user-guide', label: 'User Guide', icon: 'guide' },
  { path: '/settings/preferences', label: 'Preferences', icon: 'settings' },
];

function ChannelSubsection({ appId, route }: { appId: string; route: string }) {
  const channels = channelsByApp.value[appId] || [];
  const unsorted = unsortedCountByApp.value[appId];
  const hasUnsorted = (unsorted?.threadCount ?? 0) > 0;
  const [creating, setCreating] = useState<string | null>(null);
  const [draft, setDraft] = useState<string>('');

  return (
    <div class="sidebar-channels">
      <div class="sidebar-channels-header" style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '6px 12px 2px', fontSize: 10, textTransform: 'uppercase',
        color: 'var(--pw-text-muted)', letterSpacing: 0.5,
      }}>
        <span>Channels</span>
        <button
          onClick={(e) => { e.stopPropagation(); setCreating(appId); setDraft(''); }}
          title="Create channel"
          style={{ background: 'transparent', border: 'none', color: 'var(--pw-text-muted)', cursor: 'pointer', fontSize: 12, padding: 0, lineHeight: 1 }}
        >+</button>
      </div>
      {creating === appId && (
        <input
          value={draft}
          onInput={(e) => setDraft((e.currentTarget as HTMLInputElement).value)}
          placeholder="channel name…"
          autoFocus
          onKeyDown={async (e) => {
            if (e.key === 'Enter' && draft.trim()) {
              await api.createChannel({ appId, name: draft.trim() });
              setCreating(null); setDraft('');
              await loadChannels(appId);
            } else if (e.key === 'Escape') {
              setCreating(null); setDraft('');
            }
          }}
          onBlur={() => { if (!draft.trim()) setCreating(null); }}
          style={{
            margin: '0 8px 4px 16px',
            padding: '3px 6px', fontSize: 12,
            background: 'rgba(0,0,0,0.3)', border: '1px solid var(--pw-border)',
            borderRadius: 3, color: 'var(--pw-text)', width: 'calc(100% - 24px)',
            boxSizing: 'border-box',
          }}
        />
      )}
      {hasUnsorted && (
        <a
          href={`#/app/${appId}/c/_unsorted`}
          class={route === `/app/${appId}/c/_unsorted` ? 'active' : ''}
          onClick={(e) => { e.preventDefault(); navigate(`/app/${appId}/c/_unsorted`); openPageView('view:channel'); }}
          onDragOver={(e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'; }}
          onDrop={async (e) => {
            const threadId = e.dataTransfer?.getData('application/x-cos-thread');
            if (!threadId) return;
            e.preventDefault();
            await api.moveThreadToChannel('_unsorted', threadId);
            await Promise.all([loadChannels(appId), loadChannelThreads(appId)]);
          }}
          style={{ paddingLeft: 16 }}
        >
          {'\u{1F4E5}'} Unsorted
          <span class="sidebar-count">{unsorted?.openCount ?? unsorted?.threadCount ?? 0}</span>
        </a>
      )}
      {channels.map((ch) => (
        <a
          key={ch.id}
          href={`#/app/${appId}/c/${ch.slug}`}
          class={route === `/app/${appId}/c/${ch.slug}` || route.startsWith(`/app/${appId}/c/${ch.slug}/`) ? 'active' : ''}
          onClick={(e) => { e.preventDefault(); navigate(`/app/${appId}/c/${ch.slug}`); openPageView('view:channel'); }}
          onDragOver={(e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'; (e.currentTarget as HTMLElement).style.background = 'rgba(59,130,246,0.15)'; }}
          onDragLeave={(e) => { (e.currentTarget as HTMLElement).style.background = ''; }}
          onDrop={async (e) => {
            (e.currentTarget as HTMLElement).style.background = '';
            const threadId = e.dataTransfer?.getData('application/x-cos-thread');
            if (!threadId) return;
            e.preventDefault();
            await api.moveThreadToChannel(ch.id, threadId);
            await Promise.all([loadChannels(appId), loadChannelThreads(appId)]);
          }}
          title={`${ch.name} (${ch.kind})${ch.description ? ' — ' + ch.description : ''}`}
          style={{ paddingLeft: 16, display: 'flex', alignItems: 'center', gap: 6 }}
        >
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: KIND_DOT[ch.kind] || '#6b7280', flexShrink: 0 }} />
          <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>#{ch.slug}</span>
          {ch.openCount > 0 && <span class="sidebar-count">{ch.openCount}</span>}
        </a>
      ))}
      {channels.length === 0 && hasUnsorted && (
        <button
          onClick={async (e) => {
            e.stopPropagation();
            channelOrgProposalOpen.value = true;
            try { await api.autoOrganizeChannels(appId); } catch { /* error surfaced inside modal */ }
          }}
          style={{
            margin: '4px 8px 4px 16px', padding: '4px 8px', fontSize: 11,
            background: 'rgba(59,130,246,0.15)', color: '#93c5fd',
            border: '1px solid rgba(59,130,246,0.3)', borderRadius: 3,
            cursor: 'pointer', textAlign: 'left',
          }}
          title="Ask Claude to organize threads into channels"
        >✨ Auto-organize</button>
      )}
    </div>
  );
}

function openSetupSessions() {
  navigate(`/app/${SETUP_APP_ID}/sessions`);
  openPageView('view:sessions-page');
}

export function SidebarNavView() {
  const route = currentRoute.value;
  const collapsed = sidebarCollapsed.value;
  const apps = applications.value;
  // A global admin also sees members' onboarded copies (same names as their
  // own apps); list those after the operator's own, labelled with the owner.
  const ownApps = apps.filter((app) => !app.ownerName);
  const memberApps = apps.filter((app) => app.ownerName);
  const selAppId = selectedAppId.value;
  const hasUnlinked = unlinkedCount.value > 0;
  const fbCounts = appFeedbackCounts.value;
  const channelsSnapshot = channelsByApp.value;
  const alpha = alphaFeaturesEnabled.value;
  const approvalPollingAppIds = alpha
    ? apps
      .filter((app) => (channelsSnapshot[app.id] || []).some((channel) => channel.policy?.requireApproval))
      .map((app) => app.id)
    : [];
  const approvalPollingKey = approvalPollingAppIds.join('|');

  useEffect(() => {
    pollLiveConnections(); // initial load
    return subscribeAdmin('live-connections', (conns: LiveConnection[]) => {
      processLiveConnections(conns);
    });
  }, []);

  // Refresh approval-pending counts only for workspaces that have approval-gated
  // channels. Most workspaces do not, so polling every app just creates noise.
  useEffect(() => {
    if (approvalPollingAppIds.length === 0) return;
    const refresh = () => { for (const appId of approvalPollingAppIds) loadApprovals(appId); };
    refresh();
    const id = setInterval(() => { if (!document.hidden) refresh(); }, 30_000);
    return () => clearInterval(id);
  }, [approvalPollingKey]);

  return (
    <div class="sidebar-nav-view" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', overflowY: 'auto', overflowX: 'hidden' }}>
      <div class="sidebar-header">
        <Tooltip text={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} shortcut="Ctrl+\" position="right">
          <button class="sidebar-toggle" aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} onClick={toggleSidebar}>
            &#9776;
          </button>
        </Tooltip>
        <div class="sidebar-brand">
          <span class="sidebar-title">ProPanes</span>
          <span class="sidebar-tagline">Your app workspace</span>
        </div>
        {!collapsed && (
          <a
            class="bookmarklet-link"
            href={`javascript:void((function(){var e=document.getElementById('pw-bookmarklet-frame');if(e){e.remove();return}var f=document.createElement('iframe');f.id='pw-bookmarklet-frame';f.src='${window.location.origin}/widget/bookmarklet.html?host='+encodeURIComponent(location.href);f.style.cssText='position:fixed;bottom:0;right:0;width:420px;height:100%;border:none;z-index:2147483647;pointer-events:none;';f.allow='clipboard-write';window.addEventListener('message',function(m){if(m.data&&m.data.type==='pw-bookmarklet-remove'){var el=document.getElementById('pw-bookmarklet-frame');if(el)el.remove()}});document.body.appendChild(f)})())`}
            title="Drag to bookmarks bar to load widget on any site"
            onClick={(e) => e.preventDefault()}
          >
            {'\u{1F516}'}
          </a>
        )}
      </div>
      <nav aria-label="Workspace navigation">
        <a href="#/settings/getting-started" class={`sidebar-app-item ${route === '/settings/getting-started' ? 'active' : ''}`} aria-current={route === '/settings/getting-started' ? 'page' : undefined} title="Getting Started" onClick={e => { e.preventDefault(); openSettingsPanel('getting-started'); }}>
          <span class="nav-icon"><NavIcon name="start" /></span>
          {!collapsed && <span class="nav-label">Getting Started</span>}
        </a>
        {!collapsed && (
          <div class="sidebar-section-header">
            Apps
            <button
              class="sidebar-new-terminal-btn"
              onClick={(e) => { e.stopPropagation(); addAppModalOpen.value = true; }}
              title="Add app"
            >+</button>
          </div>
        )}
        <div>
          <a
            href={`#/app/${SETUP_APP_ID}/sessions`}
            class={`sidebar-app-item ${selAppId === SETUP_APP_ID ? 'active' : ''}`}
            onClick={(e) => { e.preventDefault(); openSetupSessions(); }}
            title={collapsed ? SETUP_APP_NAME : undefined}
          >
            <span class="nav-icon"><NavIcon name="infrastructure" /></span>
            <span class="nav-label">{SETUP_APP_NAME}</span>
          </a>
          {selAppId === SETUP_APP_ID && !collapsed && (
            <div class="sidebar-subnav">
              <a
                href={`#/app/${SETUP_APP_ID}/sessions`}
                class={route === `/app/${SETUP_APP_ID}/sessions` ? 'active' : ''}
                onClick={(e) => { e.preventDefault(); openSetupSessions(); }}
              >
                <NavIcon name="sessions" /> Sessions
              </a>
              <button type="button" onClick={() => { addAppModalOpen.value = true; }}>
                <NavIcon name="plus" /> New app
              </button>
            </div>
          )}
        </div>
        {[...ownApps, ...memberApps].map((app) => {
          const isSelected = selAppId === app.id;
          return (
            <div key={app.id}>
              {!collapsed && app.id === memberApps[0]?.id && (
                <div class="sidebar-section-header">Member apps</div>
              )}
              <a
                href={`#/app/${app.id}/tickets`}
                class={`sidebar-app-item ${isSelected ? 'active' : ''}`}
                onClick={(e) => { e.preventDefault(); navigate(`/app/${app.id}/tickets`); }}
                title={collapsed ? appLabel(app) : app.ownerName ? `Owned by ${app.ownerName}` : undefined}
              >
                <span class="nav-icon"><NavIcon name="app" /></span>
                <span class="nav-label">
                  {app.name}
                  {app.ownerName && <span class="sidebar-app-owner"> · {app.ownerName}</span>}
                </span>
              </a>
              {isSelected && !collapsed && (
                <div class="sidebar-subnav">
                  <a
                    href={`#/app/${app.id}/tickets`}
                    class={route === `/app/${app.id}/tickets` || route.startsWith(`/app/${app.id}/tickets/`) || route === `/app/${app.id}/feedback` || route.startsWith(`/app/${app.id}/feedback/`) ? 'active' : ''}
                    onClick={(e) => { e.preventDefault(); navigate(`/app/${app.id}/tickets`); openPageView('view:feedback'); }}
                  >
                    <NavIcon name="tickets" /> Tickets
                    {fbCounts[app.id]?.total > 0 && <span class="sidebar-count">{fbCounts[app.id].total}</span>}
                  </a>
                  <a
                    href={`#/app/${app.id}/sessions`}
                    class={route === `/app/${app.id}/sessions` ? 'active' : ''}
                    onClick={(e) => { e.preventDefault(); navigate(`/app/${app.id}/sessions`); openPageView('view:sessions-page'); }}
                  >
                    <NavIcon name="sessions" /> Sessions
                  </a>
                  <a
                    href={`#/app/${app.id}/live`}
                    class={route === `/app/${app.id}/live` ? 'active' : ''}
                    onClick={(e) => { e.preventDefault(); navigate(`/app/${app.id}/live`); openPageView('view:live'); }}
                  >
                    <NavIcon name="live" /> Live
                    {(liveConnectionCounts.value[app.id] || 0) > 0 && (
                      <span class="sidebar-count">{liveConnectionCounts.value[app.id]}</span>
                    )}
                  </a>
                  {alpha && <a
                    href={`#/app/${app.id}/flatter`}
                    class={route === `/app/${app.id}/flatter` ? 'active' : ''}
                    onClick={(e) => { e.preventDefault(); navigate(`/app/${app.id}/flatter`); openPageView('view:flatter'); }}
                  >
                    <NavIcon name="flatter" /> Flatter <span class="sidebar-count">α</span>
                  </a>}
                  {alpha && <a
                    href={`#/app/${app.id}/approvals`}
                    class={route === `/app/${app.id}/approvals` ? 'active' : ''}
                    onClick={(e) => { e.preventDefault(); navigate(`/app/${app.id}/approvals`); openPageView('view:approvals'); }}
                  >
                    <NavIcon name="approvals" /> Review approvals <span class="sidebar-count">α</span>
                    {(pendingApprovalCountByApp.value[app.id] || 0) > 0 && (
                      <span class="sidebar-count">{pendingApprovalCountByApp.value[app.id]}</span>
                    )}
                  </a>}
                  <ChannelSubsection appId={app.id} route={route} />
                  {isAdminUser.value && (
                    <a
                      href={`#/app/${app.id}/settings`}
                      class={route === `/app/${app.id}/settings` ? 'active' : ''}
                      onClick={(e) => { e.preventDefault(); navigate(`/app/${app.id}/settings`); openPageView('view:app-settings'); }}
                    >
                      <NavIcon name="settings" /> Settings
                    </a>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {hasUnlinked && (
          <div>
            <a
              href="#/app/__unlinked__/tickets"
              class={`sidebar-app-item ${selAppId === '__unlinked__' ? 'active' : ''}`}
              onClick={(e) => { e.preventDefault(); navigate('/app/__unlinked__/tickets'); }}
              title={collapsed ? 'Unlinked' : undefined}
            >
              <span class="nav-icon"><NavIcon name="link" /></span>
              <span class="nav-label">Unlinked</span>
              {!collapsed && unlinkedCount.value > 0 && <span class="sidebar-count">{unlinkedCount.value}</span>}
            </a>
            {selAppId === '__unlinked__' && !collapsed && (
              <div class="sidebar-subnav">
                <a
                  href="#/app/__unlinked__/tickets"
                  class={route.startsWith('/app/__unlinked__/tickets') || route.startsWith('/app/__unlinked__/feedback') ? 'active' : ''}
                  onClick={(e) => { e.preventDefault(); navigate('/app/__unlinked__/tickets'); }}
                >
                  <NavIcon name="tickets" /> Tickets
                </a>
              </div>
            )}
          </div>
        )}

        {!collapsed && liveSites.value.length > 0 && (
          <>
            <div class="sidebar-divider" />
            <div class="sidebar-section-header">Sites</div>
            {liveSites.value.map((site) => (
              <div key={site.origin} class="sidebar-site-item" title={site.origin}>
                <span class="nav-icon"><NavIcon name="live" /></span>
                <span class="nav-label">{site.hostname}</span>
                <span class="sidebar-count">{site.count}</span>
              </div>
            ))}
          </>
        )}

        <div class="sidebar-divider" />

        {!collapsed && (
          <div class="sidebar-section-header">Settings</div>
        )}
        {settingsItems.filter((item) => !item.adminOnly || isAdminUser.value).map((item) => {
          const key = item.path.replace('/settings/', '');
          return (
            <a
              key={item.path}
              href={`#${item.path}`}
              class={`sidebar-app-item ${route === item.path ? 'active' : ''}`}
              onClick={(e) => { e.preventDefault(); openSettingsPanel(key); }}
              title={collapsed ? item.label : undefined}
            >
              <span class="nav-icon"><NavIcon name={item.icon} /></span>
              <span class="nav-label">{item.label}</span>
            </a>
          );
        })}
        <a
          href="#"
          class="sidebar-app-item"
          onClick={(e) => {
            e.preventDefault();
            clearToken();
            navigate('/login');
          }}
          title={collapsed ? 'Logout' : undefined}
        >
          <span class="nav-icon"><NavIcon name="logout" /></span>
          <span class="nav-label">Logout</span>
        </a>
      </nav>
    </div>
  );
}
