import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// A session resumed as another runtime ("Resume as Codex" on a Claude
// endpoint) must be treated as the runtime it actually launched with: its
// transcript lives in ~/.codex, not ~/.claude, and the structured view only
// appears when the API returns that jsonlPath.
const tempDir = mkdtempSync(join(tmpdir(), 'propanes-session-runtime-test-'));
process.env.DB_PATH = join(tempDir, 'test.db');
process.env.NODE_ENV = 'test';
process.env.HOME = tempDir;

const { runMigrations, sqlite } = await import('../src/db/index.ts');
const { app } = await import('../src/app.ts');
const { mintUserToken } = await import('../src/auth.ts');

runMigrations();

test.after(() => {
  sqlite.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const NOW = '2026-12-09T06:46:00.000Z';
const STARTED = '2026-12-09T06:46:54.682Z';
const CWD = '/srv/project';

test('a codex resume of a claude-endpoint session reports codex and its rollout', async () => {
  const day = join(tempDir, '.codex', 'sessions', '2026', '12', '09');
  mkdirSync(day, { recursive: true });
  const rollout = join(day, 'rollout-2026-12-09T06-46-56-01a2598e-1f32-7150-baea-a5818b145496.jsonl');
  const ts = '2026-12-09T06:46:56.000Z';
  writeFileSync(rollout, JSON.stringify({ type: 'session_meta', timestamp: ts, payload: { cwd: CWD, timestamp: ts } }) + '\n');

  sqlite.prepare(`
    INSERT INTO agent_endpoints (id, name, url, mode, runtime, permission_profile, created_at, updated_at)
    VALUES ('ep-claude', 'claude-yolo', '', 'headless', 'claude', 'headless-stream-yolo', ?, ?)
  `).run(NOW, NOW);
  sqlite.prepare(`
    INSERT INTO agent_sessions (id, agent_endpoint_id, runtime, permission_profile, status, output_bytes, cwd, created_at, started_at)
    VALUES ('sess-resumed-codex', 'ep-claude', 'codex', 'headless-stream-yolo', 'running', 0, ?, ?, ?)
  `).run(CWD, STARTED, STARTED);

  const token = await mintUserToken({ id: 'env-admin', username: 'admin', role: 'admin' });
  const headers = { Authorization: `Bearer ${token}` };

  const list = await app.request('/api/v1/admin/agent-sessions', { headers });
  assert.equal(list.status, 200);
  const rows = (await list.json()) as Array<{ id: string; runtime: string; jsonlPath: string | null }>;
  const row = rows.find((r) => r.id === 'sess-resumed-codex');
  assert.ok(row);
  assert.equal(row.runtime, 'codex');
  assert.equal(row.jsonlPath, rollout);

  const detail = await app.request('/api/v1/admin/agent-sessions/sess-resumed-codex', { headers });
  assert.equal(detail.status, 200);
  const body = (await detail.json()) as { runtime: string };
  assert.equal(body.runtime, 'codex');
});
