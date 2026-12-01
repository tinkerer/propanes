import { signal } from '@preact/signals';

const prefix = 'pw-session-input-draft:';
const changed = signal(0);
const unsaved = new Map<string, string | null>();

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key.startsWith(prefix)) changed.value++;
  });
}

export function sessionInputDraftKey(sessionId: string, ...scope: string[]): string {
  return prefix + [sessionId, ...scope].map(encodeURIComponent).join(':');
}

export function readSessionInputDraft(key: string): string | null {
  void changed.value;
  if (unsaved.has(key)) return unsaved.get(key) ?? null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function saveSessionInputDraft(key: string, text: string | null): void {
  try {
    if (text === null) localStorage.removeItem(key);
    else localStorage.setItem(key, text);
    unsaved.delete(key);
  } catch {
    unsaved.set(key, text);
  }
  changed.value++;
}

export function clearSubmittedSessionInput(key: string, submitted: string): void {
  if (readSessionInputDraft(key) === submitted) saveSessionInputDraft(key, null);
}
