// Claude Code reports background work (finished commands, monitor events,
// subagents) by injecting `<task-notification>` blocks into the conversation as
// `type: 'user'` envelopes. The operator never typed them, so they must not
// render as "You" bubbles. Mirrors agent-portal's collapsible notice handling.

export interface TaskNotification {
  /** One-line, entity-decoded summary shown while collapsed. */
  title: string;
  status?: string;
  /** The block's contents with the outer tags stripped. */
  body: string;
}

const BLOCK_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, name: string) => ENTITIES[name]);
}

function xmlField(body: string, field: string): string | undefined {
  const m = body.match(new RegExp(`<${field}>([\\s\\S]*?)</${field}>`));
  return m ? decodeEntities(m[1]).trim() || undefined : undefined;
}

/**
 * Extract the notifications from a user envelope, or [] when the envelope is
 * not a harness notification.
 *
 * `harness` means the envelope itself says a person did not write it
 * (`origin.kind` / `isMeta`); text around the blocks is then the harness's own
 * preamble and is dropped. Without that provenance (older transcripts), only
 * text made up entirely of complete blocks counts, so a prompt that quotes a
 * notification stays the operator's message.
 */
export function parseTaskNotifications(text: string, harness: boolean): TaskNotification[] {
  if (!text.includes('<task-notification>')) return [];
  if (!harness && text.replace(BLOCK_RE, '').trim()) return [];
  return Array.from(text.matchAll(BLOCK_RE), ([, raw]) => {
    const body = raw.trim();
    const status = xmlField(body, 'status');
    return {
      title: xmlField(body, 'summary') ?? `Background task ${status ?? 'updated'}`,
      status,
      body,
    };
  });
}
