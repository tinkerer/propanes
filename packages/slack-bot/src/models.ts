/** Model catalog is configurable so providers and model names need no parser changes. */
import type { Runtime } from './options';

export interface ModelOption {
  provider: string;
  runtime: Runtime;
  id: string;
  label: string;
  aliases?: string[];
}

export function modelCatalog(json?: string): ModelOption[] {
  if (!json) return [];
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value) || !value.length || value.some((m) => !m ||
    typeof m.provider !== 'string' || !m.provider.trim() ||
    !['claude', 'codex'].includes(m.runtime) ||
    typeof m.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}(?:\[[a-zA-Z0-9._-]{1,32}\])?$/.test(m.id) ||
    typeof m.label !== 'string' || !m.label.trim() ||
    (m.aliases !== undefined && (!Array.isArray(m.aliases) || m.aliases.some((a: unknown) => typeof a !== 'string' || !a.trim()))))) {
    throw new Error('AMIROBOT_MODELS_JSON must be a non-empty array of provider, runtime, id, label and optional aliases.');
  }
  const models = value as ModelOption[];
  // Dispatch chooses a default by runtime; keep that mapping unambiguous.
  for (const model of models) {
    if (models.some((other) => other.runtime === model.runtime && other.provider !== model.provider)) {
      throw new Error('Each model runtime must map to one provider.');
    }
  }
  return models;
}

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
export function matchModels(models: ModelOption[], query: string): ModelOption[] {
  const q = normalize(query);
  if (!q) return [];
  const names = (m: ModelOption) => [m.id, m.label, ...(m.aliases ?? [])].map(normalize);
  const exact = models.filter((m) => names(m).includes(q));
  if (exact.length) return exact;
  const partial = models.filter((m) => names(m).some((n) => n.includes(q)) || normalize(`${m.provider} ${m.label}`).includes(q));
  if (partial.length) return partial;
  // Words in any order: `astra 6.3` finds GPT-6.3-Astra. Each query word must
  // start a word of the model's names; a number matches itself or its minor
  // versions (6 → 6.3) but not 6.30 → 6.3 or 6 → 63.
  const words = tokens(query);
  return models.filter((m) => {
    const own = [m.id, m.label, m.provider, ...(m.aliases ?? [])].flatMap(tokens);
    return words.every((w) => own.some((o) => /^\d/.test(w) ? o === w || o.startsWith(`${w}.`) : o.startsWith(w)));
  });
}

const tokens = (s: string) => s.toLowerCase().match(/[a-z]+|\d+(?:\.\d+)*/g) ?? [];
