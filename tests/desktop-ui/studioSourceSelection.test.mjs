import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { toggleStudioSources } from '../../node_modules/.cache/amv-ui-tests/studioSourceSelection.js';

test('group selection handles a large library, stays unique, and can be reversed', () => {
  const sources = Array.from({ length: 990 }, (_, index) => `C:/library/Episode ${index + 1}.mp4`);
  const selected = toggleStudioSources([], sources, true);

  assert.equal(selected.length, 990);
  assert.deepEqual(toggleStudioSources(selected, sources, true), selected);
  assert.deepEqual(toggleStudioSources(selected, sources, false), []);
});

test('individual and group selection preserve unrelated sources', () => {
  const current = ['episode-1.mp4', 'episode-3.mp4'];
  const selected = toggleStudioSources(current, ['episode-2.mp4'], true);

  assert.deepEqual(selected, ['episode-1.mp4', 'episode-3.mp4', 'episode-2.mp4']);
  assert.deepEqual(toggleStudioSources(selected, ['episode-1.mp4', 'episode-2.mp4'], false), ['episode-3.mp4']);
});

test('the Studio source picker keeps group selection outside the disclosure control and catches local render errors', async () => {
  const source = await readFile(new URL('../../src/AnalysisWorkspace.tsx', import.meta.url), 'utf8');
  assert.match(source, /<StudioErrorBoundary[\s\S]*?<AutomaticWorkspace/);
  assert.match(source, /studio-source-group-toggle/);
  assert.doesNotMatch(source, /event\.currentTarget\.open/);
  assert.doesNotMatch(source, /<details key=\{folder\}/);
});
