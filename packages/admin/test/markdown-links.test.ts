import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyMarkdownLink, createHeadingSlugger, standaloneRouteId, standaloneUrlRoute, urlExt, urlFragment,
} from '../src/lib/markdown-links.js';

const DOC = 'https://admin.example.test/files/srv/atlas/Plan.md';

test('relative markdown links resolve to documents for the viewer', () => {
  assert.deepEqual(classifyMarkdownLink('docs/wiki/Home.md', DOC),
    { kind: 'document', url: 'https://admin.example.test/files/srv/atlas/docs/wiki/Home.md' });
  assert.deepEqual(classifyMarkdownLink('../README.md#setup', DOC),
    { kind: 'document', url: 'https://admin.example.test/files/srv/README.md#setup' });
});

test('other files, other hosts and other schemes are external', () => {
  assert.deepEqual(classifyMarkdownLink('shot.png', DOC),
    { kind: 'external', url: 'https://admin.example.test/files/srv/atlas/shot.png' });
  assert.equal(classifyMarkdownLink('https://code.example.test/a/README.md', DOC).kind, 'external');
  assert.equal(classifyMarkdownLink('mailto:someone@example.test', DOC).kind, 'external');
});

test('fragment-only links stay in the document', () => {
  assert.deepEqual(classifyMarkdownLink('#where-we-are', DOC), { kind: 'anchor', fragment: 'where-we-are' });
  assert.deepEqual(classifyMarkdownLink('Plan.md#next', `${DOC}#where-we-are`), { kind: 'anchor', fragment: 'next' });
});

test('standalone routes round-trip the document URL', () => {
  const url = `${DOC}?v=1#a%20b`;
  assert.equal(standaloneRouteId(standaloneUrlRoute(url)), `url:${url}`);
  assert.equal(standaloneRouteId('/session/abc'), 'abc');
  assert.equal(standaloneRouteId('/session/url:http://x.test/100%'), 'url:http://x.test/100%');
  assert.equal(standaloneRouteId('/app/abc/sessions'), null);
});

test('heading slugs match GitHub and dedupe', () => {
  const slug = createHeadingSlugger();
  assert.equal(slug('Where we are (2027-01-01)'), 'where-we-are-2027-01-01');
  assert.equal(slug('Build & run'), 'build--run');
  assert.equal(slug('Setup'), 'setup');
  assert.equal(slug('Setup'), 'setup-1');
});

test('extension and fragment ignore the rest of the URL', () => {
  assert.equal(urlExt(`${DOC}?x=a.png#b.c`), 'md');
  assert.equal(urlExt('https://a.example.test/dir/'), '');
  assert.equal(urlFragment(`${DOC}#a%20b`), 'a b');
  assert.equal(urlFragment(DOC), '');
});
