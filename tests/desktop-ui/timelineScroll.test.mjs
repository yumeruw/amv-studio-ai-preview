import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { clampTimelineScrollLeft, timelineMaxScrollLeft } from '../../node_modules/.cache/amv-ui-tests/timelineScroll.js';

test('scroll endpoints come from the actual scrollWidth and clientWidth', () => {
  assert.equal(timelineMaxScrollLeft({ scrollWidth: 900, clientWidth: 1200 }), 0);
  assert.equal(timelineMaxScrollLeft({ scrollWidth: 10158, clientWidth: 1000 }), 9158);
  assert.equal(clampTimelineScrollLeft(-50, { scrollWidth: 10158, clientWidth: 1000 }), 0);
  assert.equal(clampTimelineScrollLeft(12000, { scrollWidth: 10158, clientWidth: 1000 }), 9158);
});

test('timeline scrollbar range is independent of scale count and scale tick rounding', () => {
  const metrics = { scrollWidth: 10158, clientWidth: 1000 };
  const actualMaximum = timelineMaxScrollLeft(metrics);
  const oldEstimatedMaximum = 100 * (100 - 1) + 158 - 1000;
  assert.equal(actualMaximum - oldEstimatedMaximum, 100);
  assert.equal(clampTimelineScrollLeft(actualMaximum, metrics), actualMaximum);
});

test('the installed timeline library bounds auto-scroll with the native grid range', async () => {
  const bundle = await readFile(new URL('../../node_modules/@xzdarcy/react-timeline-editor/dist/index.es.js', import.meta.url), 'utf8');
  assert.match(bundle, /grid\.scrollWidth - grid\.clientWidth/);
  assert.doesNotMatch(bundle, /ie \* \(b - 1\) \+ C - pe/);
});

test('the native horizontal scrollbar overrides the library hidden-scrollbar rules', async () => {
  const [libraryCss, projectCss, component] = await Promise.all([
    readFile(new URL('../../node_modules/@xzdarcy/react-timeline-editor/dist/react-timeline-editor.css', import.meta.url), 'utf8'),
    readFile(new URL('../../src/ProjectTimeline.css', import.meta.url), 'utf8'),
    readFile(new URL('../../src/ProjectTimeline.tsx', import.meta.url), 'utf8'),
  ]);
  assert.match(libraryCss, /\.timeline-editor-edit-area\s+\.ReactVirtualized__Grid::-webkit-scrollbar\{width:0;height:0\}/);
  assert.match(projectCss, /\.timeline-prototype-canvas \.timeline-editor\.timeline-editor \.timeline-editor-edit-area \.ReactVirtualized__Grid::-webkit-scrollbar\s*\{[^}]*height:\s*var\(--timeline-horizontal-scrollbar-height\)\s*!important/s);
  assert.ok(component.indexOf("import '@xzdarcy/react-timeline-editor/dist/react-timeline-editor.css'") < component.indexOf("import './ProjectTimeline.css'"));
  assert.match(component, /\.timeline-editor-edit-area \.ReactVirtualized__Grid/);
});

test('track headers stop above the native scrollbar using its declared height', async () => {
  const projectCss = await readFile(new URL('../../src/ProjectTimeline.css', import.meta.url), 'utf8');
  const scrollbarHeight = projectCss.match(/--timeline-horizontal-scrollbar-height:\s*(\d+)px/)?.[1];
  assert.ok(scrollbarHeight, 'the native scrollbar height must have one explicit CSS value');
  assert.match(projectCss, new RegExp(`\\.timeline-track-header-layer\\s*\\{[^}]*bottom:\\s*var\\(--timeline-horizontal-scrollbar-height\\)`, 's'));
  assert.match(projectCss, new RegExp(`::-webkit-scrollbar\\s*\\{[^}]*height:\\s*var\\(--timeline-horizontal-scrollbar-height\\)\\s*!important`, 's'));
});

test('playhead hit targets end above the native scrollbar while its visible handle remains draggable', async () => {
  const projectCss = await readFile(new URL('../../src/ProjectTimeline.css', import.meta.url), 'utf8');
  assert.match(projectCss, /\.timeline-prototype-canvas \.timeline-editor-cursor\s*\{[^}]*height:\s*calc\(100% - 32px - var\(--timeline-horizontal-scrollbar-height\)\)[^}]*pointer-events:\s*none/s);
  assert.match(projectCss, /\.timeline-prototype-canvas \.timeline-editor-cursor-area\s*,\s*\.timeline-prototype-canvas \.timeline-editor-cursor-top\s*\{\s*pointer-events:\s*auto\s*;\s*\}/s);
});
