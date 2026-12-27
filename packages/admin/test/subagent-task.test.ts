import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JsonOutputParser } from '../src/lib/output-parser.ts';
import { lastLoadedMessage, subagentCounts, subagentTask } from '../src/lib/conversation.tsx';

const parse = (...lines: object[]) =>
  new JsonOutputParser().feed(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
const text = (type: string, value: string, extra = {}) =>
  ({ type, message: { content: [{ type: 'text', text: value }] }, ...extra });
const forkPrompt = {
  type: 'user',
  message: { content: [
    { type: 'tool_result', tool_use_id: 't', content: 'Fork started' },
    { type: 'text', text: '<fork-boilerplate>\nrules\n</fork-boilerplate>\n\nYour directive: Speed up the page.\n\nDetails.' },
  ] },
};

test("a fork's own restated task wins over its prompt", () => {
  assert.equal(subagentTask(parse(forkPrompt, text('assistant', 'Task: draw the picture.\n\nStarting.'))), 'Task: draw the picture.');
});

test('a fork that does not restate its task shows its directive, not the boilerplate', () => {
  assert.equal(subagentTask(parse(forkPrompt, text('assistant', 'Now the tests.'))), 'Speed up the page.');
});

test('a regular subagent shows the first block of its prompt', () => {
  assert.equal(subagentTask(parse(text('user', 'Goal: load fast.\n\nContext'), text('assistant', 'Now the code.'))), 'Goal: load fast.');
  assert.equal(subagentTask(parse(text('assistant', 'Now the code.'))), null);
});

test('excerpts do not count as loaded messages or as the latest one', () => {
  const head = parse(text('user', 'Goal', { _excerpt: true }));
  const rest = parse(text('assistant', 'done'));
  assert.equal(subagentCounts(head), 'transcript not loaded');
  assert.equal(subagentCounts([...head, ...rest]), '1+ msgs');
  assert.equal(subagentCounts(rest), '1 msg');
  assert.equal(lastLoadedMessage([...rest, ...head]), rest[0]);
});
