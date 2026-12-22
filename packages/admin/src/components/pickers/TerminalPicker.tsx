import { useState, useEffect, useRef } from 'preact/hooks';
import { allSessions, paneMruHistory, spawnTerminal, setTerminalCompanionAndOpen, setTerminalCompanion, togglePanelCompanion, loadAllSessions, openSession, openIsolateCompanion, openUrlCompanion } from '../../lib/sessions.js';
import { selectedAppId, applications, appLabel } from '../../lib/state.js';
import { builtinAppName } from '../../lib/setup-app.js';
import { getIsolateNames, getIsolateEntry } from '../../lib/isolate.js';
import { cachedTargets, ensureTargetsLoaded, refreshTargets } from '../dispatch/DispatchTargetSelect.js';
import { api } from '../../lib/api.js';
import { addTabToLeaf, focusedLeafId, resetLayout, findLeafWithTab } from '../../lib/pane-tree.js';
import { cosResetPopoutTree, cosActiveThread } from '../../lib/cos-popout-tree.js';
import { reclampAllPanelsToViewport } from '../../lib/popout-state.js';

export type TerminalPickerMode =
  | { kind: 'companion'; sessionId: string; panelId?: string }
  | { kind: 'new' }
  | { kind: 'claude' }
  | { kind: 'url' };

interface Props {
  mode: TerminalPickerMode;
  onClose: () => void;
}

interface PickerItem {
  id: string;
  category: string;
  icon: string;
  title: string;
  subtitle?: string;
  action: () => Promise<void> | void;
  disabled?: boolean;
}

function looksLikeUrl(s: string): boolean {
  return /^https?:\/\//i.test(s.trim());
}

const COLLAPSED_STORAGE_KEY = 'pw-picker-collapsed';

function loadCollapsedState(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function saveCollapsedState(state: Record<string, boolean>) {
  localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(state));
}

export function TerminalPicker({ mode, onClose }: Props) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [internalUrlMode, setInternalUrlMode] = useState(false);
  const [collapsedCats, setCollapsedCats] = useState<Record<string, boolean>>(() => {
    const saved = loadCollapsedState();
    // Default: everything collapsed except "Layout"
    // Only use saved state for categories that have been explicitly toggled
    return saved;
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const isUrlMode = mode.kind === 'url' || internalUrlMode;

  function isCatCollapsed(cat: string): boolean {
    if (collapsedCats[cat] !== undefined) return collapsedCats[cat];
    // Default: everything collapsed except "Layout"
    return cat !== 'Layout';
  }

  function toggleCategory(cat: string) {
    setCollapsedCats(prev => {
      const next = { ...prev, [cat]: !isCatCollapsed(cat) };
      saveCollapsedState(next);
      return next;
    });
  }

  useEffect(() => {
    inputRef.current?.focus();
  }, [internalUrlMode]);

  useEffect(() => {
    function onDocKey(e: KeyboardEvent) {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    }
    document.addEventListener('keydown', onDocKey);
    return () => document.removeEventListener('keydown', onDocKey);
  }, []);

  useEffect(() => {
    if (isUrlMode) return;
    refreshTargets();
  }, []);

  const parentSessionId = mode.kind === 'companion' ? mode.sessionId : null;
  const panelId = mode.kind === 'companion' ? mode.panelId : undefined;
  const appId = selectedAppId.value;

  const isClaudeMode = mode.kind === 'claude';

  /** Open the companion split pane immediately (with whatever is in the companion map) */
  function openCompanionPane(termSessionId: string) {
    if (!parentSessionId) return;
    setTerminalCompanion(parentSessionId, termSessionId);
    if (panelId) {
      togglePanelCompanion(panelId, parentSessionId, 'terminal');
    } else {
      setTerminalCompanionAndOpen(parentSessionId, termSessionId);
    }
  }

  async function pickNew(launcherId?: string, harnessConfigId?: string) {
    onClose();
    const isCompanion = !!parentSessionId;
    if (isCompanion) openCompanionPane('__loading__');
    const newId = await spawnTerminal(appId, launcherId, harnessConfigId, isClaudeMode ? 'interactive-require' : undefined, isCompanion);
    if (newId && parentSessionId) {
      await loadAllSessions();
      setTerminalCompanion(parentSessionId, newId);
    }
  }

  async function pickExisting(termSessionId: string) {
    onClose();
    if (parentSessionId) {
      openCompanionPane(termSessionId);
    } else {
      openSession(termSessionId);
    }
  }

  function submitUrl(url: string) {
    const trimmed = url.trim();
    if (trimmed) {
      openUrlCompanion(trimmed);
      onClose();
    }
  }

  // URL mode: simple input for entering a URL
  if (isUrlMode) {
    return (
      <div class="spotlight-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
        <div class="spotlight-container">
          <div class="spotlight-input-row">
            <span class="spotlight-search-icon">{'\u{1F310}'}</span>
            <input
              ref={inputRef}
              type="text"
              class="spotlight-input"
              placeholder="Enter URL to open in iframe..."
              value={query}
              onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') { e.preventDefault(); onClose(); }
                else if (e.key === 'Enter') { e.preventDefault(); submitUrl(query); }
              }}
            />
            <kbd class="spotlight-esc" onClick={onClose}>esc</kbd>
          </div>
          {query.trim() && (
            <div class="spotlight-results" ref={listRef}>
              <div class="spotlight-category">Open</div>
              <div
                class="spotlight-result selected"
                onClick={() => submitUrl(query)}
              >
                <span class="spotlight-result-icon">{'\u{1F310}'}</span>
                <div class="spotlight-result-text">
                  <span class="spotlight-result-title">Open in iframe</span>
                  <span class="spotlight-result-subtitle">{query.trim()}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Build items
  const items: PickerItem[] = [];
  const targets = cachedTargets.value;
  const machines = targets.filter(t => !t.isHarness && !t.isSprite);
  const harnesses = targets.filter(t => t.isHarness);
  const sprites = targets.filter(t => t.isSprite);
  const sessions = allSessions.value;
  const existingTerminals = sessions.filter(
    (s) => s.permissionProfile === 'plain' && s.id !== parentSessionId && s.status !== 'failed'
  );

  // 1. New session (always first)
  items.push({
    id: '__new_local__',
    category: 'New',
    icon: isClaudeMode ? '\u{1F916}' : '\u{1F4BB}',
    title: isClaudeMode ? 'New Claude session' : 'New terminal',
    subtitle: 'Local',
    action: () => pickNew(),
  });

  // 2. Remote machines
  for (const t of machines) {
    items.push({
      id: `machine:${t.launcherId}`,
      category: 'Remote Machines',
      icon: '\u{1F5A5}\uFE0F',
      title: t.machineName || t.name,
      subtitle: t.online
        ? `${t.activeSessions}/${t.maxSessions} sessions`
        : 'offline',
      action: t.online ? () => pickNew(t.launcherId) : () => {},
      disabled: !t.online,
    });
  }

  // 3. Harnesses
  for (const t of harnesses) {
    items.push({
      id: `harness:${t.harnessConfigId || t.launcherId}`,
      category: 'Harnesses',
      icon: '\u{1F9EA}',
      title: t.name,
      subtitle: t.online
        ? `${t.activeSessions}/${t.maxSessions} sessions`
        : 'offline',
      action: t.online ? () => pickNew(t.launcherId, t.harnessConfigId || undefined) : () => {},
      disabled: !t.online,
    });
  }

  // 4. Sprites
  for (const t of sprites) {
    items.push({
      id: `sprite:${t.spriteConfigId || t.launcherId}`,
      category: 'Sprites',
      icon: '\u{2601}\uFE0F',
      title: t.name,
      subtitle: t.online
        ? `${t.hostname} \u00b7 ${t.activeSessions}/${t.maxSessions} sessions`
        : `${t.hostname} \u00b7 offline`,
      action: t.online ? () => pickNew(t.launcherId) : () => {},
      disabled: !t.online,
    });
  }

  // 5. Recent — terminals from MRU that are still alive
  {
    const mru = paneMruHistory.value;
    const aliveIds = new Set(existingTerminals.map(s => s.id));
    const recentIds: string[] = [];
    for (const entry of mru) {
      if (entry.type === 'tab' && aliveIds.has(entry.sessionId) && recentIds.length < 5) {
        recentIds.push(entry.sessionId);
      }
    }
    for (const rid of recentIds) {
      const s = sessions.find(x => x.id === rid);
      if (!s) continue;
      const label = s.title || s.feedbackTitle || (s.paneCommand
        ? `${s.paneCommand}:${s.panePath || ''}`
        : (s.paneTitle || `pw-${s.id.slice(-6)}`));
      items.push({
        id: `recent:${rid}`,
        category: 'Recent',
        icon: '\u{1F552}',
        title: label,
        subtitle: s.id.slice(-8),
        action: () => pickExisting(rid),
      });
    }
  }

  // 6. Open terminals (excludes parent in companion mode)
  {
    const recentSet = new Set(items.filter(i => i.category === 'Recent').map(i => i.id.replace('recent:', '')));
    for (const s of existingTerminals) {
      if (recentSet.has(s.id)) continue;
      const label = s.title || s.feedbackTitle || (s.paneCommand
        ? `${s.paneCommand}:${s.panePath || ''}`
        : (s.paneTitle || `pw-${s.id.slice(-6)}`));
      items.push({
        id: `open:${s.id}`,
        category: 'Open Terminals',
        icon: '\u{1F4BB}',
        title: label,
        subtitle: s.id.slice(-8),
        action: () => pickExisting(s.id),
      });
    }
  }

  // 7. Isolated components
  for (const name of getIsolateNames()) {
    const entry = getIsolateEntry(name);
    items.push({
      id: `isolate:${name}`,
      category: 'Isolated Components',
      icon: '\u{1F9CA}',
      title: entry?.label || name,
      subtitle: 'Component isolation',
      action: () => { openIsolateCompanion(name); onClose(); },
    });
  }

  // 8. View tabs (sidebar views)
  const viewItems: { id: string; label: string; icon: string }[] = [
    { id: 'view:feedback', label: 'Tickets', icon: '\u{1F4AC}' },
    { id: 'view:sessions-page', label: 'Sessions Page', icon: '\u{1F4CB}' },
    { id: 'view:live', label: 'Live Connections', icon: '\u{1F4E1}' },
    { id: 'view:flatter', label: 'Flatter', icon: '\u{1F3A8}' },
    { id: 'view:page', label: 'Page (Router)', icon: '\u{1F4C4}' },
    { id: 'view:nav', label: 'Sidebar Nav', icon: '\u{1F4CB}' },
    { id: 'view:sessions-list', label: 'Sessions List', icon: '\u{26A1}' },
    { id: 'view:terminals', label: 'Terminals', icon: '\u{1F5A5}\uFE0F' },
    { id: 'view:files', label: 'Files', icon: '\u{1F4C2}' },
  ];
  // Add per-app file/git views
  for (const app of applications.value) {
    viewItems.push({ id: `view:feedback:app:${app.id}`, label: `Tickets: ${appLabel(app)}`, icon: '\u{1F4AC}' });
    viewItems.push({ id: `view:files:${app.id}`, label: `Files: ${appLabel(app)}`, icon: '\u{1F4C2}' });
    viewItems.push({ id: `view:git:${app.id}`, label: `Git: ${appLabel(app)}`, icon: '\u{1F500}' });
  }
  {
    const seenMachineIds = new Set<string>();
    for (const t of machines) {
      if (!t.machineId || seenMachineIds.has(t.machineId)) continue;
      seenMachineIds.add(t.machineId);
      viewItems.push({
        id: `view:sessions-list:machine:${t.machineId}`,
        label: `Sessions: ${t.machineName || t.name}`,
        icon: '\u{1F5A5}\uFE0F',
      });
      const appIds = new Set(
        sessions
          .filter((s: any) => s.status !== 'deleted' && s.machineId === t.machineId && s.appId)
          .map((s: any) => s.appId as string),
      );
      for (const appId of appIds) {
        const app = applications.value.find((a: any) => a.id === appId);
        viewItems.push({
          id: `view:sessions-list:machine:${t.machineId}:app:${appId}`,
          label: `Sessions: ${t.machineName || t.name} / ${appLabel(app) || builtinAppName(appId) || appId.slice(-8)}`,
          icon: '\u{1F5A5}\uFE0F',
        });
      }
    }
  }
  for (const vi of viewItems) {
    const alreadyOpen = !!findLeafWithTab(vi.id);
    items.push({
      id: `view:${vi.id}`,
      category: 'Views',
      icon: vi.icon,
      title: vi.label,
      subtitle: alreadyOpen ? 'Already open — will focus' : 'Add to current pane',
      action: () => {
        const leafId = focusedLeafId.value;
        if (leafId) addTabToLeaf(leafId, vi.id, true);
        onClose();
      },
    });
  }

  // 9. Layout management
  items.push({
    id: '__reset_layout__',
    category: 'Layout',
    icon: '\u{1F504}',
    title: 'Reset Layout',
    subtitle: 'Restore default sidebar, nav, sessions, and CoS chat',
    action: () => {
      resetLayout();
      cosResetPopoutTree();
      reclampAllPanelsToViewport();
      cosActiveThread.value = null;
      onClose();
    },
  });

  // 10. Open URL iframe
  items.push({
    id: '__open_url__',
    category: 'Iframe',
    icon: '\u{1F310}',
    title: 'Open URL...',
    subtitle: 'Load any URL in an iframe tab',
    action: () => { setQuery(''); setInternalUrlMode(true); },
  });

  // Filter by query
  const lower = query.toLowerCase();
  const filtered = lower
    ? items.filter(i => i.title.toLowerCase().includes(lower) || (i.subtitle?.toLowerCase().includes(lower)))
    : items;

  // If query looks like a URL, prepend an "Open in iframe" result
  const queryIsUrl = looksLikeUrl(query);
  const urlItem: PickerItem | null = queryIsUrl ? {
    id: '__url_query__',
    category: 'Iframe',
    icon: '\u{1F310}',
    title: 'Open in iframe',
    subtitle: query.trim(),
    action: () => submitUrl(query),
  } : null;

  // Group by category
  const grouped: [string, PickerItem[]][] = [];
  if (urlItem) grouped.push(['Iframe', [urlItem]]);
  const categoryOrder = ['Layout', 'Views', 'New', 'Remote Machines', 'Harnesses', 'Sprites', 'Recent', 'Open Terminals', 'Isolated Components', 'Iframe'];
  for (const cat of categoryOrder) {
    if (cat === 'Iframe' && urlItem) continue;
    const catItems = filtered.filter(i => i.category === cat);
    if (catItems.length > 0) grouped.push([cat, catItems]);
  }

  // Flat list for keyboard nav — only includes items from expanded categories (when not searching)
  const flatFiltered = lower
    ? grouped.flatMap(([, items]) => items)
    : grouped.flatMap(([cat, items]) => isCatCollapsed(cat) ? [] : items);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const el = list.querySelector('.spotlight-result.selected') as HTMLElement;
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(i + 1, flatFiltered.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (flatFiltered[selectedIndex]) {
        flatFiltered[selectedIndex].action();
      }
    }
  }

  return (
    <div class="spotlight-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="spotlight-container">
        <div class="spotlight-input-row">
          <span class="spotlight-search-icon">{'\u{1F50D}'}</span>
          <input
            ref={inputRef}
            type="text"
            class="spotlight-input"
            placeholder={mode.kind === 'companion' ? 'Pick a terminal companion...' : isClaudeMode ? 'Start a Claude session...' : 'Open a terminal or paste a URL...'}
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            onKeyDown={handleKeyDown}
          />
          <kbd class="spotlight-esc" onClick={onClose}>esc</kbd>
        </div>
        {flatFiltered.length > 0 && (
          <div class="spotlight-results" ref={listRef}>
            {grouped.map(([category, catItems]) => {
              const collapsed = !lower && isCatCollapsed(category);
              return (
                <div key={category}>
                  <div
                    class="spotlight-category"
                    style={!lower ? 'cursor:pointer;user-select:none;display:flex;align-items:center;gap:4px' : undefined}
                    onClick={!lower ? () => toggleCategory(category) : undefined}
                  >
                    {!lower && (
                      <span style={`display:inline-block;font-size:10px;transition:transform 0.15s;transform:rotate(${collapsed ? '0deg' : '90deg'})`}>{'\u25B6'}</span>
                    )}
                    {category}
                    {collapsed && <span style="margin-left:4px;color:var(--pw-text-muted);font-size:11px">({catItems.length})</span>}
                  </div>
                  {!collapsed && catItems.map((item) => {
                    const globalIdx = flatFiltered.indexOf(item);
                    return (
                      <div
                        key={item.id}
                        class={`spotlight-result ${globalIdx === selectedIndex ? 'selected' : ''}`}
                        style={item.disabled ? 'opacity:0.5;cursor:default' : undefined}
                        onClick={() => item.action()}
                        onMouseEnter={() => setSelectedIndex(globalIdx)}
                      >
                        <span class="spotlight-result-icon">{item.icon}</span>
                        <div class="spotlight-result-text">
                          <span class="spotlight-result-title">
                            {item.title}
                            {item.disabled && <span style="margin-left:6px;color:var(--pw-text-muted);font-size:11px">(offline)</span>}
                          </span>
                          {item.subtitle && <span class="spotlight-result-subtitle">{item.subtitle}</span>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}
        {query && flatFiltered.length === 0 && (
          <div class="spotlight-empty">No matching terminals</div>
        )}
      </div>
    </div>
  );
}
