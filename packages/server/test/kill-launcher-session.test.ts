import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';

const temp = mkdtempSync(join(tmpdir(), 'propanes-kill-launcher-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.NODE_ENV = 'test';
// Nothing listens here: the session-service call fails fast and is ignored.
process.env.SESSION_SERVICE_URL = 'http://127.0.0.1:9';
const { db, schema, sqlite, runMigrations } = await import('../src/db/index.ts');
const { killSession, LAUNCHER_REPORT_GRACE_MS } = await import('../src/agent-sessions.ts');
const { registerLauncher, unregisterLauncher } = await import('../src/launcher-registry.ts');
runMigrations();
test.after(() => { sqlite.close(); rmSync(temp, { recursive: true, force: true }); });

function row(id: string, launcherId: string) {
  db.insert(schema.agentSessions).values({
    id, runtime: 'claude', permissionProfile: 'interactive-yolo', status: 'running', outputBytes: 0,
    launcherId, createdAt: new Date().toISOString(),
  }).run();
}
const status = (id: string) => db.select().from(schema.agentSessions).where(eq(schema.agentSessions.id, id)).get()!.status;

function launcher(id: string, connectedAgoMs: number, active: string[], sent: any[]) {
  registerLauncher({
    id, name: id, hostname: id, ws: { readyState: 1, send: (m: string) => sent.push(JSON.parse(m)) } as any,
    capabilities: { maxSessions: 5 } as any, activeSessions: new Set(active),
    connectedAt: new Date(Date.now() - connectedAgoMs).toISOString(), lastHeartbeat: new Date().toISOString(),
  });
}

test('a session the launcher still holds is killed by the launcher, which reports the exit', async () => {
  const sent: any[] = [];
  launcher('holds', LAUNCHER_REPORT_GRACE_MS * 2, ['live'], sent);
  row('live', 'holds');
  assert.equal(await killSession('live'), true);
  assert.deepEqual(sent, [{ type: 'kill_session', sessionId: 'live' }]);
  assert.equal(status('live'), 'running', 'the launcher_session_ended report flips the row');
  unregisterLauncher('holds');
});

test('a session a settled launcher no longer lists is marked killed immediately', async () => {
  const sent: any[] = [];
  launcher('forgot', LAUNCHER_REPORT_GRACE_MS * 2, [], sent);
  row('orphan', 'forgot');
  assert.equal(await killSession('orphan'), true);
  assert.equal(sent.length, 1, 'the kill is still sent, in case the launcher has it after all');
  assert.equal(status('orphan'), 'killed');
  unregisterLauncher('forgot');
});

test('a just-reconnected launcher that has not reported yet still owns the kill', async () => {
  const sent: any[] = [];
  launcher('fresh', 1_000, [], sent);
  row('pending-report', 'fresh');
  assert.equal(await killSession('pending-report'), true);
  assert.equal(status('pending-report'), 'running');
  unregisterLauncher('fresh');
});
