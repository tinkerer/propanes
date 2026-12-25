import { parseTaskNotifications, type TaskNotification } from './task-notification.js';

export type MessageRole = 'assistant' | 'tool_use' | 'tool_result' | 'user_input' | 'system' | 'thinking';

export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface ParsedMessage {
  id: string;
  role: MessageRole;
  timestamp: number;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  content: string;
  isError?: boolean;
  model?: string;
  usage?: TokenUsage;
  // Set when this message originated from a subagent JSONL (the server tags
  // each line with `_subagentId` before merging).
  subagentId?: string;
  // For tool_use: the Anthropic tool_use id (toolu_…). Used to link Task
  // calls in the main flow to their subagent's transcript via tool_result.
  toolUseId?: string;
  // For tool_result: the tool_use id this result is for, plus the agentId
  // extracted from `toolUseResult.agentId` when the parent tool was Task.
  toolUseResultId?: string;
  subagentLink?: string;
  // An opening text the server sent on its own because the snapshot skipped
  // the start of this subagent's transcript; messages after it are missing.
  excerpt?: boolean;
  // For system messages carrying a background-task notification; `content`
  // holds its one-line title.
  taskNotification?: TaskNotification;
}

// IDs are issued per-parser-instance, not from a module-level counter. The
// transcript stream re-creates a fresh parser on every poll and feeds the
// entire JSONL again, so a shared counter would assign a different ID to
// the same line each round (msg-1 → msg-101 → msg-201). React would then
// see all keys change, unmount every group + tool chip, and reset their
// `useState` (expanded / collapsed). Per-instance counters mean the same
// ordinal position in the JSONL always yields the same ID — keys stay
// stable across polls so component state survives.

// Flatten an Anthropic content block (inside a tool_result's array content) to
// a renderable string. Image blocks must be emitted as `data:<mime>;base64,...`
// so MessageRenderer.extractImageUrls picks them up — without this, the parser
// would `JSON.stringify` the whole block and the 200KB base64 payload would
// render as an unreadable wall of text (and lock up mobile Safari).
// Redacted images (server-elided for mobile) carry a `_redacted.url` that
// points at the jsonl-image endpoint — emit it so MessageRenderer lazy-loads
// the image via <img src>. Only legacy lines without a url fall back to the
// short text placeholder.
function formatInnerContentBlock(c: any): string {
  if (typeof c === 'string') return c;
  if (!c || typeof c !== 'object') return String(c ?? '');
  if (typeof c.text === 'string') return c.text;
  if (c.type === 'image' && c.source?.type === 'base64') {
    const mime = c.source.media_type || 'image/png';
    const data = typeof c.source.data === 'string' ? c.source.data : '';
    if (!data) {
      if (typeof c._redacted?.url === 'string') return c._redacted.url;
      const size = c._redacted?.originalSize;
      return size ? `[image elided: ${mime}, ${size.toLocaleString()} bytes]` : `[image: ${mime}]`;
    }
    return `data:${mime};base64,${data}`;
  }
  return JSON.stringify(c);
}

function stripAnsi(s: string): string {
  let cleaned = s
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\x1b\(B/g, '')
    .replace(/\x1b\[[\?]?[0-9;]*[hlm]/g, '');
  // Handle \r (carriage return) — keep only the last segment per line
  // This handles Claude CLI status line overwrites
  cleaned = cleaned.split('\n').map(line => {
    if (line.includes('\r')) {
      const parts = line.split('\r');
      return parts[parts.length - 1];
    }
    return line;
  }).join('\n');
  return cleaned;
}

// Parses structured JSON output from `claude --output-format stream-json`
export class JsonOutputParser {
  private buffer = '';
  private messages: ParsedMessage[] = [];
  private currentModel = '';
  private currentUsage: TokenUsage = {};
  private idCounter = 0;
  private genId(): string { return `msg-${++this.idCounter}`; }

  // Track in-progress streaming blocks by index
  private activeBlocks: Map<number, { id: string; type: string; toolName?: string; toolUseId?: string; textAccum: string; jsonAccum: string; thinkingAccum: string }> = new Map();

  feed(chunk: string): ParsedMessage[] {
    this.buffer += chunk;
    const newMessages: ParsedMessage[] = [];

    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const obj = JSON.parse(trimmed);
        const msgs = this.parseJsonEvent(obj);
        for (const msg of msgs) {
          this.messages.push(msg);
          newMessages.push(msg);
        }
      } catch {
        // not JSON
      }
    }

    return newMessages;
  }

  private parseJsonEvent(obj: any): ParsedMessage[] {
    // Tag every parsed message with its originating subagent (if any). The
    // server prepends `_subagentId` to lines from agent-<id>.jsonl files in
    // the merged stream; subagent JSONLs themselves carry `agentId` per line.
    const subagentId: string | undefined = obj._subagentId || obj.agentId || undefined;
    const msgs = this.parseJsonEventInner(obj);
    // Stamp every returned message with the line's actual ISO timestamp so the
    // UI can show real event times instead of "now". Without this, every
    // message would inherit Date.now() from parse time and historical/replay
    // jsonl would all look like it happened a moment ago.
    const lineTs = tsOf(obj);
    for (const m of msgs) {
      m.timestamp = lineTs;
      if (subagentId) m.subagentId = subagentId;
      if (obj._excerpt) m.excerpt = true;
    }
    return msgs;
  }

  private parseJsonEventInner(obj: any): ParsedMessage[] {
    const type = obj.type;

    // --- CLI stream-json: system message (session metadata) ---
    if (type === 'system') {
      // Compaction lifecycle: a "compacting" status marks the beginning, a
      // compact_boundary marks where the context was actually trimmed. Both
      // are typed system events — surface them so operators can tell why a
      // session's earlier context vanished.
      if (obj.status === 'compacting') {
        return [{ id: this.genId(), role: 'system', timestamp: Date.now(), content: 'Compacting context…' }];
      }
      if (['compact_boundary', 'compaction', 'context_compaction', 'summary'].includes(obj.subtype)) {
        // Transcript JSONL uses camelCase while stream-json and older Claude
        // builds have emitted snake_case. Accept both wire shapes.
        const meta = obj.compactMetadata || obj.compact_metadata || {};
        const parts = ['Context compacted'];
        if (meta.trigger) parts.push(`Trigger: ${meta.trigger}`);
        const preTokens = meta.preTokens ?? meta.pre_tokens;
        const postTokens = meta.postTokens ?? meta.post_tokens;
        if (typeof preTokens === 'number') parts.push(`Before: ${preTokens.toLocaleString()} tokens`);
        if (typeof postTokens === 'number') parts.push(`After: ${postTokens.toLocaleString()} tokens`);
        return [{ id: this.genId(), role: 'system', timestamp: Date.now(), content: parts.join(' | ') }];
      }
      if (obj.model) this.currentModel = obj.model;
      const parts: string[] = [];
      if (obj.model) parts.push(`Model: ${obj.model}`);
      if (obj.session_id) parts.push(`Session: ${obj.session_id}`);
      if (obj.tools?.length) parts.push(`Tools: ${obj.tools.length}`);
      if (parts.length > 0) {
        return [{ id: this.genId(), role: 'system', timestamp: Date.now(), content: parts.join(' | '), model: obj.model }];
      }
      return [];
    }

    // --- CLI stream-json: user message ---
    if (type === 'user') {
      // Transcript JSONLs persist the post-compaction summary as a user
      // message flagged isCompactSummary. It's harness-generated, not
      // operator input — render as a system line, not a "You" bubble.
      if (obj.isCompactSummary) {
        const summaryText = typeof obj.message?.content === 'string'
          ? obj.message.content
          : Array.isArray(obj.message?.content)
            ? obj.message.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n')
            : '';
        return [{ id: this.genId(), role: 'system', timestamp: Date.now(), content: `Context compacted — summary:\n${summaryText}` }];
      }
      const results: ParsedMessage[] = [];
      const content = obj.message?.content;
      // For Task tool_results the agentId of the spawned subagent lives on
      // the outer event's toolUseResult — capture it so the renderer can
      // attach the subagent's transcript inline at this Task call.
      const subagentLink: string | undefined = obj.toolUseResult?.agentId || undefined;
      // isMeta envelopes are written by the harness (image-read dimensions,
      // skill bodies, caveats), never typed by the operator. Task
      // notifications usually lack isMeta but say so in origin.kind.
      const originKind: string | undefined = obj.origin?.kind;
      const harness = !!obj.isMeta || originKind === 'task-notification';
      const pushText = (text: string, isSystem: boolean) => {
        const notifications = originKind === 'human' ? [] : parseTaskNotifications(text, isSystem);
        for (const n of notifications) {
          results.push({ id: this.genId(), role: 'system', timestamp: Date.now(), content: n.title, taskNotification: n });
        }
        if (notifications.length === 0) {
          results.push({ id: this.genId(), role: isSystem ? 'system' : 'user_input', timestamp: Date.now(), content: text });
        }
      };
      if (typeof content === 'string') {
        if (content) pushText(content, harness);
      } else if (Array.isArray(content)) {
        // Classify tool results before human input: a user envelope that
        // carries tool_result blocks is the harness returning tool output,
        // not the operator typing. Any text blocks riding along in the same
        // envelope (system-reminders, injected context) must therefore not
        // be emitted as user_input — they'd render as a "You" bubble the
        // operator never wrote. Surface them as system lines instead.
        const hasToolResult = content.some((b: any) => b.type === 'tool_result');
        const text = content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');
        // Text beside a tool_result may mix reminders with notifications, so
        // only split it when the envelope itself is a notification.
        if (text && hasToolResult && !harness) {
          results.push({ id: this.genId(), role: 'system', timestamp: Date.now(), content: text });
        } else if (text) {
          pushText(text, harness);
        }
        for (const block of content) {
          if (block.type === 'tool_result') {
            const rc = typeof block.content === 'string' ? block.content
              : Array.isArray(block.content) ? block.content.map(formatInnerContentBlock).join('\n')
              : JSON.stringify(block.content);
            results.push({
              id: this.genId(), role: 'tool_result', timestamp: Date.now(),
              content: rc, isError: block.is_error || false,
              toolUseResultId: block.tool_use_id || undefined,
              subagentLink,
            });
          }
        }
      }
      return results;
    }

    // --- API streaming: message_start ---
    if (type === 'message_start' && obj.message) {
      if (obj.message.model) this.currentModel = obj.message.model;
      if (obj.message.usage) {
        this.currentUsage = { ...obj.message.usage };
      }
      return [];
    }

    // --- API streaming: message_delta ---
    if (type === 'message_delta') {
      if (obj.usage) {
        this.currentUsage = {
          ...this.currentUsage,
          output_tokens: obj.usage.output_tokens || this.currentUsage.output_tokens,
        };
      }
      return [];
    }

    // --- CLI stream-json / API: assistant message with complete content blocks ---
    if (type === 'assistant' && obj.message?.content) {
      const results: ParsedMessage[] = [];
      const model = obj.message?.model || this.currentModel;
      const usage = obj.message?.usage || undefined;

      for (const block of obj.message.content) {
        if (block.type === 'text') {
          results.push({ id: this.genId(), role: 'assistant', timestamp: Date.now(), content: block.text, model, usage });
        } else if (block.type === 'tool_use') {
          results.push({
            id: this.genId(), role: 'tool_use', timestamp: Date.now(),
            toolName: block.name, toolInput: block.input,
            content: JSON.stringify(block.input, null, 2), model,
            toolUseId: block.id || undefined,
          });
        } else if (block.type === 'tool_result') {
          const resultContent = typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map(formatInnerContentBlock).join('\n')
              : JSON.stringify(block.content);
          results.push({
            id: this.genId(), role: 'tool_result', timestamp: Date.now(),
            content: resultContent, isError: block.is_error || false,
            toolUseResultId: block.tool_use_id || undefined,
          });
        } else if (block.type === 'thinking') {
          results.push({ id: this.genId(), role: 'thinking', timestamp: Date.now(), content: block.thinking || '', model });
        }
      }
      return results;
    }

    // --- API streaming: content_block_start ---
    if (type === 'content_block_start' && obj.content_block) {
      const block = obj.content_block;
      const idx = obj.index ?? this.activeBlocks.size;
      const id = this.genId();

      if (block.type === 'tool_use') {
        this.activeBlocks.set(idx, { id, type: 'tool_use', toolName: block.name, toolUseId: block.id, textAccum: '', jsonAccum: '', thinkingAccum: '' });
      } else if (block.type === 'text') {
        this.activeBlocks.set(idx, { id, type: 'text', textAccum: '', jsonAccum: '', thinkingAccum: '' });
      } else if (block.type === 'thinking') {
        this.activeBlocks.set(idx, { id, type: 'thinking', textAccum: '', jsonAccum: '', thinkingAccum: '' });
      }
      return [];
    }

    // --- API streaming: content_block_delta ---
    if (type === 'content_block_delta') {
      const idx = obj.index ?? 0;
      const active = this.activeBlocks.get(idx);
      if (!active) return [];

      const delta = obj.delta;
      if (!delta) return [];

      if (delta.type === 'text_delta' && delta.text) {
        active.textAccum += delta.text;
      } else if (delta.type === 'input_json_delta' && delta.partial_json) {
        active.jsonAccum += delta.partial_json;
      } else if (delta.type === 'thinking_delta' && delta.thinking) {
        active.thinkingAccum += delta.thinking;
      }
      return [];
    }

    // --- API streaming: content_block_stop ---
    if (type === 'content_block_stop') {
      const idx = obj.index ?? 0;
      const active = this.activeBlocks.get(idx);
      if (!active) return [];

      this.activeBlocks.delete(idx);
      const model = this.currentModel || undefined;

      if (active.type === 'text' && active.textAccum) {
        return [{
          id: active.id, role: 'assistant', timestamp: Date.now(),
          content: active.textAccum, model,
          usage: Object.keys(this.currentUsage).length > 0 ? { ...this.currentUsage } : undefined,
        }];
      }

      if (active.type === 'tool_use') {
        let toolInput: Record<string, unknown> = {};
        if (active.jsonAccum) {
          try { toolInput = JSON.parse(active.jsonAccum); } catch { /* partial JSON */ }
        }
        return [{
          id: active.id, role: 'tool_use', timestamp: Date.now(),
          toolName: active.toolName, toolInput,
          content: active.jsonAccum || '', model,
          toolUseId: active.toolUseId,
        }];
      }

      if (active.type === 'thinking' && active.thinkingAccum) {
        return [{ id: active.id, role: 'thinking', timestamp: Date.now(), content: active.thinkingAccum, model }];
      }

      return [];
    }

    // --- CLI stream-json / API: result (session end or error) ---
    if (type === 'result') {
      // Session end with metadata
      if (obj.subtype === 'session_end' || obj.duration_ms != null || obj.total_cost_usd != null) {
        const parts: string[] = ['Session complete'];
        if (obj.total_cost_usd != null) parts.push(`Cost: $${obj.total_cost_usd.toFixed(4)}`);
        if (obj.duration_ms != null) parts.push(`Duration: ${(obj.duration_ms / 1000).toFixed(1)}s`);
        if (obj.num_turns != null) parts.push(`Turns: ${obj.num_turns}`);
        if (obj.usage) {
          const u = obj.usage;
          if (u.input_tokens || u.output_tokens) {
            parts.push(`Tokens: ${(u.input_tokens || 0).toLocaleString()}↓ ${(u.output_tokens || 0).toLocaleString()}↑`);
          }
        }
        return [{ id: this.genId(), role: 'system', timestamp: Date.now(), content: parts.join(' | ') }];
      }
      // Error result
      if (obj.subtype === 'error_message' || obj.is_error) {
        return [{ id: this.genId(), role: 'tool_result', timestamp: Date.now(), content: obj.result || obj.error || 'Error', isError: true }];
      }
      if (obj.result) {
        return [{ id: this.genId(), role: 'tool_result', timestamp: Date.now(), content: obj.result }];
      }
    }

    return [];
  }

  getMessages(): ParsedMessage[] {
    return this.messages;
  }
}

type ParserState = 'idle' | 'assistant_text' | 'tool_use' | 'tool_result' | 'thinking' | 'user_input';

const KNOWN_TOOLS = new Set([
  'Bash', 'Edit', 'Write', 'Read', 'Glob', 'Grep', 'TodoWrite', 'Task',
  'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet',
  'WebFetch', 'WebSearch', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode',
  'NotebookEdit', 'Skill',
]);

// Heuristic state-machine parser for interactive terminal output from Claude CLI.
// Detects tool calls (⏺ ToolName), results (⎿), assistant text, thinking blocks, and user input.
export class TerminalOutputParser {
  private messages: ParsedMessage[] = [];
  private state: ParserState = 'idle';
  private accum = '';
  private currentToolName = '';
  private currentToolInput: Record<string, unknown> = {};
  private pendingLines: string[] = [];
  private idCounter = 0;
  private genId(): string { return `msg-${++this.idCounter}`; }

  feed(chunk: string): ParsedMessage[] {
    const clean = stripAnsi(chunk);
    const newMessages: ParsedMessage[] = [];

    // Split into lines, keeping partial last line in pendingLines
    const raw = (this.pendingLines.length > 0 ? this.pendingLines.pop()! : '') + clean;
    const lines = raw.split('\n');
    // Keep last incomplete line
    this.pendingLines = [lines.pop() || ''];

    for (const line of lines) {
      const trimmed = line.trimEnd();
      const msgs = this.processLine(trimmed);
      newMessages.push(...msgs);
    }

    return newMessages;
  }

  private processLine(line: string): ParsedMessage[] {
    const results: ParsedMessage[] = [];

    // Detect tool use: ⏺ ToolName(arg) or ● ToolName
    // Only match known tool names to avoid false positives from status line garble
    const toolMatch = line.match(/^\s*[⏺●]\s+(\w+)(?:\(([^)]*)\))?/);
    if (toolMatch && KNOWN_TOOLS.has(toolMatch[1])) {
      results.push(...this.flush());
      const toolName = toolMatch[1];
      const toolArg = toolMatch[2] || '';
      this.state = 'tool_use';
      this.currentToolName = toolName;
      this.currentToolInput = {};
      this.accum = '';

      if (toolName === 'Bash' && toolArg) {
        this.currentToolInput = { command: toolArg };
      } else if ((toolName === 'Read' || toolName === 'Write' || toolName === 'Edit') && toolArg) {
        this.currentToolInput = { file_path: toolArg };
      } else if ((toolName === 'Glob' || toolName === 'Grep') && toolArg) {
        this.currentToolInput = { pattern: toolArg };
      } else if (toolArg) {
        this.currentToolInput = { args: toolArg };
      }
      return results;
    }

    // ⏺ followed by text that isn't a known tool = assistant text
    const assistantBullet = line.match(/^\s*[⏺●]\s+(.*)/);
    if (assistantBullet && assistantBullet[1].trim()) {
      results.push(...this.flush());
      this.state = 'assistant_text';
      this.accum = assistantBullet[1];
      return results;
    }

    // Detect tool result block: ⎿ ...
    const resultMatch = line.match(/^\s*⎿\s?(.*)/);
    if (resultMatch) {
      // First flush any tool_use that was accumulating params
      if (this.state === 'tool_use') {
        results.push(...this.flushToolUse());
      }
      // If we were already in tool_result, continue accumulating
      if (this.state !== 'tool_result') {
        results.push(...this.flush());
        this.state = 'tool_result';
        this.accum = '';
      }
      this.accum += (this.accum ? '\n' : '') + resultMatch[1];
      return results;
    }

    // Detect thinking marker
    if (/^\s*Thinking\.\.\.\s*$/.test(line) || /^\s*💭/.test(line)) {
      results.push(...this.flush());
      this.state = 'thinking';
      this.accum = '';
      return results;
    }

    // Detect user input marker (❯ or > prefix from Claude CLI)
    if (/^\s*[❯>]\s/.test(line)) {
      results.push(...this.flush());
      const content = line.replace(/^\s*[❯>]\s*/, '');
      if (content.trim()) {
        const msg: ParsedMessage = { id: this.genId(), role: 'user_input', timestamp: Date.now(), content: content.trim() };
        this.messages.push(msg);
        results.push(msg);
      }
      return results;
    }

    // Handle state-specific accumulation
    switch (this.state) {
      case 'tool_use':
        // Lines under a tool use header contain parameters
        // e.g. "  command: ls -la" or "  file_path: /foo/bar"
        {
          const paramMatch = line.match(/^\s{2,}(\w[\w_]*):\s*(.*)/);
          if (paramMatch) {
            const key = paramMatch[1];
            let val: string | boolean | number = paramMatch[2];
            if (val === 'true') val = true;
            else if (val === 'false') val = false;
            this.currentToolInput[key] = val;
          } else if (line.trim()) {
            // Could be a continuation of a multi-line value
            this.accum += (this.accum ? '\n' : '') + line;
          }
        }
        break;

      case 'tool_result':
        // Indented lines under ⎿ are continuation of result
        if (line.match(/^\s{2,}/) || line.trim() === '') {
          this.accum += '\n' + line;
        } else {
          // Non-indented non-empty line means end of result
          results.push(...this.flush());
          // Re-process this line in idle state
          this.state = 'idle';
          results.push(...this.processLine(line));
        }
        break;

      case 'thinking':
        if (line.trim() === '') {
          // Empty line might end thinking block
          results.push(...this.flush());
          this.state = 'idle';
        } else {
          this.accum += (this.accum ? '\n' : '') + line;
        }
        break;

      default:
        // idle or assistant_text
        if (line.trim()) {
          if (this.state !== 'assistant_text') {
            results.push(...this.flush());
            this.state = 'assistant_text';
            this.accum = '';
          }
          this.accum += (this.accum ? '\n' : '') + line;
        } else if (this.state === 'assistant_text' && this.accum) {
          // Empty line: flush assistant text
          results.push(...this.flush());
        }
        break;
    }

    return results;
  }

  private flushToolUse(): ParsedMessage[] {
    if (this.state !== 'tool_use') return [];
    const msg: ParsedMessage = {
      id: this.genId(),
      role: 'tool_use',
      timestamp: Date.now(),
      toolName: this.currentToolName,
      toolInput: { ...this.currentToolInput },
      content: this.accum.trim(),
    };
    this.messages.push(msg);
    this.state = 'idle';
    this.accum = '';
    this.currentToolName = '';
    this.currentToolInput = {};
    return [msg];
  }

  private flush(): ParsedMessage[] {
    const results: ParsedMessage[] = [];

    switch (this.state) {
      case 'tool_use':
        results.push(...this.flushToolUse());
        break;

      case 'tool_result': {
        const content = this.accum.trim();
        if (content) {
          const isError = content.includes('Error') || content.includes('error:') || content.includes('FAILED') || content.includes('Permission denied');
          const msg: ParsedMessage = { id: this.genId(), role: 'tool_result', timestamp: Date.now(), content, isError };
          this.messages.push(msg);
          results.push(msg);
        }
        break;
      }

      case 'assistant_text': {
        const content = this.accum.trim();
        if (content) {
          const msg: ParsedMessage = { id: this.genId(), role: 'assistant', timestamp: Date.now(), content };
          this.messages.push(msg);
          results.push(msg);
        }
        break;
      }

      case 'thinking': {
        const content = this.accum.trim();
        if (content) {
          const msg: ParsedMessage = { id: this.genId(), role: 'thinking', timestamp: Date.now(), content };
          this.messages.push(msg);
          results.push(msg);
        }
        break;
      }
    }

    this.state = 'idle';
    this.accum = '';
    return results;
  }

  getMessages(): ParsedMessage[] {
    return this.messages;
  }
}

export function createOutputParser(permissionProfile: string): JsonOutputParser | TerminalOutputParser {
  // headless-yolo emits a one-shot stream-json pipe and the two stream
  // profiles (headless-stream-yolo / headless-stream-require) emit
  // bidirectional stream-json — parse all three with the JSON parser.
  if (
    permissionProfile === 'headless-yolo'
    || permissionProfile === 'headless-stream-yolo'
    || permissionProfile === 'headless-stream-require'
  ) {
    return new JsonOutputParser();
  }
  return new TerminalOutputParser();
}

// Timestamp of a JSONL line: prefer the line's own ISO timestamp, fall back
// to "now" for live streams that don't stamp events. Shared by the Claude
// parsers here and the Codex classifier in codex-output-parser.ts.
export function tsOf(obj: any): number {
  if (typeof obj.timestamp === 'string') {
    const t = Date.parse(obj.timestamp);
    if (!isNaN(t)) return t;
  }
  return Date.now();
}
