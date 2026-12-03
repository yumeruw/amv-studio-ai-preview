import assert from 'node:assert/strict';
import test from 'node:test';
import { frameTimeToProjectFrames, projectFrameDurationSeconds, projectFrameRate, projectFrameTime, projectFramesToSeconds, secondsToProjectFrames } from '../../node_modules/.cache/amv-timeline-tests/frameRate.js';
import { addMediaAtTime, copyTimelineClips, duplicateTimelineClips, frameTimeToSeconds, pasteTimelineClips, planTimelineClipSplit, splitTimelineClip, swapTimelineClipContents } from '../../node_modules/.cache/amv-timeline-tests/timelineOperations.js';
import { applyTimelineRows, dropTimelineClip, planTimelineDrop, toTimelineRows } from '../../node_modules/.cache/amv-timeline-tests/timelineEditorAdapter.js';
import { TimelineHistory } from '../../node_modules/.cache/amv-timeline-tests/timelineHistory.js';

const rates = [
  { fps: 24, numerator: 24, denominator: 1 },
  { fps: 25, numerator: 25, denominator: 1 },
  { fps: 30, numerator: 30, denominator: 1 },
  { fps: 60, numerator: 60, denominator: 1 },
  { fps: 23.976, numerator: 24_000, denominator: 1_001 },
  { fps: 24_000 / 1_001, numerator: 24_000, denominator: 1_001 },
  { fps: 29.97, numerator: 30_000, denominator: 1_001 },
  { fps: 30_000 / 1_001, numerator: 30_000, denominator: 1_001 },
  { fps: 59.94, numerator: 60_000, denominator: 1_001 },
  { fps: 60_000 / 1_001, numerator: 60_000, denominator: 1_001 },
];

test('normalizes only explicitly supported integer rates and NTSC rational aliases', () => {
  for (const expected of rates) assert.deepEqual(projectFrameRate(expected.fps), { numerator: expected.numerator, denominator: expected.denominator });
  for (const invalid of [23.9761, 29.971, 59.941, 27, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => projectFrameRate(invalid));
  }
});

test('converts frame to time and back exactly across hundreds of thousands of frames', () => {
  for (const { fps } of rates) {
    for (const frame of [0, 1, 37, 1001, 100_000, 500_000]) {
      const seconds = projectFramesToSeconds(frame, fps);
      assert.equal(secondsToProjectFrames(seconds, fps), frame, `${fps} fps at frame ${frame}`);
      assert.equal(frameTimeToProjectFrames(projectFrameTime(frame, fps), fps), frame);
    }
  }
});

test('rounding around a frame boundary is explicit and symmetric for supported rates', () => {
  for (const { fps } of rates) {
    const frameDuration = projectFrameDurationSeconds(fps);
    const boundaryFrame = 127;
    assert.equal(secondsToProjectFrames((boundaryFrame + 0.49) * frameDuration, fps), boundaryFrame);
    assert.equal(secondsToProjectFrames((boundaryFrame + 0.51) * frameDuration, fps), boundaryFrame + 1);
  }
});

test('one-frame time steps use exact 24000/1001, 30000/1001 and 60000/1001 periods', () => {
  for (const fps of [23.976, 29.97, 59.94]) {
    const rate = projectFrameRate(fps);
    assert.equal(projectFrameDurationSeconds(fps), rate.denominator / rate.numerator);
    assert.equal(projectFramesToSeconds(1, fps), rate.denominator / rate.numerator);
  }
  assert.equal(projectFrameTime(1, 23.976).timebase_num, 1001);
  assert.equal(projectFrameTime(1, 23.976).timebase_den, 24000);
});

const fractionFixture = (fps = 23.976) => {
  const media = { id: 'source', path: 'source.mp4', name: 'source.mp4', media_type: 'video', missing: false, metadata: { duration_seconds: 100 } };
  const clip = { id: 'clip', media_id: 'source', start: projectFrameTime(0, fps), source_in: projectFrameTime(0, fps), duration: projectFrameTime(1000, fps) };
  const project = { id: 'p', name: 'P', resolution: '1080p', fps, created_at: 0, modified_at: 0, schema_version: 2, media: [media], timeline: { tracks: [{ id: 'v1', name: 'V1', kind: 'video', clips: [clip] }] } };
  return { project, clip };
};

test('splits at an exact NTSC project-frame boundary and round-trips without changing time', () => {
  const { project } = fractionFixture(24_000 / 1_001);
  const cutFrame = 137;
  const cutSeconds = projectFramesToSeconds(cutFrame, project.fps);
  const plan = planTimelineClipSplit(project, 'clip', cutSeconds);
  const split = splitTimelineClip(project, plan, 'right');
  const clips = split.timeline.tracks[0].clips;
  assert.equal(frameTimeToProjectFrames(clips[0].duration, project.fps), cutFrame);
  assert.equal(frameTimeToProjectFrames(clips[1].start, project.fps), cutFrame);
  assert.equal(frameTimeToProjectFrames(clips[1].source_in, project.fps), cutFrame);
  assert.equal(frameTimeToProjectFrames(clips[1].duration, project.fps), 1000 - cutFrame);
  assert.deepEqual(JSON.parse(JSON.stringify(split)), split);
});

test('a one-frame move and successive trims stay on the rational project grid', () => {
  const { project } = fractionFixture(30_000 / 1_001);
  const oneFrame = projectFramesToSeconds(1, project.fps);
  const moved = dropTimelineClip(project, 'clip', 'v1', oneFrame);
  assert.deepEqual(moved.timeline.tracks[0].clips[0].start, projectFrameTime(1, project.fps));

  const duration = projectFramesToSeconds(1000, project.fps);
  const firstRows = toTimelineRows(project);
  firstRows[0].actions[0].start = oneFrame;
  firstRows[0].actions[0].end = duration;
  const trimmedOnce = applyTimelineRows(project, firstRows);
  const secondRows = toTimelineRows(trimmedOnce);
  secondRows[0].actions[0].start = 2 * oneFrame;
  secondRows[0].actions[0].end = duration;
  const trimmedTwice = applyTimelineRows(trimmedOnce, secondRows);
  const clip = trimmedTwice.timeline.tracks[0].clips[0];
  assert.deepEqual(clip.start, projectFrameTime(2, project.fps));
  assert.deepEqual(clip.source_in, projectFrameTime(2, project.fps));
  assert.deepEqual(clip.duration, projectFrameTime(998, project.fps));
});

test('project-frame trims use project cadence even when the source video has another cadence', () => {
  const { project } = fractionFixture(23.976);
  project.media[0].metadata.frame_rate = { numerator: 25, denominator: 1 };
  const oneProjectFrame = projectFramesToSeconds(1, project.fps);
  const rows = toTimelineRows(project);
  rows[0].actions[0].start = oneProjectFrame;
  rows[0].actions[0].end = projectFramesToSeconds(1000, project.fps);
  const trimmed = applyTimelineRows(project, rows);
  assert.equal(frameTimeToProjectFrames(trimmed.timeline.tracks[0].clips[0].source_in, project.fps), 1);
  assert.equal(frameTimeToSeconds(trimmed.timeline.tracks[0].clips[0].source_in), 1001 / 24000);
});

test('hundreds of sequential frame moves do not accumulate time drift', () => {
  const { project } = fractionFixture(60_000 / 1_001);
  let current = project;
  for (let frame = 1; frame <= 500; frame += 1) {
    current = dropTimelineClip(current, 'clip', 'v1', projectFramesToSeconds(frame, project.fps));
  }
  assert.deepEqual(current.timeline.tracks[0].clips[0].start, projectFrameTime(500, project.fps));
  assert.equal(frameTimeToSeconds(current.timeline.tracks[0].clips[0].start), 500 * 1001 / 60000);
});

test('fractional-rate magnetic placement resolves to the exact adjacent project frame', () => {
  const { project, clip: anchor } = fractionFixture(24_000 / 1_001);
  const moving = { ...anchor, id: 'moving', start: projectFrameTime(2000, project.fps), duration: projectFrameTime(100, project.fps) };
  project.timeline.tracks.push({ id: 'v2', name: 'V2', kind: 'video', clips: [moving] });
  const anchorEnd = projectFramesToSeconds(1000, project.fps);
  const plan = planTimelineDrop(project, 'moving', 'v1', 'clip', 0.5, 50, anchorEnd + 0.01, 0.05);
  assert.equal(plan.valid, true, plan.error ?? '');
  assert.equal(plan.startSeconds, anchorEnd);
});

test('fractional-rate copy, paste, duplication, swap and undo/redo preserve frame slots', () => {
  const { project, clip } = fractionFixture(29.97);
  const copies = copyTimelineClips(project, [clip.id]);
  const pasted = pasteTimelineClips(project, copies, projectFramesToSeconds(2000, project.fps), ['paste']);
  assert.equal(frameTimeToProjectFrames(pasted.project.timeline.tracks[0].clips[1].start, project.fps), 2000);
  assert.equal(frameTimeToProjectFrames(pasted.project.timeline.tracks[0].clips[1].duration, project.fps), 1000);

  const duplicated = duplicateTimelineClips(project, [clip.id], ['duplicate']);
  assert.equal(frameTimeToProjectFrames(duplicated.project.timeline.tracks[0].clips[1].start, project.fps), 1000);
  assert.equal(frameTimeToProjectFrames(duplicated.project.timeline.tracks[0].clips[1].duration, project.fps), 1000);

  const other = { id: 'other', path: 'other.png', name: 'other.png', media_type: 'image', missing: false };
  const secondClip = { ...clip, id: 'second', media_id: other.id, start: projectFrameTime(1200, project.fps), duration: projectFrameTime(300, project.fps) };
  const swappable = {
    ...project,
    media: [...project.media, other],
    timeline: { tracks: [project.timeline.tracks[0], { id: 'v2', name: 'V2', kind: 'video', clips: [secondClip] }] },
  };
  const swapped = swapTimelineClipContents(swappable, clip.id, secondClip.id);
  assert.deepEqual(swapped.timeline.tracks[0].clips[0].start, clip.start);
  assert.deepEqual(swapped.timeline.tracks[0].clips[0].duration, clip.duration);
  assert.equal(swapped.timeline.tracks[0].clips[0].media_id, other.id);
  const history = new TimelineHistory(swappable);
  history.record(swappable, swapped);
  assert.deepEqual(history.undo(swapped).timeline, swappable.timeline);
  assert.deepEqual(history.redo(swappable).timeline, swapped.timeline);
  assert.deepEqual(JSON.parse(JSON.stringify(swapped)), swapped);
});

test('fractional-rate insertion and serialized reopen preserve rational frames', () => {
  for (const { fps, numerator, denominator } of rates) {
    const base = { id: 'p', name: 'P', resolution: '1080p', fps, created_at: 0, modified_at: 0, schema_version: 2, media: [], timeline: { tracks: [{ id: 'v1', name: 'V1', kind: 'video', clips: [] }] } };
    const media = { id: 'm', path: 'x.mp4', name: 'x.mp4', media_type: 'video', missing: false, metadata: { duration_seconds: 20 } };
    const inserted = addMediaAtTime({ ...base, media: [media] }, media, projectFramesToSeconds(17, fps));
    const clip = inserted.timeline.tracks[0].clips[0];
    assert.deepEqual(clip.start, projectFrameTime(17, fps));
    assert.equal(frameTimeToSeconds(clip.start), 17 * denominator / numerator);
    assert.deepEqual(JSON.parse(JSON.stringify(inserted)), inserted);
  }
});
