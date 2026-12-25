import { useState } from 'preact/hooks';
import { MessageRenderer } from './MessageRenderer.js';
import { groupMessages, AssistantGroupHeader } from './StructuredView.js';
import { subagentCounts, subagentTask } from '../../lib/conversation.js';
import type { ParsedMessage } from '../../lib/output-parser.js';

interface Props {
  agentId: string;
  messages: ParsedMessage[];
  // Optional Task tool input from the parent that spawned this subagent —
  // used for the header label so users see *what* the subagent was sent to do
  // before expanding it.
  taskInput?: Record<string, unknown>;
  defaultOpen?: boolean;
}

function summarize(taskInput?: Record<string, unknown>): string | null {
  if (!taskInput) return null;
  const description = typeof taskInput.description === 'string' ? taskInput.description : null;
  const subagentType = typeof taskInput.subagent_type === 'string' ? taskInput.subagent_type : null;
  if (description && subagentType) return `${subagentType}: ${description}`;
  return description || subagentType || null;
}

export function SubagentBlock({ agentId, messages, taskInput, defaultOpen = false }: Props) {
  const [open, setOpen] = useState(defaultOpen);
  const summary = summarize(taskInput);
  const task = subagentTask(messages);
  const shortId = agentId.slice(0, 8);

  const excerpts = messages.filter((m) => m.excerpt);
  const groups = open ? groupMessages(messages.filter((m) => !m.excerpt)) : [];

  return (
    <div class={`sm-subagent-block${open ? ' sm-subagent-open' : ''}`}>
      <button
        type="button"
        class="sm-subagent-header"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span class="sm-subagent-caret">{open ? '▾' : '▸'}</span>
        <span class="sm-subagent-icon">{'\u{1F916}'}</span>
        <span class="sm-subagent-label">Subagent</span>
        {summary && <span class="sm-subagent-summary" title={summary}>{summary}</span>}
        <span class="sm-subagent-meta">
          {subagentCounts(messages)}
          {' · '}{shortId}
        </span>
        {task && <span class="sm-subagent-task" title={task}>{task}</span>}
      </button>
      {open && (
        <div class="sm-subagent-body">
          {excerpts.length > 0 && (
            <div class="sm-group">
              {excerpts.map((msg, idx) => (
                <MessageRenderer key={msg.id} message={msg} messages={excerpts} index={idx} />
              ))}
              <div class="sm-subagent-gap">Part of this transcript is not loaded</div>
            </div>
          )}
          {groups.map((group) => (
            <div key={group.id} class={`sm-group sm-group-${group.role}`}>
              {group.role === 'assistant_group' && (
                <AssistantGroupHeader messages={group.messages} />
              )}
              {group.messages.map((msg, idx) => (
                <MessageRenderer
                  key={msg.id}
                  message={msg}
                  messages={group.messages}
                  index={idx}
                />
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Subagents with no visible spawning call to sit under, behind one expander. */
export function SubagentGroup({ agentIds, subagents }: {
  agentIds: string[];
  subagents: Map<string, ParsedMessage[]>;
}) {
  const [open, setOpen] = useState(false);
  if (agentIds.length === 0) return null;
  return (
    <div class="sm-subagent-orphans">
      <button
        type="button"
        class="sm-subagent-header"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span class="sm-subagent-caret">{open ? '▾' : '▸'}</span>
        <span class="sm-subagent-icon">{'\u{1F916}'}</span>
        <span class="sm-subagent-label">Subagents</span>
        <span class="sm-subagent-meta">{agentIds.length}</span>
      </button>
      {open && agentIds.map((agentId) => (
        <SubagentBlock key={agentId} agentId={agentId} messages={subagents.get(agentId) || []} />
      ))}
    </div>
  );
}
