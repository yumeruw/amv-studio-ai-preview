import test from 'node:test';
import assert from 'node:assert/strict';
import { readTimelineWorkspacePreference, writeTimelineWorkspacePreference } from '../../node_modules/.cache/amv-ui-tests/timelineWorkspacePreference.js';

const store = (initial = null) => {
  let value = initial;
  return {
    getItem: () => value,
    setItem: (_key, next) => { value = next; },
    value: () => value,
  };
};

test('timeline plus is the default when no preference exists', () => {
  assert.equal(readTimelineWorkspacePreference(store()), 'montage');
});

test('normal and maximized layout preferences survive a later read', () => {
  for (const mode of ['normal', 'maximized']) {
    const preferences = store();
    writeTimelineWorkspacePreference(mode, preferences);
    assert.equal(readTimelineWorkspacePreference(preferences), mode);
  }
});

test('an invalid preference safely falls back to timeline plus', () => {
  assert.equal(readTimelineWorkspacePreference(store('invalid')), 'montage');
});

test('unavailable preference storage does not prevent the default layout', () => {
  assert.equal(readTimelineWorkspacePreference({ getItem: () => { throw new Error('blocked'); }, setItem() {} }), 'montage');
});
