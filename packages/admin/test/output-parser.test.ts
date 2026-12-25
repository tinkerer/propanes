// Behavior tests for JsonOutputParser — Claude `--output-format stream-json`
// and transcript JSONL classification. Pins the semantics ported from
// agent-portal #1233 (classify tool results before human source) and #1204
// (compaction as typed system messages).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JsonOutputParser, type ParsedMessage } from '../src/lib/output-parser.ts';

function feed(lines: object[]): ParsedMessage[] {
  return new JsonOutputParser().feed(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function roles(msgs: ParsedMessage[]): string[] {
  return msgs.map((m) => m.role);
}

// --- #1233: classify tool results before human source ---

test('user envelope with only tool_result blocks emits tool_result, never user_input', () => {
  const msgs = feed([
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file contents' }] } },
  ]);
  assert.deepEqual(roles(msgs), ['tool_result']);
  assert.equal(msgs[0].content, 'file contents');
});

test('text blocks riding along in a tool_result envelope are system, not "You"', () => {
  // The harness injects system-reminders as text blocks inside the user
  // envelope that returns tool results. The operator never typed them.
  const msgs = feed([
    {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
          { type: 'text', text: '<system-reminder>injected context</system-reminder>' },
        ],
      },
    },
  ]);
  const textMsg = msgs.find((m) => String(m.content).includes('system-reminder'));
  assert.ok(textMsg, 'text block should be emitted');
  assert.equal(textMsg!.role, 'system');
  assert.ok(msgs.some((m) => m.role === 'tool_result'));
  assert.ok(!msgs.some((m) => m.role === 'user_input'));
});

test('plain user text still classifies as user_input', () => {
  const msgs = feed([
    { type: 'user', message: { content: [{ type: 'text', text: 'hello there' }] } },
  ]);
  assert.deepEqual(roles(msgs), ['user_input']);
  assert.equal(msgs[0].content, 'hello there');
});

// --- #1204: compaction as typed system messages ---

test('compacting status renders as a system line', () => {
  const msgs = feed([{ type: 'system', status: 'compacting' }]);
  assert.deepEqual(roles(msgs), ['system']);
  assert.match(String(msgs[0].content), /compacting/i);
});

test('compact_boundary renders real transcript camelCase metadata', () => {
  const msgs = feed([
    { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 155000, postTokens: 12000 } },
  ]);
  assert.deepEqual(roles(msgs), ['system']);
  assert.match(String(msgs[0].content), /Context compacted/);
  assert.match(String(msgs[0].content), /auto/);
  assert.match(String(msgs[0].content), /155,000/);
  assert.match(String(msgs[0].content), /12,000/);
});

test('alternate Claude compaction subtype spellings render as system lines', () => {
  for (const subtype of ['compaction', 'context_compaction', 'summary']) {
    const msgs = feed([{ type: 'system', subtype }]);
    assert.deepEqual(roles(msgs), ['system']);
    assert.match(String(msgs[0].content), /Context compacted/);
  }
});

test('isCompactSummary user message renders as system, not operator input', () => {
  const msgs = feed([
    { type: 'user', isCompactSummary: true, message: { content: 'The conversation so far…' } },
  ]);
  assert.deepEqual(roles(msgs), ['system']);
  assert.match(String(msgs[0].content), /The conversation so far/);
});

// --- Baseline stream-json behavior guarded by the refactors ---

test('assistant message with text and tool_use emits both roles in order', () => {
  const msgs = feed([
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Let me check.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
        ],
      },
    },
  ]);
  assert.deepEqual(roles(msgs), ['assistant', 'tool_use']);
  assert.equal(msgs[1].toolName, 'Bash');
  assert.deepEqual(msgs[1].toolInput, { command: 'ls' });
});

test('result event with cost/duration emits a system summary', () => {
  const msgs = feed([
    { type: 'result', subtype: 'success', duration_ms: 1234, total_cost_usd: 0.05, result: 'done' },
  ]);
  assert.ok(msgs.length >= 1);
  assert.ok(msgs.every((m) => m.role === 'system' || m.role === 'assistant'));
});

test('isMeta user envelopes (harness notes such as image dimensions) are system, not "You"', () => {
  const msgs = feed([
    { type: 'user', isMeta: true, message: { role: 'user', content: '[Image: original 1206x2622, displayed at 920x2000. Multiply coordinates by 1.31 to map to original image.]' } },
    { type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /x' }] } },
    { type: 'user', message: { role: 'user', content: 'real prompt' } },
  ]);
  assert.deepEqual(roles(msgs), ['system', 'system', 'user_input']);
});

// --- Background-task notifications ---

const NOTIFICATION = `<task-notification>
<task-id>bi4ocdvdw</task-id>
<summary>Monitor event: "CI &amp; review"</summary>
<event>#1 MERGED</event>
If this event is something the user would act on now, send a PushNotification.
</task-notification>`;

test('task notifications are system notices, not "You"', () => {
  for (const extra of [{ origin: { kind: 'task-notification' } }, {}]) {
    for (const content of [NOTIFICATION, [{ type: 'text', text: NOTIFICATION }]]) {
      const msgs = feed([{ type: 'user', ...extra, message: { role: 'user', content } }]);
      assert.deepEqual(roles(msgs), ['system']);
      assert.equal(msgs[0].content, 'Monitor event: "CI & review"');
      assert.match(msgs[0].taskNotification!.body, /<event>#1 MERGED<\/event>/);
    }
  }
});

test('batched notifications drop the harness preamble and split into one notice each', () => {
  const second = '<task-notification>\n<status>killed</status>\n</task-notification>';
  const msgs = feed([
    {
      type: 'user', isMeta: true, origin: { kind: 'task-notification' },
      message: { role: 'user', content: `[SYSTEM NOTIFICATION - NOT USER INPUT]\n\n${NOTIFICATION}\n\n${second}` },
    },
  ]);
  assert.deepEqual(roles(msgs), ['system', 'system']);
  assert.equal(msgs[1].content, 'Background task killed');
  assert.equal(new Set(msgs.map((m) => m.id)).size, 2);
});

test('an operator message that quotes a notification stays user_input', () => {
  const quoted = `why did I get this?\n${NOTIFICATION}`;
  const msgs = feed([
    { type: 'user', message: { role: 'user', content: quoted } },
    { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: NOTIFICATION } },
  ]);
  assert.deepEqual(roles(msgs), ['user_input', 'user_input']);
  assert.equal(msgs[0].content, quoted);
});

test('a notification envelope with a truncated block is still not "You"', () => {
  const msgs = feed([
    { type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>\n<summary>cut' } },
  ]);
  assert.deepEqual(roles(msgs), ['system']);
});
