import assert from 'node:assert/strict';
import test from 'node:test';
import { preventBrowserContextMenu, shouldSuppressBrowserContextMenu } from '../../node_modules/.cache/amv-ui-tests/nativeUiInteractions.js';
import { helpTipPosition } from '../../node_modules/.cache/amv-ui-tests/helpTipPosition.js';

test('places help above a low control and inside the right edge', () => {
  assert.deepEqual(helpTipPosition(
    { left: 446, top: 460, bottom: 478, width: 18 },
    { width: 270, height: 70 }, { width: 480, height: 490 },
  ), { left: 202, top: 384 });
});

test('places help below a high control and inside the left edge', () => {
  assert.deepEqual(helpTipPosition(
    { left: 7, top: 14, bottom: 32, width: 18 },
    { width: 270, height: 70 }, { width: 480, height: 300 },
  ), { left: 8, top: 38 });
});

const OriginalElement = globalThis.Element;

class TestElement {
  constructor(selectorMatch) {
    this.selectorMatch = selectorMatch;
  }

  closest(selector) {
    return this.selectorMatch && selector.includes(this.selectorMatch) ? this : null;
  }
}

globalThis.Element = TestElement;

test('suppresses browser context menus on ordinary interface elements', () => {
  assert.equal(shouldSuppressBrowserContextMenu(new TestElement(null), false), true);
});

test('preserves native context menus on editable and explicitly opted-in elements', () => {
  for (const selector of ['input', 'textarea', 'select', '[contenteditable]', '[data-native-context-menu]']) {
    assert.equal(shouldSuppressBrowserContextMenu(new TestElement(selector), false), false, selector);
  }
});

test('does not override a custom context-menu handler', () => {
  assert.equal(shouldSuppressBrowserContextMenu(new TestElement(null), true), false);

  let prevented = false;
  preventBrowserContextMenu({
    target: new TestElement(null),
    defaultPrevented: true,
    preventDefault: () => { prevented = true; },
  });
  assert.equal(prevented, false);
});

test('prevents the default only for non-editable targets', () => {
  let prevented = false;
  preventBrowserContextMenu({
    target: new TestElement(null),
    defaultPrevented: false,
    preventDefault: () => { prevented = true; },
  });
  assert.equal(prevented, true);
});

test.after(() => {
  if (OriginalElement === undefined) delete globalThis.Element;
  else globalThis.Element = OriginalElement;
});
