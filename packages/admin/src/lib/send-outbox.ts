// send-outbox.ts — client-side send outbox for reliable operator→session
// input delivery.
//
// `api.sendKeys` is an HTTP POST: a failure while the request is in flight
// already surfaces as an error in the input bar, and the operator's text is
// preserved for manual retry. The silent-loss hole is the *offline* window —
// input submitted while the tab has no connectivity (mobile backgrounding,
// laptop sleep, network blip) fails and nothing ever resends it.
//
// The outbox handles delivery within the current page:
// - A send attempted while `navigator.onLine === false` is recorded here,
//   un-transmitted. It provably never reached the transport, so resending it
//   on reconnect cannot duplicate — no server-side dedupe is needed.
// - A send that was actually dispatched is marked `transmitted` before the
//   fetch settles. If that fetch then fails, delivery is ambiguous (the
//   request may have reached the PTY), so it is deliberately NOT resent —
//   send-keys types into a live terminal and a duplicate is worse than a
//   drop. The failure surfaces to the operator exactly as before.
// - The queue is bounded. If it fills up, new sends stay in their drafts.
//
// Flush triggers: the browser `online` event and the admin WebSocket
// reconnecting (both signal restored connectivity).

import { signal } from '@preact/signals';
import { api } from './api.js';
import { onAdminWsOpen } from './admin-ws.js';

export interface QueuedSend {
  id: number;
  sessionId: string;
  keys: string;
  enter: boolean;
  transmitted: boolean;
  queued: boolean;
  onDelivered?: () => void;
}

export const MAX_OUTBOX_ENTRIES = 50;

let idCounter = 0;
let entries: QueuedSend[] = [];

/** Offline sends, including those awaiting acknowledgement after reconnect. */
export const queuedSends = signal<ReadonlyArray<QueuedSend>>([]);

/** Per-session delivery failures. The composer retains the full draft. */
export const outboxErrors = signal<Readonly<Record<string, string>>>({});

function setOutboxError(sessionId: string, message: string) {
  outboxErrors.value = { ...outboxErrors.value, [sessionId]: message };
}

export function dismissOutboxError(sessionId: string) {
  if (!(sessionId in outboxErrors.value)) return;
  const { [sessionId]: _dismissed, ...rest } = outboxErrors.value;
  outboxErrors.value = rest;
}

function publish() {
  queuedSends.value = entries.filter((e) => e.queued).map((entry) => ({ ...entry }));
}

function record(sessionId: string, keys: string, enter: boolean, onDelivered?: () => void): QueuedSend {
  const queued = typeof navigator !== 'undefined' && navigator.onLine === false;
  const entry: QueuedSend = { id: ++idCounter, sessionId, keys, enter, queued, transmitted: !queued, onDelivered };
  entries.push(entry);
  publish();
  return entry;
}

function resolve(id: number) {
  entries = entries.filter((e) => e.id !== id);
  publish();
}

export interface SendOutcome {
  ok: boolean;
  /** True when the input was queued for delivery on reconnect (not an error). */
  queued?: boolean;
  error?: string;
}

/**
 * Send keys to a session with offline queueing. A queued send stays in the
 * composer draft until the server acknowledges it, including across reloads.
 */
export async function sendKeysReliable(
  sessionId: string,
  data: { keys: string; enter?: boolean },
  onDelivered?: () => void,
): Promise<SendOutcome> {
  if (entries.some((entry) => entry.sessionId === sessionId)) {
    return { ok: false, error: 'A message is already pending for this session.' };
  }
  if (entries.length >= MAX_OUTBOX_ENTRIES) {
    return { ok: false, error: 'The send queue is full. Try again after pending messages are sent.' };
  }
  const entry = record(sessionId, data.keys, data.enter !== false, onDelivered);
  if (entry.queued) return { ok: false, queued: true };

  // Dispatched: delivery is now ambiguous on failure, so mark transmitted
  // first and never auto-resend (see module header).
  try {
    const result = await api.sendKeys(sessionId, { keys: entry.keys, enter: entry.enter });
    resolve(entry.id);
    if (!result.ok) return { ok: false, error: result.error || 'send-keys failed' };
    entry.onDelivered?.();
    return { ok: true };
  } catch (err: any) {
    resolve(entry.id);
    return { ok: false, error: err?.message || String(err) };
  }
}

/** Cancel a queued (un-transmitted) send, e.g. from a UI badge. */
export function cancelQueuedSend(id: number) {
  entries = entries.filter((e) => e.id !== id || e.transmitted);
  publish();
}

let flushing = false;

/**
 * Flush un-transmitted entries in submit order. Each entry is marked
 * transmitted before dispatch — a flush that fails mid-flight leaves the
 * remaining (still un-transmitted) entries queued for the next trigger,
 * but never re-sends the one that was already handed to the transport.
 */
export async function flushOutbox(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    while (true) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
      const entry = entries.find((item) => !item.transmitted);
      if (!entry) break;
      entry.transmitted = true;
      publish();
      try {
        const result = await api.sendKeys(entry.sessionId, { keys: entry.keys, enter: entry.enter });
        if (!result.ok) {
          setOutboxError(entry.sessionId, `Queued message failed to send. ${result.error || 'send-keys failed'}`);
        } else {
          entry.onDelivered?.();
        }
      } catch (err: any) {
        setOutboxError(entry.sessionId, `Queued message failed to send. ${err?.message || String(err)}`);
      }
      resolve(entry.id);
    }
  } finally {
    flushing = false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { void flushOutbox(); });
  onAdminWsOpen(() => { void flushOutbox(); });
}
