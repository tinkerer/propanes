import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beginDragShield } from '../src/lib/drag-shield.js';

// Minimal DOM stand-in: just enough to observe what the shield installs.
function fakeDocument() {
  const classes = new Set<string>();
  const children: any[] = [];
  const doc = {
    createElement: () => {
      const el: any = { className: '', style: { cssText: '', cursor: '' } };
      el.remove = () => { children.splice(children.indexOf(el), 1); };
      return el;
    },
    body: {
      appendChild: (el: any) => { children.push(el); },
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
      },
    },
  };
  return { doc, classes, children };
}

test('shield covers the viewport without relying on a stylesheet', () => {
  const { doc, classes, children } = fakeDocument();
  (globalThis as any).document = doc;
  try {
    const release = beginDragShield('col-resize');
    assert.equal(children.length, 1);
    const css: string = children[0].style.cssText;
    // An unstyled div is 0px tall in normal flow and shields nothing — iframes
    // under the pointer then swallow mousemove/mouseup and the drag stalls.
    assert.match(css, /position:\s*fixed/);
    assert.match(css, /inset:\s*0/);
    assert.match(css, /z-index:\s*\d{6,}/);
    assert.equal(children[0].style.cursor, 'col-resize');
    assert.ok(classes.has('drag-shield-active'));

    release();
    release(); // idempotent
    assert.equal(children.length, 0);
    assert.ok(!classes.has('drag-shield-active'));
  } finally {
    delete (globalThis as any).document;
  }
});
