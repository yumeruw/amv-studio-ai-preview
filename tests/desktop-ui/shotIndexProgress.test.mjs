import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateBatchTime, estimateStageTime, needsContentAnalysis, needsVideoAnalysis, pathsRequiringShotIndex, shotEngine, shotEngineError, withoutShotSources } from '../../node_modules/.cache/amv-ui-tests/shotIndexProgress.js';

test('opening another catalogue preserves ready cuts until detector settings are applied', () => {
  const paths = ['reviewed.mp4', 'stale.mp4', 'new.mp4'];
  const library = [
    { source: paths[0], threshold: 40, engine: 'amv_tools', status: 'ready' },
    { source: paths[1], threshold: 10, engine: 'ffmpeg_scdet', status: 'stale' },
  ];
  assert.deepEqual(pathsRequiringShotIndex(paths, library, 10, 'ffmpeg_scdet', false), paths.slice(1));
  assert.deepEqual(pathsRequiringShotIndex(paths, library, 10, 'ffmpeg_scdet', true), paths);
});

test('the short video ETA uses completed warm videos and tolerates isolated stalls', () => {
  const estimate = estimateBatchTime();
  assert.equal(estimate(20_000, 19), undefined);
  for (let i = 0; i < 4; i++) assert.equal(estimate(1_000, 18 - i), undefined);
  assert.equal(estimate(8500, 14), 14);
  assert.equal(estimate(1_000, 0), undefined);
});

test('the selected stages skip compatible indexing work and never enrich stale cuts', () => {
  const complete = { source: 'episode', status: 'ready', threshold: 10, count: 20, semantic_count: 20, visual_ready: true };
  const cutsOnly = { ...complete, semantic_count: 0, visual_ready: false };
  assert.equal(needsVideoAnalysis(complete, false, true, true), false);
  assert.equal(needsVideoAnalysis(cutsOnly, false, true, false), true);
  assert.equal(needsVideoAnalysis(cutsOnly, false, false, true), true);
  assert.equal(needsVideoAnalysis(cutsOnly, false, false, false), false);
  assert.equal(needsVideoAnalysis(complete, false, false, false, true), true);
  assert.equal(needsVideoAnalysis({ ...complete, wd_count: 20 }, false, false, false, true), false);
  assert.equal(needsVideoAnalysis({ ...complete, status: 'stale' }, false, false, false, true), false);
  assert.equal(needsVideoAnalysis({ ...cutsOnly, status: 'stale' }, false, true, true), false);
  assert.equal(needsVideoAnalysis(undefined, true, false, true), true);
  assert.equal(needsContentAnalysis(complete), false);
  assert.equal(needsContentAnalysis({ ...complete, semantic_count: 18 }), true);
  assert.equal(needsContentAnalysis({ ...complete, status: 'stale' }), true);
});

test('an ETA requires actual progress from the same source and stage', () => {
  const estimate = estimateStageTime();
  assert.equal(estimate('cuts', 10, 100, 0), undefined);
  assert.equal(estimate('cuts', 15, 100, 1000), undefined);
  assert.equal(estimate('cuts', 30, 100, 5000), 20);
  assert.equal(estimate('frames', 10, 40, 6000), undefined);
  assert.equal(estimate('frames', 20, 40, 11000), 10);
  assert.equal(estimate('inference', 0, null, 12000), undefined);
  assert.equal(estimate('inference', 40, 40, 15000), undefined);
});

test('selected source count is distinct from actual pending work for a large library', () => {
  const paths = Array.from({ length: 223 }, (_, index) => `C:/library/Episode ${index + 1}.mp4`);
  const indexed = paths.map((source, index) => ({ source, status: index === 222 ? 'stale' : 'ready', threshold: 10 }));
  assert.deepEqual(pathsRequiringShotIndex(paths, indexed, 10), [paths[222]]);
  assert.equal(pathsRequiringShotIndex(paths, indexed, 11).length, 223);
  assert.equal(pathsRequiringShotIndex(paths, indexed.slice(0, 222), 10).length, 1);
});

test('a different detector or decoder reindexes only selected mismatched sources', () => {
  const paths = ['a', 'b'];
  const indexed = [
    { source: 'a', status: 'ready', threshold: 40, engine: 'amv_tools' },
    { source: 'b', status: 'ready', threshold: 40, engine: 'amv_tools_nvdec' },
  ];
  assert.deepEqual(pathsRequiringShotIndex(paths, indexed, 40, 'amv_tools'), ['b']);
  assert.deepEqual(pathsRequiringShotIndex(paths, indexed, 40, 'amv_tools_nvdec'), ['a']);
  assert.deepEqual(pathsRequiringShotIndex(['b'], indexed, 40, 'amv_tools_nvdec'), []);
});

test('Windows paths with and without the extended prefix reuse the same index', () => {
  const paths = [String.raw`C:\library\a.mp4`, String.raw`\\nas\clips\b.mp4`];
  const indexed = [String.raw`\\?\C:\library\a.mp4`, String.raw`\\?\UNC\nas\clips\b.mp4`]
    .map((source) => ({ source, status: 'ready', threshold: 40, engine: 'amv_tools' }));
  assert.deepEqual(pathsRequiringShotIndex(paths, indexed, 40, 'amv_tools'), []);
});

test('removing a source discards its Windows aliases and leaves unrelated and case-sensitive Linux paths alone', () => {
  const pending = ['c:/library/x.mp4', String.raw`\\nas\clips\y.mp4`, '/videos/X.mp4', '/videos/x.mp4', 'other'];
  const removed = [String.raw`\\?\C:\library\x.mp4`, String.raw`\\?\UNC\nas\clips\y.mp4`, '/videos/x.mp4'];
  assert.deepEqual(withoutShotSources(pending, removed), ['/videos/X.mp4', 'other']);
});

test('advanced detectors require verified components and automatic hardware does not hide explicit failures', () => {
  const status = {
    supported: true, hybrid_supported: true, ffmpeg_error: null, visual_error: null,
    nvdec_error: null, weights_error: null, cpu_error: null, cuda_error: null,
  };
  assert.equal(shotEngine('advanced', 'auto', status), 'amv_tools');
  assert.equal(shotEngine('hybrid', 'auto', status), 'amv_tools_hybrid_nvdec');
  const cpuOnly = { ...status, cuda_error: 'CUDA absent' };
  assert.equal(shotEngine('hybrid', 'auto', cpuOnly), 'amv_tools_hybrid');
  assert.equal(shotEngineError(shotEngine('hybrid', 'nvidia', cpuOnly), cpuOnly), 'CUDA absent');
  assert.equal(shotEngineError('amv_tools_hybrid', { ...status, weights_error: 'Invalide' }), 'Invalide');
  assert.equal(shotEngineError('amv_tools', { ...status, visual_error: 'OpenCV absent' }), 'OpenCV absent');
  assert.equal(shotEngineError('ffmpeg_scdet', { ...status, visual_error: 'OpenCV absent' }), null);
});
