import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { EDITOR_SHORTCUTS, filterEditorShortcuts, resolveEditorProjectShortcut } from '../../node_modules/.cache/amv-ui-tests/editorShortcuts.js';
import { resolvePreviewShortcut } from '../../node_modules/.cache/amv-ui-tests/previewCommands.js';
import { resolveTimelineShortcut, shouldReturnToSelectionAfterSplit } from '../../node_modules/.cache/amv-ui-tests/timelineInteraction.js';

test('shortcut catalog documents the project save mapping implemented by the editor', () => {
  const save = EDITOR_SHORTCUTS.find((entry) => entry.command === 'Enregistrer le projet');
  assert.equal(save?.keys, 'Ctrl + S');
  assert.equal(resolveEditorProjectShortcut({ key: 's', ctrlKey: true }), 'save');
  assert.equal(resolveEditorProjectShortcut({ key: 'S', metaKey: true }), 'save');
  assert.equal(resolveEditorProjectShortcut({ key: 's', ctrlKey: true, shiftKey: true }), null);
  assert.equal(resolveEditorProjectShortcut({ key: 's', ctrlKey: true, altKey: true }), null);
});

test('timeline shortcut entries map to the same timeline resolver used by key handling', () => {
  const catalogHasKey = (key) => EDITOR_SHORTCUTS.some((entry) => entry.keys.split(' / ').includes(key));
  const cases = [
    ['Ctrl + Z', { key: 'z', ctrlKey: true }, 'undo'],
    ['Ctrl + Y', { key: 'y', ctrlKey: true }, 'redo'],
    ['Ctrl + Maj + Z', { key: 'z', ctrlKey: true, shiftKey: true }, 'redo'],
    ['Ctrl + X', { key: 'x', ctrlKey: true }, 'cut'],
    ['Ctrl + C', { key: 'c', ctrlKey: true }, 'copy'],
    ['Ctrl + V', { key: 'v', ctrlKey: true }, 'paste'],
    ['Ctrl + D', { key: 'd', ctrlKey: true }, 'duplicate'],
    ['Ctrl + A', { key: 'a', ctrlKey: true }, 'select-all'],
    ['Ctrl + B', { key: 'b', ctrlKey: true }, 'split'],
    ['E', { key: 'e' }, 'exchange'],
    ['Suppr', { key: 'Delete' }, 'delete'],
    ['Retour arrière', { key: 'Backspace' }, 'delete'],
    ['B', { key: 'b' }, 'blade'],
    ['V', { key: 'v' }, 'select'],
  ];
  for (const [keys, event, expected] of cases) {
    assert.ok(catalogHasKey(keys), `catalog includes ${keys}`);
    assert.equal(resolveTimelineShortcut(event), expected, keys);
  }
  assert.deepEqual(EDITOR_SHORTCUTS.map(({ category }) => category).filter((value, index, all) => all.indexOf(value) === index),
    ['Projet', 'Lecture', 'Navigation', 'Montage', 'Timeline']);
  assert.equal(resolveTimelineShortcut({ key: 'e', shiftKey: true }), null);
  assert.equal(resolveTimelineShortcut({ key: 'e', ctrlKey: true }), null);
  assert.equal(resolveTimelineShortcut({ key: 'e', altKey: true }), null);
  assert.equal(shouldReturnToSelectionAfterSplit('blade', true), true);
  assert.equal(shouldReturnToSelectionAfterSplit('blade', false), false);
  assert.equal(shouldReturnToSelectionAfterSplit('select', true), false);
});

test('preview shortcut entries map to the preview resolver', () => {
  const catalogHasKey = (key) => EDITOR_SHORTCUTS.some((entry) => entry.keys.split(' / ').includes(key));
  const cases = [
    ['Espace', ' ', false, 'toggle-playback'],
    ['←', 'ArrowLeft', false, 'previous-frame'],
    ['→', 'ArrowRight', false, 'next-frame'],
    ['Maj + ←', 'ArrowLeft', true, 'seek-backward-5'],
    ['Maj + →', 'ArrowRight', true, 'seek-forward-5'],
    ['J', 'j', false, 'seek-backward-5'],
    ['K', 'k', false, 'toggle-playback'],
    ['L', 'l', false, 'seek-forward-5'],
  ];
  for (const [keys, key, shift, expected] of cases) {
    assert.ok(catalogHasKey(keys), `catalog includes ${keys}`);
    assert.equal(resolvePreviewShortcut(key, shift), expected, keys);
  }
  assert.equal(EDITOR_SHORTCUTS.filter((entry) => entry.command === 'Lecture / pause').length, 1);
  assert.equal(EDITOR_SHORTCUTS.find((entry) => entry.command === 'Rétablir')?.keys, 'Ctrl + Y / Ctrl + Maj + Z');
});

test('shortcut search filters command names, categories, and displayed key combinations', () => {
  assert.ok(filterEditorShortcuts('dupliquer').some((entry) => entry.keys === 'Ctrl + D'));
  assert.ok(filterEditorShortcuts('lecture').some((entry) => entry.keys.includes('Espace')));
  assert.ok(filterEditorShortcuts('ctrl + maj + z').some((entry) => entry.command === 'Rétablir'));
  assert.equal(filterEditorShortcuts('aucune commande').length, 0);
});

test('editor header has one settings button and one shortcut entry point; Help keeps About only', async () => {
  const source = await readFile(new URL('../../src/EditorScreen.tsx', import.meta.url), 'utf8');
  assert.equal((source.match(/className="editor-settings-trigger"/g) ?? []).length, 1);
  assert.equal((source.match(/className="editor-shortcuts-trigger"/g) ?? []).length, 1);
  assert.match(source, /title=\{ui\('keyboardShortcuts'\)\}/);
  const helpMenu = source.match(/help:\s*\{\s*label:\s*ui\('help'\),\s*items:\s*\[([\s\S]*?)\]\s*\}/)?.[1] ?? '';
  assert.match(helpMenu, /ui\('about'\)/);
  assert.doesNotMatch(helpMenu, /ui\('keyboardShortcuts'\)/);
});

test('track removal keeps its action but uses a readable vector cross', async () => {
  const source = await readFile(new URL('../../src/ProjectTimeline.tsx', import.meta.url), 'utf8');
  const style = await readFile(new URL('../../src/ProjectTimeline.css', import.meta.url), 'utf8');
  assert.match(source, /className="timeline-track-remove"[\s\S]*?<svg viewBox="0 0 16 16"/);
  assert.match(source, /requestTrackRemoval\(track\.id\)/);
  assert.match(style, /\.timeline-track-remove svg\s*\{[^}]*width:\s*12px;[^}]*height:\s*12px;/);
});

test('track add button replaces the native border and keeps an inset keyboard focus cue', async () => {
  const style = await readFile(new URL('../../src/ProjectTimeline.css', import.meta.url), 'utf8');
  assert.match(style, /\.project-timeline \.timeline-track-add-button\s*\{[^}]*appearance:\s*none;[^}]*border:\s*1px solid/);
  assert.match(style, /\.editor \.project-timeline \.timeline-track-add-button:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/);
});

test('exchange shortcut is shared by the menu and ignores key repeats', async () => {
  const source = await readFile(new URL('../../src/ProjectTimeline.tsx', import.meta.url), 'utf8');
  const editor = await readFile(new URL('../../src/EditorScreen.tsx', import.meta.url), 'utf8');
  assert.match(source, /if \(shortcut === 'exchange'\) \{\s*if \(event\.repeat\)/);
  assert.match(source, /toggleExchangeMode\(\);\s*return;/);
  assert.match(source, /ui\('swapModeOffHint'\).*ui\('swapModeOnHint'\)/);
  assert.match(editor, /shortcut: 'E', disabled: !timelineCanEdit, onSelect: \(\) => projectTimelineRef\.current\?\.toggleExchange\(\)/);
});
