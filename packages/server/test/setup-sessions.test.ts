import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tempDir = mkdtempSync(join(tmpdir(), 'propanes-setup-sessions-test-'));
process.env.DB_PATH = join(tempDir, 'test.db');
process.env.NODE_ENV = 'test';

const { runMigrations, sqlite } = await import('../src/db/index.ts');
const { app } = await import('../src/app.ts');
const { mintUserToken } = await import('../src/auth.ts');

runMigrations();

test.after(() => {
  sqlite.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const NOW = '2026-10-23T00:00:00.000Z';
const token = await mintUserToken({ id: 'env-admin', username: 'admin', role: 'admin' });
const headers = { Authorization: `Bearer ${token}` };
const isSetup = (id: string) =>
  (sqlite.prepare('SELECT is_setup FROM feedback_items WHERE id = ?').get(id) as { is_setup: number }).is_setup;

test('upgrading flags existing setup requests once, by their generated title', () => {
  // Rewind to the schema before the column existed, with rows already in it.
  sqlite.exec('ALTER TABLE feedback_items DROP COLUMN is_setup');
  const insert = sqlite.prepare(
    `INSERT INTO feedback_items (id, type, status, title, created_at, updated_at) VALUES (?, ?, 'dispatched', ?, ?, ?)`,
  );
  insert.run('fb-onboard', 'request', '[Onboard] add a storefront', NOW, NOW);
  insert.run('fb-assist', 'request', '[Admin Assist] New machine: add a box', NOW, NOW);
  insert.run('fb-manual', 'manual', '[Onboard] typed by a person', NOW, NOW);
  insert.run('fb-plain', 'request', 'something else', NOW, NOW);
  runMigrations();
  assert.deepEqual(['fb-onboard', 'fb-assist', 'fb-manual', 'fb-plain'].map(isSetup), [1, 1, 0, 0]);

  insert.run('fb-later', 'request', '[Onboard] after the upgrade', NOW, NOW);
  runMigrations();
  assert.equal(isSetup('fb-later'), 0);
});

test('setup tickets are listed under __setup__ and no longer under __unlinked__', async () => {
  const ids = async (appId: string) => {
    const res = await app.request(`/api/v1/admin/feedback?appId=${appId}`, { headers });
    assert.equal(res.status, 200);
    return ((await res.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id).sort();
  };
  assert.deepEqual(await ids('__setup__'), ['fb-assist', 'fb-onboard']);
  assert.deepEqual(await ids('__unlinked__'), ['fb-later', 'fb-manual', 'fb-plain']);
});

test('the session list flags setup sessions and their companion terminals', async () => {
  const insert = sqlite.prepare(
    `INSERT INTO agent_sessions (id, feedback_id, parent_session_id, runtime, permission_profile, status, output_bytes, created_at)
     VALUES (?, ?, ?, 'claude', ?, 'running', 0, ?)`,
  );
  insert.run('s-setup', 'fb-assist', null, 'interactive-require', NOW);
  insert.run('s-companion', null, 's-setup', 'plain', NOW);
  insert.run('s-child', 'fb-plain', 's-setup', 'interactive-require', NOW);
  insert.run('s-term', null, null, 'plain', NOW);

  const res = await app.request('/api/v1/admin/agent-sessions', { headers });
  assert.equal(res.status, 200);
  const rows = (await res.json()) as Array<{ id: string; isSetup: boolean }>;
  assert.deepEqual(
    Object.fromEntries(rows.map((r) => [r.id, r.isSetup])),
    { 's-setup': true, 's-companion': true, 's-child': false, 's-term': false },
  );
});
