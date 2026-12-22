import test from 'node:test';
import assert from 'node:assert/strict';
import { SETUP_APP_ID, builtinAppName, fileSetupSessions, realAppId } from '../src/lib/setup-app.ts';

test('fileSetupSessions moves only flagged sessions, overriding the agent app', () => {
  const plain = { id: 'a', appId: 'app-1', isSetup: false };
  const [kept, setup, unlinked] = fileSetupSessions([
    plain,
    { id: 'b', appId: 'app-1', isSetup: true },
    { id: 'c', appId: null },
  ]);
  assert.equal(kept, plain);
  assert.equal(setup.appId, SETUP_APP_ID);
  assert.equal(unlinked.appId, null);
});

test('built-in buckets are never sent to the API as app ids', () => {
  assert.equal(realAppId('__setup__'), undefined);
  assert.equal(realAppId('__unlinked__'), undefined);
  assert.equal(realAppId(null), undefined);
  assert.equal(realAppId('app-1'), 'app-1');
});

test('built-in buckets have names, real apps do not', () => {
  assert.equal(builtinAppName('__setup__'), 'Propanes Setup');
  assert.equal(builtinAppName('__unlinked__'), 'Unlinked');
  assert.equal(builtinAppName('app-1'), undefined);
});
