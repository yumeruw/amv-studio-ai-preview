import assert from 'node:assert/strict';
import test from 'node:test';
import { addMediaAtTime, addVideoToTimeline, canPasteTimelineClipsOnTrack, copyTimelineClips, countClipsForMedia, createTimelineTrack, duplicateTimelineClips, frameTimeToSeconds, pasteTimelineClips, planTimelineClipSplit, planTimelineTrackRemoval, removeMediaAndClips, removeTimelineClip, removeTimelineClips, removeTimelineTrack, reorderTimelineTracks, resolveVisualAtTime, splitTimelineClip, swapTimelineClipContents, timelineCutFrameAtPointer, timelineTrackDisplayName, timelineTracksForDisplay, updateTimelineClipAudio } from '../../node_modules/.cache/amv-timeline-tests/timelineOperations.js';
import { TimelineHistory } from '../../node_modules/.cache/amv-timeline-tests/timelineHistory.js';
import { resolveTimelineActionClick, resolveTimelineShortcut, shouldCommitClipExchange, shouldToggleTimelineSelection } from '../../node_modules/.cache/amv-timeline-tests/timelineInteraction.js';
import { canDropMediaOnTrack, fitTimelineZoom, isTimelineDrag, timelineClipPixelGeometry, timelineFramePositionLabel, timelinePointerSeconds, timelineRulerStep, timelineSnapToleranceSeconds, timelineStartFromPointerDelta, zoomAtPointer } from '../../node_modules/.cache/amv-timeline-tests/timelineDrag.js';
import { applyTimelineRows, canDropTimelineClip, canSetTimelineClipRange, commitTimelineDrop, dropTimelineClip, planTimelineDrop, snapTimelineStillEnd, toTimelineRows, validateTimelineDocument } from '../../node_modules/.cache/amv-timeline-tests/timelineEditorAdapter.js';
import { resolveTimelineClipDropHit, resolveTimelineDropHit } from '../../node_modules/.cache/amv-timeline-tests/timelineDropHitTest.js';
import { clampWorkspaceTimelineHeight, getWorkspaceTimelineMaxHeight, getWorkspaceTimelineTargetHeight, minimumWorkspaceMainHeight } from '../../node_modules/.cache/amv-timeline-tests/timelineWorkspace.js';

const project = () => ({ id: 'p', name: 'P', resolution: '1080p', fps: 30, created_at: 0, modified_at: 0, schema_version: 2, media: [], timeline: { tracks: [{ id: 'v', name: 'Vidéo 1', kind: 'video', clips: [] }] } });
const video = (id = 'm', duration = 2.5) => ({ id, path: 'x.mp4', name: 'x.mp4', media_type: 'video', missing: false, metadata: { duration_seconds: duration } });
const clipAt = (id, mediaId, start, duration, sourceIn = 0, fps = 30) => ({ id, media_id: mediaId, start: { value: Math.round(start * fps), timebase_num: 1, timebase_den: fps }, source_in: { value: Math.round(sourceIn * fps), timebase_num: 1, timebase_den: fps }, duration: { value: Math.round(duration * fps), timebase_num: 1, timebase_den: fps } });

test('adds a clip using real duration, project frame rate, and media identity', () => {
  const result = addVideoToTimeline(project(), video('keep-id'));
  const clip = result.timeline.tracks[0].clips[0];
  assert.equal(clip.media_id, 'keep-id');
  assert.deepEqual(clip.start, { value: 0, timebase_num: 1, timebase_den: 30 });
  assert.deepEqual(clip.duration, { value: 75, timebase_num: 1, timebase_den: 30 });
  assert.equal(frameTimeToSeconds(clip.duration), 2.5);
});

const splitFixture = (kind = 'video', fps = 30) => {
  const source = kind === 'audio'
    ? { id: 'source', path: 'music.wav', name: 'music.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 20 } }
    : kind === 'image'
      ? { id: 'source', path: 'still.png', name: 'still.png', media_type: 'image', missing: false, metadata: { width: 6000, height: 4000 } }
      : video('source', 20);
  const original = { id: 'clip-left', media_id: 'source', start: { value: 2 * fps, timebase_num: 1, timebase_den: fps }, source_in: { value: 5 * fps, timebase_num: 1, timebase_den: fps }, duration: { value: 8 * fps, timebase_num: 1, timebase_den: fps }, opacity: 0.75 };
  const initial = { ...project(), fps, media: [source], timeline: { tracks: [
    { id: 'video-1', name: 'V1', kind: 'video', clips: kind === 'audio' ? [] : [original] },
    { id: 'audio-1', name: 'A1', kind: 'audio', clips: kind === 'audio' ? [original] : [] },
    { id: 'video-2', name: 'V2', kind: 'video', clips: [] },
  ] } };
  return { initial, original, trackId: kind === 'audio' ? 'audio-1' : 'video-1' };
};

test('inserts a detected shot with its precise source in and a whole-frame duration within its bounds', () => {
  const { initial, trackId } = splitFixture();
  const media = initial.media[0];
  const start = { value: 1_001_000, timebase_num: 1, timebase_den: 1_000_000 };
  const end = { ...start, value: 2_002_000 };
  const insert = (limits) => addMediaAtTime(initial, media, 3, true, 'video', trackId, undefined, limits);
  const result = insert({ start, end });
  const clip = result.timeline.tracks[0].clips[1];
  assert.equal(frameTimeToSeconds(clip.start), 10);
  assert.deepEqual(clip.source_in, start);
  assert.equal(frameTimeToSeconds(clip.duration), 1);
  assert.throws(() => insert({ start, end: { ...end, value: 20_000_001 } }), /limites du plan/);
  assert.throws(() => insert({ start, end: { ...end, value: 1_002_000 } }), /inférieure à une frame/);
  assert.equal(initial.timeline.tracks[0].clips.length, 1);
});

test('splits a video at an exact project frame and preserves source continuity and clip properties', () => {
  const { initial, trackId } = splitFixture();
  const plan = planTimelineClipSplit(initial, 'clip-left', 6);
  const next = splitTimelineClip(initial, plan, 'clip-right');
  const clips = next.timeline.tracks.find((track) => track.id === trackId).clips;
  assert.equal(clips.length, 2);
  assert.equal(clips[0].id, 'clip-left');
  assert.equal(clips[1].id, 'clip-right');
  assert.equal(frameTimeToSeconds(clips[0].start), 2);
  assert.equal(frameTimeToSeconds(clips[0].duration), 4);
  assert.equal(frameTimeToSeconds(clips[1].start), 6);
  assert.equal(frameTimeToSeconds(clips[1].source_in), 9);
  assert.equal(frameTimeToSeconds(clips[1].duration), 4);
  assert.equal(clips[1].media_id, clips[0].media_id);
  assert.equal(clips[1].opacity, 0.75);
  assert.equal(next.timeline.tracks.length, initial.timeline.tracks.length);
  assert.deepEqual(next.timeline.tracks[1], initial.timeline.tracks[1]);
});

test('a repeated click at the same split boundary cannot create duplicate zero-length clips', () => {
  const { initial } = splitFixture();
  const once = splitTimelineClip(initial, planTimelineClipSplit(initial, 'clip-left', 6), 'right');
  assert.throws(() => planTimelineClipSplit(once, 'right', 6), /au moins une image/);
  assert.equal(once.timeline.tracks[0].clips.length, 2);
  assert.equal(frameTimeToSeconds(once.timeline.tracks[0].clips[1].duration), 4);
});

test('splits audio continuously and splits an image without source-time advancement or a source-duration limit', () => {
  for (const kind of ['audio', 'image']) {
    const { initial, original, trackId } = splitFixture(kind);
    const next = splitTimelineClip(initial, planTimelineClipSplit(initial, 'clip-left', 7.25), 'clip-right');
    const clips = next.timeline.tracks.find((track) => track.id === trackId).clips;
    const cut = Math.round(7.25 * initial.fps) / initial.fps;
    assert.equal(frameTimeToSeconds(clips[0].duration), cut - 2);
    assert.equal(frameTimeToSeconds(clips[1].start), cut);
    assert.equal(frameTimeToSeconds(clips[1].duration), 10 - cut);
    assert.ok(Math.abs(frameTimeToSeconds(clips[1].source_in) - (kind === 'image' ? frameTimeToSeconds(original.source_in) : 5 + cut - 2)) < 1e-12);
  }
});

test('splits trimmed clips and supports successive cuts without changing total timeline or source duration', () => {
  const { initial, trackId } = splitFixture('video', 24);
  const trimmed = { ...initial, timeline: { tracks: initial.timeline.tracks.map((track) => track.id !== trackId ? track : {
    ...track, clips: [{ ...track.clips[0], start: { value: 48, timebase_num: 1, timebase_den: 24 }, source_in: { value: 120, timebase_num: 1, timebase_den: 24 }, duration: { value: 192, timebase_num: 1, timebase_den: 24 } }],
  }) } };
  const firstCut = splitTimelineClip(trimmed, planTimelineClipSplit(trimmed, 'clip-left', 7), 'cut-1');
  const secondCut = splitTimelineClip(firstCut, planTimelineClipSplit(firstCut, 'cut-1', 9), 'cut-2');
  const clips = secondCut.timeline.tracks.find((track) => track.id === trackId).clips;
  assert.deepEqual(clips.map((clip) => frameTimeToSeconds(clip.start)), [2, 7, 9]);
  assert.deepEqual(clips.map((clip) => frameTimeToSeconds(clip.source_in)), [5, 10, 12]);
  assert.equal(clips.reduce((total, clip) => total + frameTimeToSeconds(clip.duration), 0), 8);
  assert.equal(clips.at(-1).start.value * clips.at(-1).start.timebase_num / clips.at(-1).start.timebase_den, 9);
});

test('preserves a non-project-frame rational source offset exactly and never expands beyond a known source range', () => {
  const { initial } = splitFixture();
  const rationalOffset = { ...initial, timeline: { tracks: initial.timeline.tracks.map((track) => track.id !== 'video-1' ? track : ({
    ...track, clips: [{ ...track.clips[0], source_in: { value: 1001, timebase_num: 1, timebase_den: 24000 } }],
  })) } };
  const split = splitTimelineClip(rationalOffset, planTimelineClipSplit(rationalOffset, 'clip-left', 6), 'rational-right');
  assert.deepEqual(split.timeline.tracks[0].clips[1].source_in, { value: 97001, timebase_num: 1, timebase_den: 24000 });
  const outOfBounds = { ...rationalOffset, media: [{ ...rationalOffset.media[0], metadata: { duration_seconds: 7 } }] };
  assert.throws(() => planTimelineClipSplit(outOfBounds, 'clip-left', 6), /durée disponible/);
});

test('rejects cuts at either edge, outside the clip, too close to an edge, invalid frames, and duplicate ids without mutation', () => {
  const { initial } = splitFixture();
  for (const time of [0, 2, 10, 10.2, -1, Number.NaN]) assert.throws(() => planTimelineClipSplit(initial, 'clip-left', time));
  const tiny = { ...initial, timeline: { tracks: initial.timeline.tracks.map((track) => track.id !== 'video-1' ? track : ({
    ...track, clips: [{ ...track.clips[0], duration: { value: 1, timebase_num: 1, timebase_den: 30 } }],
  })) } };
  assert.throws(() => planTimelineClipSplit(tiny, 'clip-left', 2 + 1 / 30));
  assert.throws(() => planTimelineClipSplit({ ...initial, fps: 29.971 }, 'clip-left', 6));
  assert.throws(() => splitTimelineClip(initial, planTimelineClipSplit(initial, 'clip-left', 6), 'clip-left'));
  assert.equal(initial.timeline.tracks[0].clips.length, 1);
});

test('quantizes pointer cuts consistently after horizontal scroll at manual and fitted zoom levels', () => {
  const { initial } = splitFixture('video', 24);
  const viewportLeft = 350;
  for (const zoom of [0.12, 0.25, 1, 4]) {
    for (const scrollLeft of [0, 420, 1900]) {
      const pixelsPerSecond = 100 * zoom;
      const editAreaLeft = viewportLeft;
      const expectedFrame = 171; // 7.125 s on a 24 fps project.
      const pointerX = editAreaLeft + 158 - scrollLeft + (expectedFrame / initial.fps) * pixelsPerSecond;
      const cutFrame = timelineCutFrameAtPointer(pointerX, editAreaLeft, scrollLeft, 158, pixelsPerSecond, initial.fps);
      const seconds = cutFrame / initial.fps;
      const plan = planTimelineClipSplit(initial, 'clip-left', seconds);
      assert.equal(plan.cutFrame, expectedFrame);
      assert.equal(frameTimeToSeconds(plan.rightStart), expectedFrame / initial.fps);
    }
  }
});

test('supports project frame grids at 24, 25, 30, and 60 fps and preserves cuts through project serialization', () => {
  for (const fps of [24, 25, 30, 60]) {
    const { initial, trackId } = splitFixture('video', fps);
    const cut = 6.137;
    const plan = planTimelineClipSplit(initial, 'clip-left', cut);
    const result = splitTimelineClip(initial, plan, `right-${fps}`);
    const reopened = JSON.parse(JSON.stringify(result));
    assert.deepEqual(reopened, result);
    const clips = reopened.timeline.tracks.find((track) => track.id === trackId).clips;
    const cutTime = Math.round(cut * fps) / fps;
    assert.equal(frameTimeToSeconds(clips[1].start), cutTime);
    assert.ok(Math.abs(frameTimeToSeconds(clips[0].duration) + frameTimeToSeconds(clips[1].duration) - 8) < 1e-12);
    assert.ok(Math.abs(clips[1].source_in.value * clips[1].source_in.timebase_num / clips[1].source_in.timebase_den - (5 + cutTime - 2)) < 1e-12);
  }
});

test('splitting a clip on a dynamic video track leaves every other track and clip untouched', () => {
  const { initial } = splitFixture();
  const dynamicClip = { ...initial.timeline.tracks[0].clips[0], id: 'v3-clip', start: { value: 60, timebase_num: 1, timebase_den: 30 } };
  const dynamic = { ...initial, timeline: { tracks: [...initial.timeline.tracks, { id: 'video-3', name: 'V3', kind: 'video', clips: [dynamicClip] }] } };
  const result = splitTimelineClip(dynamic, planTimelineClipSplit(dynamic, 'v3-clip', 3), 'v3-right');
  assert.deepEqual(result.timeline.tracks.slice(0, 3), dynamic.timeline.tracks.slice(0, 3));
  assert.equal(result.timeline.tracks[3].clips.length, 2);
  assert.equal(result.timeline.tracks.length, dynamic.timeline.tracks.length);
});

test('timeline undo and redo restore cuts and clear stale history after unrelated timeline edits', () => {
  const { initial } = splitFixture();
  const history = new TimelineHistory(initial);
  const cut = splitTimelineClip(initial, planTimelineClipSplit(initial, 'clip-left', 6), 'clip-right');
  history.record(initial, cut);
  const undone = history.undo(cut);
  assert.equal(undone.timeline.tracks[0].clips.length, 1);
  assert.equal(history.canRedo(undone), true);
  const redone = history.redo(undone);
  assert.equal(redone.timeline.tracks[0].clips.length, 2);
  const metadataOnlySave = { ...cut, modified_at: 123 };
  assert.equal(history.canUndo(metadataOnlySave), true);
  const externalChange = { ...redone, timeline: { tracks: redone.timeline.tracks.map((track) => ({ ...track, clips: track.clips.filter((clip) => clip.id !== 'clip-right') })) } };
  assert.equal(history.sync(externalChange), true);
  assert.equal(history.canUndo(externalChange), false);
  assert.equal(history.canRedo(externalChange), false);
});

test('media-library clip insertion is one undoable project snapshot and redo restores it', () => {
  const initial = { ...project(), media: [video()] };
  const inserted = addMediaAtTime(initial, initial.media[0], 0, true);
  const history = new TimelineHistory(initial);
  history.record(initial, inserted);
  const undone = history.undo(inserted);
  assert.equal(undone.timeline.tracks[0].clips.length, 0);
  assert.equal(undone.media.length, 1);
  const redone = history.redo(undone);
  assert.equal(redone.timeline.tracks[0].clips.length, 1);
  assert.equal(redone.media[0].id, initial.media[0].id);
});

test('removing media and its multiple clips is atomic and undo restores media references', () => {
  const source = video();
  const initial = {
    ...project(),
    media: [source],
    timeline: { tracks: [{ id: 'v', name: 'Vidéo 1', kind: 'video', clips: [clipAt('one', source.id, 0, 1), clipAt('two', source.id, 2, 1)] }] },
  };
  const removed = removeMediaAndClips(initial, source.id);
  const history = new TimelineHistory(initial);
  history.record(initial, removed);
  const undone = history.undo(removed);
  assert.deepEqual(undone.media, [source]);
  assert.deepEqual(undone.timeline, initial.timeline);
  const redone = history.redo(undone);
  assert.equal(redone.media.length, 0);
  assert.equal(redone.timeline.tracks[0].clips.length, 0);
});

test('a no-op transaction does not alter undo or redo branches', () => {
  const initial = project();
  const inserted = addMediaAtTime(initial, video(), 0, true);
  const history = new TimelineHistory(initial);
  history.record(initial, inserted);
  const undone = history.undo(inserted);
  history.record(undone, undone);
  assert.equal(history.canRedo(), true);
  assert.equal(history.canUndo(), false);
});

test('timeline tools route action clicks and keyboard shortcuts without intercepting modified or alternate keys', () => {
  assert.deepEqual(resolveTimelineActionClick('select', 'clip-a', 3), { type: 'select', clipId: 'clip-a' });
  assert.deepEqual(resolveTimelineActionClick('blade', 'clip-a', 3), { type: 'split', clipId: 'clip-a', time: 3 });
  assert.equal(resolveTimelineShortcut({ key: 'b' }), 'blade');
  assert.equal(resolveTimelineShortcut({ key: 'B' }), 'blade');
  assert.equal(resolveTimelineShortcut({ key: 'v' }), 'select');
  assert.equal(resolveTimelineShortcut({ key: 'b', ctrlKey: true }), 'split');
  assert.equal(resolveTimelineShortcut({ key: 'z', ctrlKey: true }), 'undo');
  assert.equal(resolveTimelineShortcut({ key: 'z', ctrlKey: true, shiftKey: true }), 'redo');
  assert.equal(resolveTimelineShortcut({ key: 'y', ctrlKey: true }), 'redo');
  assert.equal(resolveTimelineShortcut({ key: 'b', altKey: true }), null);
  assert.equal(resolveTimelineShortcut({ key: 'v', metaKey: true }), null);
  assert.equal(resolveTimelineShortcut({ key: 'b', shiftKey: true }), null);
});

test('appends a video after existing clips and creates a video track when absent', () => {
  const initial = addVideoToTimeline(project(), video('first', 1));
  const second = addVideoToTimeline(initial, video('second', 1.25));
  assert.equal(second.timeline.tracks[0].clips[1].start.value, 30);
  const noTrack = project(); noTrack.timeline.tracks = [];
  assert.equal(addVideoToTimeline(noTrack, video()).timeline.tracks[0].name, 'V1');
});

test('creates successive tracks with stable ids and preserves order in per-kind names', () => {
  let doc = { ...project(), timeline: { tracks: [
    { id: 'original-video', name: 'Vidéo 1', kind: 'video', clips: [] },
    { id: 'original-audio', name: 'Audio 1', kind: 'audio', clips: [] },
  ] } };
  doc = createTimelineTrack(doc, 'video');
  doc = createTimelineTrack(doc, 'video');
  doc = createTimelineTrack(doc, 'audio');
  doc = createTimelineTrack(doc, 'audio');
  assert.deepEqual(doc.timeline.tracks.map((track) => `${track.kind}:${track.name}`), [
    'video:V1', 'video:V2', 'video:V3', 'audio:A1', 'audio:A2', 'audio:A3',
  ]);
  assert.equal(doc.timeline.tracks.find((track) => track.id === 'original-video').name, 'V3');
  assert.equal(doc.timeline.tracks.find((track) => track.id === 'original-audio').name, 'A1');
  assert.equal(new Set(doc.timeline.tracks.map((track) => track.id)).size, 6);
  assert.equal(new Set(doc.timeline.tracks.map((track) => track.name)).size, 6);
});

test('zero, one, three and ten audio tracks retain stable ids and renumber after deletion', () => {
  for (const count of [0, 1, 3, 10]) {
    let doc = { ...project(), timeline: { tracks: [] } };
    for (let index = 0; index < count; index += 1) doc = createTimelineTrack(doc, 'audio');
    const originalIds = doc.timeline.tracks.map((track) => track.id);
    assert.equal(new Set(originalIds).size, count);
    assert.deepEqual(doc.timeline.tracks.map((track) => track.name), Array.from({ length: count }, (_, index) => `A${index + 1}`));
    if (count >= 3) {
      doc = removeTimelineTrack(doc, originalIds[1]);
      assert.deepEqual(doc.timeline.tracks.map((track) => track.name), Array.from({ length: count - 1 }, (_, index) => `A${index + 1}`));
      assert.deepEqual(doc.timeline.tracks.map((track) => track.id), originalIds.filter((_, index) => index !== 1));
    }
  }
});

test('multi-track edit sequence preserves identities, names and clips through reorder, deletion, transfer and project reload', () => {
  const image = { id: 'image', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const audio = { id: 'song', path: 'song.wav', name: 'song.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 30 } };
  let doc = { ...project(), media: [image, audio], timeline: { tracks: [] } };
  for (let index = 0; index < 5; index += 1) doc = createTimelineTrack(doc, 'audio');
  doc = createTimelineTrack(doc, 'video');
  doc = createTimelineTrack(doc, 'video');
  const sourceVideo = doc.timeline.tracks.find((track) => track.name === 'V1');
  const targetVideo = doc.timeline.tracks.find((track) => track.name === 'V2');
  const audioTwo = doc.timeline.tracks.find((track) => track.name === 'A2');
  const audioFour = doc.timeline.tracks.find((track) => track.name === 'A4');
  assert.ok(sourceVideo && targetVideo && audioTwo && audioFour);

  doc = addMediaAtTime(doc, image, 0, false, 'video', sourceVideo.id);
  doc = addMediaAtTime(doc, audio, 0, false, 'audio', audioFour.id);
  doc = removeTimelineTrack(doc, audioTwo.id);
  const reorderedIds = [sourceVideo.id, targetVideo.id, ...doc.timeline.tracks.filter((track) => track.kind === 'audio').map((track) => track.id)];
  doc = reorderTimelineTracks(doc, reorderedIds);

  const imageClip = doc.timeline.tracks.find((track) => track.id === sourceVideo.id)?.clips[0];
  assert.ok(imageClip);
  const transfer = commitTimelineDrop(doc, imageClip.id, planTimelineDrop(doc, imageClip.id, targetVideo.id, null, null, 8));
  assert.equal(transfer.error, null);
  doc = transfer.project;

  const serialized = JSON.parse(JSON.stringify(doc));
  assert.deepEqual(serialized.timeline.tracks.map((track) => track.id), reorderedIds);
  assert.deepEqual(serialized.timeline.tracks.map((track) => track.name), ['V1', 'V2', 'A1', 'A2', 'A3', 'A4']);
  assert.equal(serialized.timeline.tracks.find((track) => track.id === sourceVideo.id).clips.length, 0);
  const moved = serialized.timeline.tracks.find((track) => track.id === targetVideo.id).clips[0];
  assert.equal(moved.id, imageClip.id);
  assert.equal(moved.media_id, image.id);
  assert.equal(moved.duration.value, imageClip.duration.value);
  assert.deepEqual(moved.source_in, imageClip.source_in);
  assert.equal(serialized.timeline.tracks.find((track) => track.id === audioFour.id).clips[0].media_id, audio.id);
});

test('timeline workspace modes allocate from measured height and restore the prior layout within available bounds', () => {
  for (const bodyHeight of [610, 660, 720, 1000, 1360]) {
    const normalMax = getWorkspaceTimelineMaxHeight(bodyHeight, 'normal');
    const montageMax = getWorkspaceTimelineMaxHeight(bodyHeight, 'montage');
    const expandedMax = getWorkspaceTimelineMaxHeight(bodyHeight, 'maximized');
    assert.ok(normalMax >= 220);
    assert.ok(montageMax >= normalMax);
    assert.ok(expandedMax >= montageMax);
    assert.equal(expandedMax + minimumWorkspaceMainHeight('maximized') + 9 + 12, Math.max(bodyHeight, 421));
    assert.equal(getWorkspaceTimelineTargetHeight('maximized', expandedMax, 245), expandedMax);
    assert.equal(getWorkspaceTimelineTargetHeight('normal', normalMax, 245), Math.min(245, normalMax));
  }
});

test('timeline resize bounds do not snap pointer movement back to a workspace target', () => {
  const max = getWorkspaceTimelineMaxHeight(900, 'maximized');
  const slowMoves = [max - 1, max - 2, max - 3, max - 4];
  assert.deepEqual(slowMoves.map((height) => clampWorkspaceTimelineHeight(height, max)), slowMoves);
  const fastMove = clampWorkspaceTimelineHeight(180, max);
  assert.equal(fastMove, 220);
  assert.equal(clampWorkspaceTimelineHeight(max + 40, max), max);
  for (const mode of ['normal', 'montage', 'maximized']) {
    const modeMax = getWorkspaceTimelineMaxHeight(900, mode);
    const dragged = Math.min(420, modeMax);
    assert.equal(clampWorkspaceTimelineHeight(dragged, modeMax), dragged);
  }
});

test('micro vertical movement near a track edge stays on the rendered track instead of creating a phantom one', () => {
  const rows = [
    { trackId: 'V1', top: 100, bottom: 164 },
    { trackId: 'V2', top: 164, bottom: 228 },
  ];
  for (const y of [150, 154, 158, 160, 162, 163]) {
    assert.deepEqual(resolveTimelineDropHit(rows, y), { type: 'track', trackId: 'V1', index: 0 }, `pointer y=${y}`);
  }
  assert.deepEqual(resolveTimelineDropHit(rows, 164), { type: 'track', trackId: 'V2', index: 1 });
  assert.deepEqual(resolveTimelineDropHit(rows, 165), { type: 'track', trackId: 'V2', index: 1 });
});

test('automatic track insertion is limited to actual gaps or space outside rendered rows', () => {
  const rows = [
    { trackId: 'V1', top: 100, bottom: 164 },
    { trackId: 'V2', top: 172, bottom: 236 },
  ];
  assert.deepEqual(resolveTimelineDropHit(rows, 168), { type: 'insert', insertTrackIndex: 1 });
  assert.deepEqual(resolveTimelineDropHit(rows, 90), { type: 'insert', insertTrackIndex: 0 });
  assert.deepEqual(resolveTimelineDropHit(rows, 240), { type: 'insert', insertTrackIndex: 2 });
  assert.deepEqual(resolveTimelineDropHit([], 90), { type: 'insert', insertTrackIndex: 0 });
  const timelineRows = [
    { trackId: 'V1', top: 100, bottom: 164 },
    { trackId: 'V2', top: 168, bottom: 232 },
  ];
  assert.deepEqual(resolveTimelineDropHit(timelineRows, 163), { type: 'track', trackId: 'V1', index: 0 });
  assert.deepEqual(resolveTimelineDropHit(timelineRows, 166), { type: 'insert', insertTrackIndex: 1 });
  assert.deepEqual(resolveTimelineDropHit(timelineRows, 168), { type: 'track', trackId: 'V2', index: 1 });
});

test('pointerdown/move/up sequence near a clip edge cannot insert a neighboring row unless Alt explicitly opts in', () => {
  const rows = [
    { trackId: 'V1', top: 100, bottom: 164 },
    { trackId: 'V2', top: 168, bottom: 232 },
    { trackId: 'V3', top: 236, bottom: 300 },
  ];
  assert.deepEqual(resolveTimelineDropHit(rows, 166), { type: 'insert', insertTrackIndex: 1 }, 'the previous pointer-only hit test reproduces the accidental insertion');
  const surface = new EventTarget();
  let dragging = false;
  let hit = null;
  surface.addEventListener('pointerdown', () => { dragging = true; });
  const trackPointer = (event) => {
    if (dragging) hit = resolveTimelineClipDropHit(rows, event.clientY, 'V1', event.altKey);
  };
  surface.addEventListener('pointermove', trackPointer);
  surface.addEventListener('pointerup', (event) => {
    trackPointer(event);
    dragging = false;
  });
  const dispatchPointer = (type, clientY, altKey = false) => {
    const event = new Event(type);
    Object.defineProperties(event, {
      clientY: { value: clientY },
      altKey: { value: altKey },
    });
    surface.dispatchEvent(event);
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    dispatchPointer('pointerdown', 161);
    for (const y of [163, 165, 167, 164, 166, 162, 167]) {
      dispatchPointer('pointermove', y);
      assert.deepEqual(hit, { type: 'track', trackId: 'V1', index: 0 }, `pointer y=${y}`);
    }
    dispatchPointer('pointerup', 167);
    assert.deepEqual(hit, { type: 'track', trackId: 'V1', index: 0 });
  }
  dispatchPointer('pointerdown', 161);
  dispatchPointer('pointermove', 169);
  dispatchPointer('pointerup', 169);
  assert.deepEqual(hit, { type: 'track', trackId: 'V2', index: 1 });
  dispatchPointer('pointerdown', 161);
  dispatchPointer('pointermove', 166, true);
  dispatchPointer('pointerup', 166, true);
  assert.deepEqual(hit, { type: 'insert', insertTrackIndex: 1 });
  dispatchPointer('pointerdown', 161);
  dispatchPointer('pointermove', 234);
  dispatchPointer('pointerup', 234);
  assert.deepEqual(hit, { type: 'insert', insertTrackIndex: 2 }, 'reaching a non-adjacent gap is a clear insertion gesture');
  const scrolledRows = rows.map((row) => ({ ...row, top: row.top - 120, bottom: row.bottom - 120 }));
  assert.deepEqual(resolveTimelineClipDropHit(scrolledRows, 46, 'V1'), { type: 'track', trackId: 'V1', index: 0 });
});

test('resolved micro-drop, accepted transfer, cancellation and new-track creation commit coherently', () => {
  const image = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const clip = {
    id: 'still-clip', media_id: image.id,
    start: { value: 0, timebase_num: 1, timebase_den: 30 },
    source_in: { value: 0, timebase_num: 1, timebase_den: 30 },
    duration: { value: 60, timebase_num: 1, timebase_den: 30 },
  };
  const original = {
    ...project(), media: [image], timeline: { tracks: [
      { id: 'V1', name: 'V1', kind: 'video', clips: [clip] },
      { id: 'V2', name: 'V2', kind: 'video', clips: [] },
    ] },
  };

  for (const y of [150, 154, 158, 160, 162, 163, 165, 166, 167]) {
    const hit = resolveTimelineClipDropHit([
      { trackId: 'V1', top: 100, bottom: 164 },
      { trackId: 'V2', top: 168, bottom: 232 },
    ], y, 'V1');
    assert.equal(hit?.type, 'track');
    assert.equal(hit?.trackId, 'V1');
    const preview = planTimelineDrop(original, clip.id, hit.trackId, null, null, 0);
    const dropped = commitTimelineDrop(original, clip.id, preview);
    assert.equal(dropped.error, null);
    assert.equal(dropped.project.timeline.tracks.length, 2);
    assert.equal(dropped.project.timeline.tracks[0].clips[0].id, clip.id);
  }

  const occupiedClip = {
    ...clip,
    id: 'other-still-clip',
    start: { value: 90, timebase_num: 1, timebase_den: 30 },
  };
  const occupiedProject = {
    ...original,
    timeline: { tracks: [{ ...original.timeline.tracks[0], clips: [clip, occupiedClip] }, original.timeline.tracks[1]] },
  };
  const edgeHit = resolveTimelineClipDropHit([
    { trackId: 'V1', top: 100, bottom: 164 },
    { trackId: 'V2', top: 168, bottom: 232 },
  ], 166, 'V1');
  assert.equal(edgeHit?.type, 'track');
  const refusedPlan = planTimelineDrop(occupiedProject, clip.id, edgeHit.trackId, null, null, 2.5);
  assert.equal(refusedPlan?.valid, false);
  const refusedDrop = commitTimelineDrop(occupiedProject, clip.id, refusedPlan);
  assert.ok(refusedDrop.error);
  assert.equal(refusedDrop.project, occupiedProject);
  assert.equal(refusedDrop.project.timeline.tracks.length, 2);

  const previewOnV2 = planTimelineDrop(original, clip.id, 'V2', null, null, 0);
  assert.equal(previewOnV2?.valid, true);
  // Escape/cancel discards the preview plan; it must not commit an insertion or a transfer.
  const cancelled = commitTimelineDrop(original, clip.id, null);
  assert.equal(cancelled.project, original);
  assert.equal(cancelled.project.timeline.tracks.length, 2);

  const target = resolveTimelineDropHit([
    { trackId: 'V1', top: 100, bottom: 164 },
    { trackId: 'V2', top: 164, bottom: 228 },
  ], 180);
  assert.equal(target?.type, 'track');
  const transfer = commitTimelineDrop(original, clip.id, planTimelineDrop(original, clip.id, target.trackId, null, null, 0));
  assert.equal(transfer.error, null);
  assert.equal(transfer.project.timeline.tracks[0].clips.length, 0);
  assert.equal(transfer.project.timeline.tracks[1].clips[0].id, clip.id);

  const creationHit = resolveTimelineClipDropHit([
    { trackId: 'V1', top: 100, bottom: 164 },
    { trackId: 'V2', top: 168, bottom: 232 },
  ], 166, 'V1', true);
  assert.deepEqual(creationHit, { type: 'insert', insertTrackIndex: 1 });
  const creation = commitTimelineDrop(original, clip.id, planTimelineDrop(original, clip.id, null, null, null, 0, 0, 0.12, creationHit.insertTrackIndex));
  assert.equal(creation.error, null);
  assert.equal(creation.project.timeline.tracks.length, 3);
  assert.equal(creation.project.timeline.tracks.find((track) => track.clips.some((item) => item.id === clip.id))?.clips.length, 1);
});

test('visual tracks can contain a video and a still image at the same timeline position', () => {
  const image = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const videoMedia = video('video', 4);
  let doc = { ...project(), media: [videoMedia, image] };
  doc = createTimelineTrack(doc, 'video');
  const v1 = doc.timeline.tracks.find((track) => track.name === 'V1');
  const v2 = doc.timeline.tracks.find((track) => track.name === 'V2');
  doc = addMediaAtTime(doc, videoMedia, 0, false, 'video', v1.id);
  doc = addMediaAtTime(doc, image, 0, false, 'video', v2.id);
  assert.equal(validateTimelineDocument(doc).valid, true);
  assert.equal(v1.clips.length, 0);
  assert.equal(doc.timeline.tracks.find((track) => track.id === v1.id).clips[0].media_id, 'video');
  assert.equal(doc.timeline.tracks.find((track) => track.id === v2.id).clips[0].media_id, 'still');
});

test('adding a missing media kind creates its real track in the proper group without losing existing tracks', () => {
  const audio = { id: 'aud', path: 'x.wav', name: 'x.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 4 } };
  const visual = video('vid', 2);
  let doc = { ...project(), media: [audio, visual], timeline: { tracks: [] } };
  doc = addMediaAtTime(doc, audio, 0);
  const audioId = doc.timeline.tracks[0].id;
  doc = addMediaAtTime(doc, visual, 0);
  assert.deepEqual(doc.timeline.tracks.map((track) => `${track.kind}:${track.name}`), ['video:V1', 'audio:A1']);
  assert.equal(doc.timeline.tracks.find((track) => track.id === audioId).clips[0].media_id, 'aud');
  assert.equal(doc.timeline.tracks.find((track) => track.kind === 'video').clips[0].media_id, 'vid');
});

test('dynamic tracks support image and audio transfers while preserving clip identity and source range', () => {
  const image = { id: 'image', path: 'x.png', name: 'x.png', media_type: 'image', missing: false };
  const audio = { id: 'audio', path: 'x.wav', name: 'x.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 20 } };
  let doc = { ...project(), media: [image, audio] };
  doc = createTimelineTrack(doc, 'video');
  doc = createTimelineTrack(doc, 'audio');
  doc = createTimelineTrack(doc, 'audio');
  const [v2, v1, a1, a2] = doc.timeline.tracks;
  doc = addMediaAtTime(doc, image, 0, false, 'video', v1.id);
  doc = addMediaAtTime(doc, audio, 3, false, 'audio', a1.id);
  const imageClip = doc.timeline.tracks.find((track) => track.id === v1.id).clips[0];
  const audioClip = doc.timeline.tracks.find((track) => track.id === a1.id).clips[0];
  const movedImage = dropTimelineClip(doc, imageClip.id, v2.id, 0);
  const movedAudio = dropTimelineClip(movedImage, audioClip.id, a2.id, 3);
  const movedImageClip = movedAudio.timeline.tracks.find((track) => track.id === v2.id).clips[0];
  const movedAudioClip = movedAudio.timeline.tracks.find((track) => track.id === a2.id).clips[0];
  assert.equal(movedImageClip.id, imageClip.id);
  assert.equal(movedImageClip.media_id, imageClip.media_id);
  assert.deepEqual(movedImageClip.source_in, imageClip.source_in);
  assert.deepEqual(movedImageClip.duration, imageClip.duration);
  assert.equal(movedAudioClip.id, audioClip.id);
  assert.deepEqual(movedAudioClip.source_in, audioClip.source_in);
  assert.deepEqual(movedAudioClip.duration, audioClip.duration);
});

test('track removal is safe: empty tracks delete directly, populated tracks require confirmation and keep media sources', () => {
  const media = video('source', 5);
  let doc = { ...project(), media: [media], timeline: { tracks: [
    { id: 'V1', name: 'V1', kind: 'video', clips: [] },
    { id: 'V2', name: 'V2', kind: 'video', clips: [] },
    { id: 'A1', name: 'A1', kind: 'audio', clips: [] },
  ] } };
  assert.equal(removeTimelineTrack(doc, 'V2').timeline.tracks.some((track) => track.id === 'V2'), false);
  doc = { ...doc, timeline: { tracks: doc.timeline.tracks.map((track) => track.id === 'V2' ? {
    ...track,
    clips: [{ id: 'clip-v2', media_id: media.id, start: { value: 0, timebase_num: 1, timebase_den: 30 }, source_in: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 60, timebase_num: 1, timebase_den: 30 } }],
  } : track) } };
  const beforeCancel = JSON.stringify(doc);
  assert.equal(planTimelineTrackRemoval(doc, 'V2').clipCount, 1);
  assert.throws(() => removeTimelineTrack(doc, 'V2'), /Confirmation requise/);
  assert.equal(JSON.stringify(doc), beforeCancel);
  const confirmed = removeTimelineTrack(doc, 'V2', true);
  assert.equal(confirmed.timeline.tracks.some((track) => track.id === 'V2'), false);
  assert.deepEqual(confirmed.media, doc.media);
  assert.equal(confirmed.timeline.tracks.find((track) => track.id === 'V1').clips.length, 0);
  assert.equal(doc.timeline.tracks.find((track) => track.id === 'V2').clips.length, 1);
});

test('a trackless project remains empty in the view and the last real track can be removed', () => {
  const doc = { ...project(), timeline: { tracks: [] } };
  const displayed = timelineTracksForDisplay(doc.timeline.tracks);
  assert.deepEqual(displayed, []);
  assert.deepEqual(doc.timeline.tracks, []);
  const legacyTracks = [
    { id: 'legacy-audio', name: 'Audio 1', kind: 'audio', clips: [] },
    { id: 'legacy-video', name: 'Vidéo 1', kind: 'video', clips: [] },
  ];
  const displayedLegacyTracks = timelineTracksForDisplay(legacyTracks);
  assert.deepEqual(displayedLegacyTracks.map((track) => timelineTrackDisplayName(track, displayedLegacyTracks)), ['A1', 'V1']);
  assert.deepEqual(legacyTracks.map((track) => track.id), ['legacy-audio', 'legacy-video']);
  const onlyTrack = { ...doc, timeline: { tracks: [{ id: 'only-v', name: 'V1', kind: 'video', clips: [] }] } };
  assert.deepEqual(removeTimelineTrack(onlyTrack, 'only-v').timeline.tracks, []);
});

test('first media drop creates exactly one compatible track at the requested insertion position', () => {
  const image = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const audio = { id: 'aud', path: 'x.wav', name: 'x.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 6 } };
  let doc = { ...project(), media: [image, audio], timeline: { tracks: [] } };
  doc = addMediaAtTime(doc, image, 3.25, false, 'video', undefined, 0);
  assert.equal(doc.timeline.tracks.length, 1);
  assert.equal(doc.timeline.tracks[0].kind, 'video');
  assert.equal(doc.timeline.tracks[0].name, 'V1');
  assert.equal(doc.timeline.tracks[0].clips[0].start.value, 98);
  doc = addMediaAtTime(doc, audio, 1.5, false, 'audio', undefined, 0);
  assert.deepEqual(doc.timeline.tracks.map(track => `${track.kind}:${track.name}`), ['audio:A1', 'video:V1']);
  assert.equal(doc.timeline.tracks[0].clips[0].media_id, 'aud');
  assert.equal(doc.timeline.tracks[1].clips[0].media_id, 'still');
  assert.equal(timelineTracksForDisplay(doc.timeline.tracks).length, 2);
});

test('media insertion can create compatible rows above, between, or below a mixed track order', () => {
  const image = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const audio = { id: 'aud', path: 'x.wav', name: 'x.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 10 } };
  const movie = video('movie', 10);
  let doc = { ...project(), media: [movie, image, audio], timeline: { tracks: [
    { id: 'visual-top', name: 'V1', kind: 'video', clips: [] },
    { id: 'audio-mid', name: 'A1', kind: 'audio', clips: [] },
    { id: 'visual-bottom', name: 'V2', kind: 'video', clips: [] },
  ] } };
  doc = addMediaAtTime(doc, movie, 2, false, 'video', undefined, 0);
  doc = addMediaAtTime(doc, image, 3, false, 'video', undefined, 2);
  doc = addMediaAtTime(doc, audio, 4, false, 'audio', undefined, doc.timeline.tracks.length);
  assert.deepEqual(doc.timeline.tracks.map(track => track.kind), ['video', 'video', 'video', 'audio', 'video', 'audio']);
  assert.equal(doc.timeline.tracks[0].clips[0].media_id, 'movie');
  assert.equal(doc.timeline.tracks[2].clips[0].media_id, 'still');
  assert.equal(doc.timeline.tracks[5].clips[0].media_id, 'aud');
  assert.equal(validateTimelineDocument(doc).valid, true);
});

test('video six can be reordered to the top and mixed audio moves preserve video layer order and clip data', () => {
  let doc = { ...project(), timeline: { tracks: [
    ...Array.from({ length: 6 }, (_, index) => ({ id: `video-${index + 1}`, name: `V${index + 1}`, kind: 'video', clips: [] })),
    { id: 'audio-1', name: 'A1', kind: 'audio', clips: [] },
  ] } };
  const marker = { id: 'keep-clip', media_id: 'src', start: { value: 33, timebase_num: 1, timebase_den: 30 }, source_in: { value: 7, timebase_num: 1, timebase_den: 30 }, duration: { value: 90, timebase_num: 1, timebase_den: 30 } };
  doc.timeline.tracks.find(track => track.id === 'video-6').clips.push(marker);
  const ids = doc.timeline.tracks.map(track => track.id);
  ids.splice(0, 0, ids.splice(ids.indexOf('video-6'), 1)[0]);
  doc = reorderTimelineTracks(doc, ids);
  assert.equal(doc.timeline.tracks[0].id, 'video-6');
  assert.equal(doc.timeline.tracks[0].name, 'V1');
  assert.deepEqual(doc.timeline.tracks[0].clips[0], marker);
  const videoOrderBefore = doc.timeline.tracks.filter(track => track.kind === 'video').map(track => track.id);
  const mixedOrder = [...doc.timeline.tracks];
  mixedOrder.splice(2, 0, mixedOrder.splice(mixedOrder.findIndex(track => track.id === 'audio-1'), 1)[0]);
  doc = reorderTimelineTracks(doc, mixedOrder.map(track => track.id));
  assert.deepEqual(doc.timeline.tracks.map(track => track.id), ['video-6', 'video-1', 'audio-1', 'video-2', 'video-3', 'video-4', 'video-5']);
  assert.deepEqual(doc.timeline.tracks.filter(track => track.kind === 'video').map(track => track.id), videoOrderBefore);
  assert.equal(doc.timeline.tracks.find(track => track.id === 'audio-1').name, 'A1');
  assert.throws(() => reorderTimelineTracks(doc, ['video-6']), /chaque piste exactement une fois/);
});

test('a manual empty track can be inserted between mixed tracks and its order survives project JSON', () => {
  let doc = { ...project(), timeline: { tracks: [
    { id: 'v-top', name: 'V1', kind: 'video', clips: [] },
    { id: 'a-one', name: 'A1', kind: 'audio', clips: [] },
    { id: 'v-bottom', name: 'V2', kind: 'video', clips: [] },
  ] } };
  doc = createTimelineTrack(doc, 'audio', 2);
  assert.deepEqual(doc.timeline.tracks.map(track => `${track.id}:${track.name}`), ['v-top:V1', 'a-one:A1', `${doc.timeline.tracks[2].id}:A2`, 'v-bottom:V2']);
  assert.deepEqual(JSON.parse(JSON.stringify(doc)).timeline.tracks.map(track => track.id), doc.timeline.tracks.map(track => track.id));
  assert.deepEqual(timelineTracksForDisplay(doc.timeline.tracks).map(track => track.id), doc.timeline.tracks.map(track => track.id));
});

test('moving a clip into a new row is one atomic operation and preserves the clip and source timing', () => {
  const doc = interactionProject('video', 'image');
  const original = doc.timeline.tracks.find(track => track.id === 'V2').clips.find(clip => clip.id === 'moving');
  const plan = planTimelineDrop(doc, 'moving', null, null, null, 20, 20, 0.12, 2);
  assert.equal(plan.valid, true);
  assert.equal(plan.targetTrackId, null);
  assert.equal(plan.insertTrackIndex, 2);
  const committed = commitTimelineDrop(doc, 'moving', plan);
  assert.equal(committed.error, null);
  const occurrences = committed.project.timeline.tracks.flatMap(track => track.clips).filter(clip => clip.id === original.id);
  assert.equal(occurrences.length, 1);
  const destination = committed.project.timeline.tracks.find(track => track.clips.some(clip => clip.id === original.id));
  assert.equal(destination.kind, 'video');
  assert.equal(destination.clips[0].start.value, original.start.value);
  assert.deepEqual(destination.clips[0].source_in, original.source_in);
  assert.deepEqual(destination.clips[0].duration, original.duration);
  assert.equal(doc.timeline.tracks.find(track => track.id === 'V2').clips[0].id, original.id);
  assert.equal(validateTimelineDocument(committed.project).valid, true);
});

test('multipiste order, ids, types, clips and positions survive project serialization', () => {
  const image = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  let doc = { ...project(), media: [video('video', 10), image] };
  doc = createTimelineTrack(doc, 'video');
  const v1 = doc.timeline.tracks.find((track) => track.name === 'V1');
  const v2 = doc.timeline.tracks.find((track) => track.name === 'V2');
  doc = addMediaAtTime(doc, video('video', 10), 0, false, 'video', v1.id);
  doc = addMediaAtTime(doc, image, 0, false, 'video', v2.id);
  const beforeRows = toTimelineRows(doc);
  const reopened = JSON.parse(JSON.stringify(doc));
  assert.deepEqual(reopened.timeline.tracks.map(({ id, kind, name }) => ({ id, kind, name })), doc.timeline.tracks.map(({ id, kind, name }) => ({ id, kind, name })));
  assert.deepEqual(toTimelineRows(reopened), beforeRows);
  assert.equal(validateTimelineDocument(reopened).valid, true);
});

test('rejects unavailable duration, missing media, non-video media, and unsupported project fps', () => {
  assert.throws(() => addVideoToTimeline(project(), { ...video(), metadata: {} }));
  assert.throws(() => addVideoToTimeline(project(), { ...video(), missing: true }));
  assert.throws(() => addMediaAtTime(project(), { ...video(), media_type: 'audio' }, 0, false, 'video'));
  assert.throws(() => addVideoToTimeline({ ...project(), fps: 29.971 }, video()));
});

test('inserts image at five seconds duration and audio on their compatible tracks', () => {
  const image = { id: 'img', path: 'x.png', name: 'x.png', media_type: 'image', missing: false };
  const audio = { id: 'aud', path: 'x.wav', name: 'x.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 4 } };
  const withImage = addMediaAtTime(project(), image, 2.1);
  const imageClip = withImage.timeline.tracks[0].clips[0];
  assert.equal(imageClip.start.value, 63);
  assert.equal(imageClip.duration.value, 150);
  const withAudio = addMediaAtTime(withImage, audio, 0);
  assert.equal(withAudio.timeline.tracks[1].kind, 'audio');
  assert.equal(withAudio.timeline.tracks[1].clips[0].media_id, 'aud');
});

test('rejects incompatible occupied positions but permits adjacent clip boundaries', () => {
  const one = addMediaAtTime(project(), video('one', 2), 0);
  assert.throws(() => addMediaAtTime(one, video('two', 1), 1.9), /chevauche/);
  const adjacent = addMediaAtTime(one, video('two', 1), 2);
  assert.equal(adjacent.timeline.tracks[0].clips[1].start.value, 60);
});

test('rejects audio placement on a video track and visual placement on audio track', () => {
  const audio = { id: 'aud', path: 'x.wav', name: 'x.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 1 } };
  const withAudio = addMediaAtTime(project(), audio, 0);
  assert.throws(() => addMediaAtTime(withAudio, video(), 0, false, 'audio'), /piste/);
});

test('removes all clips referencing a voluntarily removed media and preserves unrelated clips', () => {
  let doc = addMediaAtTime(project(), video('used', 1), 0);
  doc = addMediaAtTime(doc, video('used', 1), 2);
  doc = addMediaAtTime(doc, video('keep', 1), 4);
  assert.equal(countClipsForMedia(doc, 'USED'), 2);
  const removed = removeMediaAndClips(doc, 'used');
  assert.deepEqual(removed.media, []);
  assert.deepEqual(removed.timeline.tracks[0].clips.map((clip) => clip.media_id), ['keep']);
  assert.equal(doc.timeline.tracks[0].clips.length, 3);
});

test('orphan clips remain individually selectable by id and can be removed', () => {
  let doc = addMediaAtTime(project(), video('orphan', 1), 0);
  doc = { ...doc, media: [] };
  const orphanClip = doc.timeline.tracks[0].clips[0];
  const restored = JSON.parse(JSON.stringify(doc));
  assert.equal(restored.timeline.tracks[0].clips[0].id, orphanClip.id);
  const result = removeTimelineClip(restored, orphanClip.id);
  assert.equal(result.timeline.tracks[0].clips.length, 0);
});

test('pointer drag threshold distinguishes a click from a drag and calculates timeline position', () => {
  assert.equal(isTimelineDrag(10, 10, 13, 13), false);
  assert.equal(isTimelineDrag(10, 10, 16, 10), true);
  assert.equal(timelinePointerSeconds(210, 110, 20), 5);
  assert.equal(timelinePointerSeconds(90, 110, 20), 0);
});

test('magnet tolerance is a fixed screen-space radius and disables cleanly', () => {
  for (const zoom of [0.25, 1, 4]) {
    const tolerance = timelineSnapToleranceSeconds(zoom);
    assert.equal(tolerance * 100 * zoom, 10);
    assert.equal(timelineSnapToleranceSeconds(zoom, false), 0);
  }
});

test('pointer movement plus horizontal scroll resolves the same requested time at different zoom levels', () => {
  for (const zoom of [0.25, 1, 4]) {
    const pixelsPerSecond = 100 * zoom;
    const moved = timelineStartFromPointerDelta(1, 0.1 * pixelsPerSecond, 0, pixelsPerSecond);
    assert.ok(Math.abs(moved - 1.1) < 1e-12);
    const afterScroll = timelineStartFromPointerDelta(1, 0.04 * pixelsPerSecond, 0.06 * pixelsPerSecond, pixelsPerSecond);
    assert.ok(Math.abs(afterScroll - 1.1) < 1e-12);
  }
  assert.equal(timelineStartFromPointerDelta(0.02, -5, 0, 100), 0);
  assert.equal(Number.isNaN(timelineStartFromPointerDelta(1, 1, 0, 0)), true);
});

test('pointer drag accepts only compatible target tracks', () => {
  assert.equal(canDropMediaOnTrack({ media_type: 'video', missing: false }, 'video'), true);
  assert.equal(canDropMediaOnTrack({ media_type: 'image', missing: false }, 'video'), true);
  assert.equal(canDropMediaOnTrack({ media_type: 'audio', missing: false }, 'audio'), true);
  assert.equal(canDropMediaOnTrack({ media_type: 'audio', missing: false }, 'video'), false);
  assert.equal(canDropMediaOnTrack({ media_type: 'video', missing: false }, 'audio'), false);
  assert.equal(canDropMediaOnTrack({ media_type: 'image', missing: true }, 'video'), false);
});

test('Ctrl-wheel zoom keeps the time under the pointer stable after horizontal scrolling', () => {
  const before = { zoom: 2, deltaY: -1, pointerX: 420, scrollLeft: 900, startLeft: 20, scaleWidth: 200 };
  const beforeTime = (before.scrollLeft + before.pointerX - before.startLeft) / before.scaleWidth;
  const after = zoomAtPointer(before);
  const afterTime = (after.scrollLeft + before.pointerX - before.startLeft) / (before.scaleWidth * after.zoom / before.zoom);
  assert.equal(after.zoom, 2.24);
  assert.ok(Math.abs(afterTime - beforeTime) < 1e-9);
  assert.equal(zoomAtPointer({ ...before, zoom: 4 }).zoom, 4);
  assert.equal(zoomAtPointer({ ...before, zoom: 0.25, deltaY: 1 }).zoom, 0.25);
});

test('resolves the active visual clip to source time with exclusive end and gaps', () => {
  const source = video('v', 235.5);
  let doc = { ...project(), media: [source] };
  doc = addMediaAtTime(doc, source, 0);
  const clip = doc.timeline.tracks[0].clips[0];
  doc = { ...doc, timeline: { tracks: [{ ...doc.timeline.tracks[0], clips: [{ ...clip, source_in: { value: 900, timebase_num: 1, timebase_den: 30 }, duration: { value: 450, timebase_num: 1, timebase_den: 30 } }] }] } };
  assert.equal(resolveVisualAtTime(doc, 0).sourceSeconds, 30);
  assert.equal(resolveVisualAtTime(doc, 5).sourceSeconds, 35);
  assert.equal(resolveVisualAtTime(doc, 15), null);
});

test('timeline editor adapter round-trips ids and preserves rational source_in without edits', () => {
  const media = video('v', 40);
  const original = { ...project(), media: [media], timeline: { tracks: [{ id: 'v', name: 'Vidéo 1', kind: 'video', clips: [{ id: 'c', media_id: 'v', start: { value: 60, timebase_num: 1, timebase_den: 30 }, source_in: { value: 91, timebase_num: 1, timebase_den: 30 }, duration: { value: 75, timebase_num: 1, timebase_den: 30 } }] }] } };
  const rows = toTimelineRows(original);
  const restored = applyTimelineRows(original, rows);
  assert.equal(restored.timeline.tracks[0].clips[0].id, original.timeline.tracks[0].clips[0].id);
  assert.deepEqual(restored.timeline.tracks[0].clips[0].source_in, { value: 91, timebase_num: 1, timebase_den: 30 });
  assert.equal(restored.timeline.tracks[0].clips[0].start.value, 60);
});

const multiTrackProject = () => ({
  ...project(), fps: 30,
  media: [video('video', 30), { id: 'audio', path: 'x.wav', name: 'x.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 30 } }],
  timeline: { tracks: [
    { id: 'V1', name: 'V1', kind: 'video', clips: [{ id: 'occupied', media_id: 'video', start: { value: 0, timebase_num: 1, timebase_den: 30 }, source_in: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 240, timebase_num: 1, timebase_den: 30 } }] },
    { id: 'V2', name: 'V2', kind: 'video', clips: [{ id: 'move-video', media_id: 'video', start: { value: 258, timebase_num: 1, timebase_den: 30 }, source_in: { value: 33, timebase_num: 1, timebase_den: 30 }, duration: { value: 126, timebase_num: 1, timebase_den: 30 } }] },
    { id: 'A1', name: 'A1', kind: 'audio', clips: [] },
    { id: 'A2', name: 'A2', kind: 'audio', clips: [{ id: 'move-audio', media_id: 'audio', start: { value: 450, timebase_num: 1, timebase_den: 30 }, source_in: { value: 12, timebase_num: 1, timebase_den: 30 }, duration: { value: 180, timebase_num: 1, timebase_den: 30 } }] },
  ] },
});

test('transfers a visual clip from V2 to the free location on V1 without changing frames or identity', () => {
  const doc = multiTrackProject();
  const before = doc.timeline.tracks[1].clips[0];
  const moved = dropTimelineClip(doc, 'move-video', 'V1', 8.6);
  const after = moved.timeline.tracks[0].clips.find((item) => item.id === 'move-video');
  assert.equal(moved.timeline.tracks[1].clips.length, 0);
  assert.equal(after.id, before.id);
  assert.equal(after.media_id, before.media_id);
  assert.deepEqual(after.start, { value: 258, timebase_num: 1, timebase_den: 30 });
  assert.deepEqual(after.duration, before.duration);
  assert.deepEqual(after.source_in, before.source_in);
});

test('transfers audio between audio tracks and preserves its source trim', () => {
  const doc = multiTrackProject();
  const before = doc.timeline.tracks[3].clips[0];
  const moved = dropTimelineClip(doc, 'move-audio', 'A1', 14.7);
  const after = moved.timeline.tracks[2].clips[0];
  assert.equal(after.id, before.id);
  assert.deepEqual(after.start, { value: 441, timebase_num: 1, timebase_den: 30 });
  assert.deepEqual(after.duration, before.duration);
  assert.deepEqual(after.source_in, before.source_in);
});

test('allows image clips to transfer between visual tracks', () => {
  const doc = multiTrackProject();
  const image = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  doc.media.push(image);
  doc.timeline.tracks[1].clips[0].media_id = image.id;
  const moved = dropTimelineClip(doc, 'move-video', 'V1', 8.6);
  assert.equal(moved.timeline.tracks[0].clips.find((item) => item.id === 'move-video').media_id, 'still');
});

test('refuses occupied and cross-kind destinations without changing the source document', () => {
  const doc = multiTrackProject();
  assert.equal(canDropTimelineClip(doc, 'move-video', 'V1', 4), false);
  assert.equal(canDropTimelineClip(doc, 'move-video', 'A1', 8.6), false);
  assert.equal(canDropTimelineClip(doc, 'move-audio', 'V1', 14.7), false);
  assert.throws(() => dropTimelineClip(doc, 'move-video', 'V1', 4), /occupée/);
  assert.equal(doc.timeline.tracks[1].clips[0].start.value, 258);
  assert.equal(doc.timeline.tracks[0].clips.length, 1);
});

test('cancelled transfer returns the exact original state', () => {
  const doc = multiTrackProject();
  assert.equal(dropTimelineClip(doc, 'move-video', null, 20), doc);
});

test('rejects an invalid clip timebase before transferring it', () => {
  const doc = multiTrackProject();
  const invalid = { ...doc, timeline: { tracks: doc.timeline.tracks.map((track) => ({
    ...track,
    clips: track.clips.map((item) => item.id === 'move-video' ? { ...item, duration: { ...item.duration, timebase_den: 0 } } : item),
  })) } };
  assert.equal(canDropTimelineClip(invalid, 'move-video', 'V1', 8.6), false);
  assert.throws(() => dropTimelineClip(invalid, 'move-video', 'V1', 8.6), /Base de temps/);
});

test('supports vertical-only and combined horizontal/vertical drops on frame boundaries', () => {
  const doc = multiTrackProject();
  const verticalOnly = dropTimelineClip(doc, 'move-video', 'V1', 8.6).timeline.tracks[0].clips.find((item) => item.id === 'move-video');
  assert.equal(verticalOnly.start.value, 258);
  const diagonal = dropTimelineClip(doc, 'move-video', 'V1', 13.013).timeline.tracks[0].clips.find((item) => item.id === 'move-video');
  assert.equal(diagonal.start.value, 390);
  assert.equal(diagonal.duration.value, 126);
  assert.equal(diagonal.source_in.value, 33);
});

test('a transfer preserves non-default rational source_in and duration exactly', () => {
  const doc = multiTrackProject();
  const original = doc.timeline.tracks[1].clips[0];
  original.source_in = { value: 1, timebase_num: 1001, timebase_den: 30000 };
  original.duration = { value: 126, timebase_num: 1001, timebase_den: 30000 };
  const moved = dropTimelineClip(doc, 'move-video', 'V1', 8.6).timeline.tracks[0].clips.find((clip) => clip.id === 'move-video');
  assert.deepEqual(moved.source_in, original.source_in);
  assert.deepEqual(moved.duration, original.duration);
});

test('transferred clips remain compatible with the adapter and non-destructive trim', () => {
  const doc = multiTrackProject();
  const moved = dropTimelineClip(doc, 'move-video', 'V1', 8.6);
  assert.equal(toTimelineRows(moved)[0].actions.find((action) => action.id === 'move-video').start, 8.6);
  const rows = toTimelineRows(moved);
  rows[0].actions.find((action) => action.id === 'move-video').start = 9;
  const trimmed = applyTimelineRows(moved, rows);
  const clip = trimmed.timeline.tracks[0].clips.find((item) => item.id === 'move-video');
  assert.equal(clip.start.value, 270);
  assert.equal(clip.source_in.value, 45);
});

const adjacentDropProject = () => {
  const doc = multiTrackProject();
  doc.timeline.tracks[0].clips = [{ id: 'anchor-video', media_id: 'video', start: { value: 300, timebase_num: 1, timebase_den: 30 }, source_in: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 300, timebase_num: 1, timebase_den: 30 } }];
  doc.timeline.tracks[1].clips = [{ id: 'move-video', media_id: 'video', start: { value: 258, timebase_num: 1, timebase_den: 30 }, source_in: { value: 33, timebase_num: 1, timebase_den: 30 }, duration: { value: 120, timebase_num: 1, timebase_den: 30 } }];
  doc.timeline.tracks[2].clips = [{ id: 'anchor-audio', media_id: 'audio', start: { value: 300, timebase_num: 1, timebase_den: 30 }, source_in: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 300, timebase_num: 1, timebase_den: 30 } }];
  return doc;
};

test('a still aligns by its edge to audio and the playhead and can trim to the audio end', () => {
  const doc = adjacentDropProject();
  doc.timeline.tracks[0].clips = [];
  doc.media[0].media_type = 'image';
  const references = { playhead: 5, end: 20 };
  const audioEdge = planTimelineDrop(doc, 'move-video', 'V2', null, null, 5.96, 7.96, 0.1, undefined, references);
  assert.equal(audioEdge.startSeconds, 6);
  assert.equal(audioEdge.snappedEdge, 'end');
  assert.equal(audioEdge.targetTrackId, 'V2');
  const playhead = planTimelineDrop(doc, 'move-video', 'V2', null, null, 4.96, 6.96, 0.1, undefined, references);
  assert.equal(playhead.startSeconds, 5);
  assert.equal(playhead.snappedEdge, 'start');
  assert.equal(snapTimelineStillEnd(doc, 'move-video', 8.6, 19.96, 0.1, 5), 20);
  assert.equal(snapTimelineStillEnd(doc, 'move-video', 8.6, 19.96, 0, 5), null);
});

test('pointer half proposes exact before and after slots beside a visual clip', () => {
  const doc = adjacentDropProject();
  const before = planTimelineDrop(doc, 'move-video', 'V1', 'anchor-video', 0.49, 8.6, 10, 0.1);
  const after = planTimelineDrop(doc, 'move-video', 'V1', 'anchor-video', 0.5, 8.6, 20, 0.1);
  assert.equal(before.startSeconds, 6);
  assert.equal(before.valid, true);
  assert.equal(after.startSeconds, 20);
  assert.equal(after.valid, true);
  assert.equal(commitTimelineDrop(doc, 'move-video', before).project.timeline.tracks[0].clips.find((item) => item.id === 'move-video').start.value, 180);
  assert.equal(commitTimelineDrop(doc, 'move-video', after).project.timeline.tracks[0].clips.find((item) => item.id === 'move-video').start.value, 600);
});

test('an audio clip can serve as a time anchor while video remains on a visual track', () => {
  const doc = adjacentDropProject();
  const before = planTimelineDrop(doc, 'move-video', 'A1', 'anchor-audio', 0.2, 8.6, 10, 0.1);
  const after = planTimelineDrop(doc, 'move-video', 'A1', 'anchor-audio', 0.8, 8.6, 20, 0.1);
  assert.equal(before.targetTrackId, 'V2');
  assert.equal(before.startSeconds, 6);
  assert.equal(after.targetTrackId, 'V2');
  assert.equal(after.startSeconds, 20);
  const committed = commitTimelineDrop(doc, 'move-video', after);
  assert.equal(committed.error, null);
  assert.equal(committed.project.timeline.tracks[3].clips[0].id, 'move-audio');
  assert.equal(committed.project.timeline.tracks[1].clips[0].id, 'move-video');
});

test('a video clip can serve as a time anchor while audio remains on an audio track', () => {
  const doc = adjacentDropProject();
  const audioClip = doc.timeline.tracks[3].clips[0];
  doc.timeline.tracks[3].clips = [{ ...audioClip, start: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 120, timebase_num: 1, timebase_den: 30 } }];
  const plan = planTimelineDrop(doc, 'move-audio', 'V1', 'anchor-video', 0.75, 0, 10, 0.1);
  assert.equal(plan.targetTrackId, 'A2');
  assert.equal(plan.startSeconds, 6);
  assert.equal(plan.valid, true);
});

test('rejects an occupied adjacent slot without shifting clips and safely returns the original state', () => {
  const doc = adjacentDropProject();
  const track = doc.timeline.tracks[0];
  track.clips.push({ id: 'blocker', media_id: 'video', start: { value: 180, timebase_num: 1, timebase_den: 30 }, source_in: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 60, timebase_num: 1, timebase_den: 30 } });
  const before = planTimelineDrop(doc, 'move-video', 'V1', 'anchor-video', 0.2, 8.6, 10, 0.1);
  assert.equal(before.startSeconds, 6);
  assert.equal(before.valid, false);
  let outcome;
  assert.doesNotThrow(() => { outcome = commitTimelineDrop(doc, 'move-video', before); });
  assert.equal(outcome.project, doc);
  assert.match(outcome.error, /indisponible/);
  assert.equal(track.clips.some((item) => item.id === 'move-video'), false);
  assert.equal(track.clips.find((item) => item.id === 'blocker').start.value, 180);
});

test('a cancelled or missing destination never throws or mutates the project', () => {
  const doc = adjacentDropProject();
  const outcome = commitTimelineDrop(doc, 'move-video', null);
  assert.equal(outcome.project, doc);
  assert.match(outcome.error, /destination/);
});

const interactionProject = (movingType, anchorType) => {
  const mediaFor = (id, type) => ({ id, path: `${id}.media`, name: `${id}.media`, media_type: type, missing: false, ...(type === 'image' ? {} : { metadata: { duration_seconds: 40 } }) });
  const movingMedia = mediaFor('moving-media', movingType);
  const anchorMedia = mediaFor('anchor-media', anchorType);
  const movingTrackId = movingType === 'audio' ? 'A2' : 'V2';
  const anchorTrackId = anchorType === 'audio' ? 'A1' : 'V1';
  const track = (id, kind, clips = []) => ({ id, name: id, kind, clips });
  const makeClip = (id, mediaId, start, duration) => ({ id, media_id: mediaId, start: { value: start * 30, timebase_num: 1, timebase_den: 30 }, source_in: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: duration * 30, timebase_num: 1, timebase_den: 30 } });
  const tracks = [track('V1', 'video'), track('V2', 'video'), track('A1', 'audio'), track('A2', 'audio')];
  tracks.find((item) => item.id === movingTrackId).clips.push(makeClip('moving', movingMedia.id, 20, 1));
  tracks.find((item) => item.id === anchorTrackId).clips.push(makeClip('anchor', anchorMedia.id, 5, 1));
  return { ...project(), media: [movingMedia, anchorMedia], timeline: { tracks } };
};

test('media and anchor category matrix always uses a compatible destination (all nine combinations)', () => {
  const kinds = ['video', 'image', 'audio'];
  for (const movingType of kinds) for (const anchorType of kinds) {
    const doc = interactionProject(movingType, anchorType);
    const plan = planTimelineDrop(doc, 'moving', movingType === 'audio' ? 'A1' : 'V1', 'anchor', 0.25, 20, undefined, 0);
    const expectedTrack = movingType === 'audio' ? 'A1' : 'V1';
    assert.equal(plan.targetTrackId, expectedTrack, `${movingType} anchored to ${anchorType}`);
    assert.equal(plan.startSeconds, 20, 'hovering a clip must not replace a free requested position');
    assert.equal(plan.valid, true);
    const outcome = commitTimelineDrop(doc, 'moving', plan);
    assert.equal(outcome.error, null);
    const resultingTrack = outcome.project.timeline.tracks.find((item) => item.clips.some((clip) => clip.id === 'moving'));
    assert.equal(resultingTrack.id, expectedTrack);
    assert.equal(resultingTrack.kind, movingType === 'audio' ? 'audio' : 'video');
  }
});

test('both anchor halves produce exact frame-adjacent before and after positions', () => {
  const doc = interactionProject('image', 'image');
  const before = planTimelineDrop(doc, 'moving', 'V1', 'anchor', 0.25, 20, 5, 0.1);
  const after = planTimelineDrop(doc, 'moving', 'V1', 'anchor', 0.75, 20, 6, 0.1);
  assert.equal(before.startSeconds, 4);
  assert.equal(after.startSeconds, 6);
  assert.equal(commitTimelineDrop(doc, 'moving', before).error, null);
  assert.equal(commitTimelineDrop(doc, 'moving', after).error, null);
});

test('blank incompatible tracks are rejected explicitly while another category can overlap on its own track', () => {
  const doc = interactionProject('image', 'audio');
  const incompatible = planTimelineDrop(doc, 'moving', 'A2', null, null, 20);
  assert.equal(incompatible.valid, false);
  assert.match(incompatible.error, /piste visuelle/);
  const withOverlap = dropTimelineClip(doc, 'moving', 'V1', 5);
  assert.equal(withOverlap.timeline.tracks.find((track) => track.id === 'V1').clips.length, 1);
  assert.equal(withOverlap.timeline.tracks.find((track) => track.id === 'A1').clips[0].start.value, 150);
});

test('intermediate occupied or incompatible rows do not affect the final target plan', () => {
  const doc = multiTrackProject();
  doc.timeline.tracks[2].clips = [{ id: 'audio-blocker', media_id: 'audio', start: { value: 0, timebase_num: 1, timebase_den: 30 }, source_in: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 600, timebase_num: 1, timebase_den: 30 } }];
  const finalPlan = planTimelineDrop(doc, 'move-video', 'V1', null, null, 8.6);
  assert.equal(finalPlan.targetTrackId, 'V1');
  assert.equal(finalPlan.valid, true);
  assert.equal(commitTimelineDrop(doc, 'move-video', finalPlan).error, null);
});

test('same-track collision rejects the drop without shifting any clip; exact boundaries and frame zero are valid', () => {
  const doc = interactionProject('video', 'image');
  const atZero = dropTimelineClip(doc, 'moving', 'V1', 0);
  assert.equal(atZero.timeline.tracks.find((track) => track.id === 'V1').clips.find((clip) => clip.id === 'moving').start.value, 0);
  const adjacent = dropTimelineClip(doc, 'moving', 'V1', 6);
  assert.equal(adjacent.timeline.tracks.find((track) => track.id === 'V1').clips.find((clip) => clip.id === 'moving').start.value, 180);
  const occupied = { ...doc, timeline: { tracks: doc.timeline.tracks.map((track) => track.id === 'V1' ? { ...track, clips: [...track.clips, { id: 'block', media_id: 'anchor-media', start: { value: 570, timebase_num: 1, timebase_den: 30 }, source_in: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 60, timebase_num: 1, timebase_den: 30 } }] } : track) } };
  const before = JSON.stringify(occupied);
  assert.equal(canDropTimelineClip(occupied, 'moving', 'V1', 19.5), false);
  assert.equal(JSON.stringify(occupied), before);
});

test('drop outside the timeline and cancellation leave the exact source object unchanged', () => {
  const doc = interactionProject('video', 'audio');
  assert.equal(commitTimelineDrop(doc, 'moving', null).project, doc);
  assert.equal(dropTimelineClip(doc, 'moving', null, 50), doc);
});

test('trim preview and final row reconciliation share frame, source bound, and collision rules', () => {
  const media = video('bounded', 10);
  const source = { ...project(), media: [media], timeline: { tracks: [{ id: 'V1', name: 'V1', kind: 'video', clips: [{ id: 'trim', media_id: media.id, start: { value: 0, timebase_num: 1, timebase_den: 30 }, source_in: { value: 240, timebase_num: 1, timebase_den: 30 }, duration: { value: 60, timebase_num: 1, timebase_den: 30 } }] }] } };
  assert.equal(canSetTimelineClipRange(source, 'trim', 0, 2).valid, true);
  assert.equal(canSetTimelineClipRange(source, 'trim', 0, 2 + 1 / 30).valid, false);
  assert.equal(canSetTimelineClipRange(source, 'trim', 0, 0).valid, false);
  const rows = toTimelineRows(source);
  rows[0].actions[0].end = 1.5;
  const trimmed = applyTimelineRows(source, rows).timeline.tracks[0].clips[0];
  assert.equal(trimmed.duration.value, 45);
  assert.equal(trimmed.source_in.value, 240);
});

test('left trim advances source_in, preserves clip identity and updates start/duration in project frames', () => {
  const doc = multiTrackProject();
  const rows = toTimelineRows(doc);
  const action = rows.find((row) => row.id === 'V2').actions[0];
  action.start = 9;
  const next = applyTimelineRows(doc, rows).timeline.tracks.find((track) => track.id === 'V2').clips[0];
  assert.equal(next.id, 'move-video');
  assert.equal(next.start.value, 270);
  assert.equal(next.source_in.value, 45);
  assert.equal(next.duration.value, 114);
});

test('unknown source duration permits shortening but refuses unverified extension', () => {
  const image = { id: 'still-unknown', path: 'x.png', name: 'x.png', media_type: 'image', missing: false };
  const audio = { id: 'audio-unknown', path: 'x.wav', name: 'x.wav', media_type: 'audio', missing: false };
  const base = { ...project(), media: [image, audio], timeline: { tracks: [
    { id: 'V1', name: 'V1', kind: 'video', clips: [{ id: 'still', media_id: image.id, start: { value: 0, timebase_num: 1, timebase_den: 30 }, source_in: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 150, timebase_num: 1, timebase_den: 30 } }] },
    { id: 'A1', name: 'A1', kind: 'audio', clips: [{ id: 'audio-clip', media_id: audio.id, start: { value: 0, timebase_num: 1, timebase_den: 30 }, source_in: { value: 60, timebase_num: 1, timebase_den: 30 }, duration: { value: 150, timebase_num: 1, timebase_den: 30 } }] },
  ] } };
  const rows = toTimelineRows(base);
  rows[1].actions[0].end = 4;
  assert.doesNotThrow(() => applyTimelineRows(base, rows));
  rows[1].actions[0].end = 8;
  assert.throws(() => applyTimelineRows(base, rows), /durée source.*inconnue/i);
  assert.equal(canSetTimelineClipRange(base, 'audio-clip', 0, 8).valid, false);
});

test('repeated move, selection-equivalent id lookup, trim, and deletion preserve unrelated clips', () => {
  const initial = multiTrackProject();
  const first = dropTimelineClip(initial, 'move-video', 'V1', 8.6);
  const second = dropTimelineClip(first, 'move-video', 'V2', 14);
  const rows = toTimelineRows(second);
  rows.find((row) => row.id === 'V2').actions.find((action) => action.id === 'move-video').end = 17;
  const trimmed = applyTimelineRows(second, rows);
  const removed = removeTimelineClip(trimmed, 'move-video');
  assert.equal(removed.timeline.tracks.flatMap((track) => track.clips).some((clip) => clip.id === 'move-video'), false);
  assert.equal(removed.timeline.tracks[0].clips[0].id, 'occupied');
  assert.equal(initial.timeline.tracks[1].clips[0].start.value, 258);
});

test('commit revalidates a stale preview plan against the current timeline', () => {
  const original = interactionProject('video', 'image');
  const plan = planTimelineDrop(original, 'moving', 'V1', 'anchor', 0.75, 20);
  const changed = { ...original, timeline: { tracks: original.timeline.tracks.map((track) => track.id === 'V1' ? { ...track, clips: [...track.clips, { id: 'new-block', media_id: 'anchor-media', start: { value: 600, timebase_num: 1, timebase_den: 30 }, source_in: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 60, timebase_num: 1, timebase_den: 30 } }] } : track) } };
  const outcome = commitTimelineDrop(changed, 'moving', plan);
  assert.equal(outcome.project, changed);
  assert.match(outcome.error, /occupée|indisponible/);
  assert.equal(validateTimelineDocument(changed).valid, true);
});

test('invalid rational timebases and missing clip media fail safely without mutation', () => {
  const doc = interactionProject('video', 'audio');
  const missingMedia = { ...doc, media: doc.media.filter((media) => media.id !== 'moving-media') };
  assert.equal(planTimelineDrop(missingMedia, 'moving', 'V1', 'anchor', 0.5, 20).valid, false);
  const invalidFrameTime = { ...doc, timeline: { tracks: doc.timeline.tracks.map((track) => track.id === 'V2' ? { ...track, clips: [{ ...track.clips[0], start: { ...track.clips[0].start, timebase_den: 0 } }] } : track) } };
  const result = commitTimelineDrop(invalidFrameTime, 'moving', planTimelineDrop(doc, 'moving', 'V1', 'anchor', 0.5, 20));
  assert.equal(result.project, invalidFrameTime);
  assert.match(result.error, /Base de temps/);
});

test('magnetic placement uses the pointer and grab offset when the raw clip position overlaps', () => {
  const doc = interactionProject('video', 'video');
  const anchor = doc.timeline.tracks.find((track) => track.id === 'V1').clips[0];
  doc.timeline.tracks.find((track) => track.id === 'V1').clips = [{ ...anchor, start: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 240, timebase_num: 1, timebase_den: 30 } }];
  const movingTrack = doc.timeline.tracks.find((track) => track.id === 'V2');
  movingTrack.clips = [{ ...movingTrack.clips[0], start: { value: 144, timebase_num: 1, timebase_den: 30 }, source_in: { value: 12, timebase_num: 1, timebase_den: 30 }, duration: { value: 144, timebase_num: 1, timebase_den: 30 } }];

  // A middle grab means the pointer sits 2.4 s after the dragged clip's raw start.
  // Its raw start (5.6 s) overlaps V1, while the pointer is clearly at the 8 s edge.
  const preview = planTimelineDrop(doc, 'moving', 'V1', null, null, 5.6, 8.02, 0.1);
  assert.equal(preview.startSeconds, 8);
  assert.equal(preview.valid, true);
  const result = commitTimelineDrop(doc, 'moving', preview);
  assert.equal(result.error, null);
  const moved = result.project.timeline.tracks.find((track) => track.id === 'V1').clips.find((clip) => clip.id === 'moving');
  assert.equal(moved.start.value, 240);
  assert.equal(moved.duration.value, 144);
  assert.equal(moved.source_in.value, 12);
  assert.equal(moved.id, 'moving');
  assert.equal(moved.media_id, 'moving-media');
});

test('overlapping placement snaps to an adjacent slot only within the enabled screen radius', () => {
  const doc = interactionProject('video', 'video');
  const target = doc.timeline.tracks[0];
  target.clips[0].start.value = 0;
  target.clips[0].duration.value = 240;
  const source = doc.timeline.tracks[1].clips[0];
  source.duration.value = 144;
  source.source_in.value = 12;
  for (const zoom of [0.25, 1, 4]) {
    const tolerance = 10 / (100 * zoom);
    const plan = planTimelineDrop(doc, 'moving', 'V1', null, null, 6.6, 8 + tolerance / 2, tolerance);
    assert.equal(plan.startSeconds, 8);
    assert.equal(plan.valid, true);
    const result = commitTimelineDrop(doc, 'moving', plan);
    assert.equal(result.error, null);
    assert.equal(result.project.timeline.tracks[1].clips.length, 0);
    const moved = result.project.timeline.tracks[0].clips.find((clip) => clip.id === source.id);
    assert.deepEqual(moved, { ...source, start: { value: 240, timebase_num: 1, timebase_den: 30 } });
    assert.equal(validateTimelineDocument(result.project).valid, true);
  }
  const before = JSON.stringify(doc);
  target.clips.push({ ...target.clips[0], id: 'block', start: { value: 300, timebase_num: 1, timebase_den: 30 } });
  const blockedSnapshot = JSON.stringify(doc);
  const blocked = planTimelineDrop(doc, 'moving', 'V1', null, null, 6.6, 9, 0.1);
  assert.equal(blocked.valid, false);
  assert.equal(commitTimelineDrop(doc, 'moving', blocked).project, doc);
  assert.equal(JSON.stringify(doc), blockedSnapshot);
  target.clips.pop();
  assert.equal(JSON.stringify(doc), before);
  target.clips[0].start.value = 300;
  const ahead = planTimelineDrop(doc, 'moving', 'V1', null, null, 7, 9, 0.1);
  assert.equal(ahead.startSeconds, 7, 'a pointer one second from the edge must retain the manual request');
  assert.equal(ahead.valid, false);
  const placed = commitTimelineDrop(doc, 'moving', ahead);
  assert.match(placed.error, /occupée|indisponible/);
  assert.equal(placed.project, doc);
});

test('magnet aligns before a cross-track clip without changing the selected destination row', () => {
  const doc = interactionProject('image', 'audio');
  const plan = planTimelineDrop(doc, 'moving', 'V2', null, null, 3.98, 4.98, 0.1);
  assert.equal(plan.targetTrackId, 'V2');
  assert.equal(plan.startSeconds, 4);
  assert.equal(plan.valid, true);
});

test('magnet keeps free placement away from anchors and remains useful across zoom bounds', () => {
  const doc = interactionProject('video', 'video');
  for (const zoom of [0.25, 1, 4]) {
    const tolerance = 10 / (100 * zoom);
    const near = planTimelineDrop(doc, 'moving', 'V1', null, null, 7.7, 6 + tolerance / 2, tolerance);
    assert.equal(near.startSeconds, 6, `zoom ${zoom} should magnet at its pixel tolerance`);
    assert.equal(near.valid, true);
    const far = planTimelineDrop(doc, 'moving', 'V1', null, null, 7.7, 6 + tolerance + 0.01, tolerance);
    assert.equal(far.startSeconds, 7.7, `zoom ${zoom} should keep free placement outside tolerance`);
  }
  const free = planTimelineDrop(doc, 'moving', 'V1', null, null, 20, 30, 0.1);
  assert.equal(free.startSeconds, 20);
});

test('occupied adjacent magnetic slot is rejected without mutating either clip', () => {
  const doc = interactionProject('video', 'video');
  const target = doc.timeline.tracks.find((track) => track.id === 'V1');
  const anchor = target.clips[0];
  target.clips = [
    { ...anchor, start: { value: 0, timebase_num: 1, timebase_den: 30 }, duration: { value: 240, timebase_num: 1, timebase_den: 30 } },
    { ...anchor, id: 'blocker', start: { value: 240, timebase_num: 1, timebase_den: 30 }, duration: { value: 144, timebase_num: 1, timebase_den: 30 } },
  ];
  const before = JSON.stringify(doc);
  const plan = planTimelineDrop(doc, 'moving', 'V1', null, null, 5.6, 8.02, 0.1);
  assert.equal(plan.startSeconds, 8);
  assert.equal(plan.valid, false);
  const result = commitTimelineDrop(doc, 'moving', plan);
  assert.equal(result.project, doc);
  assert.match(result.error, /occupée|indisponible/);
  assert.equal(JSON.stringify(doc), before);
});

test('free frame-aligned placement stays where requested for small values and repeated adjustments', () => {
  for (const [requestedSeconds, expectedFrame] of [[1.1, 33], [1.2, 36], [1.37, 41]]) {
    const doc = interactionProject('video', 'video');
    const movingTrack = doc.timeline.tracks.find((track) => track.id === 'V2');
    movingTrack.clips[0].start.value = 30;
    movingTrack.clips[0].duration.value = 6;
    const plan = planTimelineDrop(doc, 'moving', 'V2', null, null, requestedSeconds, requestedSeconds, 0);
    assert.equal(plan.startSeconds, expectedFrame / 30);
    assert.equal(plan.valid, true);
    const moved = commitTimelineDrop(doc, 'moving', plan).project.timeline.tracks.find((track) => track.id === 'V2').clips[0];
    assert.equal(moved.start.value, expectedFrame);
  }

  const doc = interactionProject('video', 'video');
  const movingTrack = doc.timeline.tracks.find((track) => track.id === 'V2');
  movingTrack.clips[0].start.value = 30;
  movingTrack.clips[0].duration.value = 6;
  movingTrack.clips.push({ ...movingTrack.clips[0], id: 'previous-cut', start: { value: 24, timebase_num: 1, timebase_den: 30 } });
  for (const requestedFrame of [33, 36]) {
    const requestedSeconds = requestedFrame / 30;
    const plan = planTimelineDrop(doc, 'moving', 'V2', 'previous-cut', 0.25, requestedSeconds, requestedSeconds, 0.1);
    assert.equal(plan.startSeconds, requestedSeconds, 'a neighbor sharing the old edge cannot snap the clip back home');
    assert.equal(plan.valid, true);
    const result = commitTimelineDrop(doc, 'moving', plan);
    assert.equal(result.error, null);
    doc.timeline = result.project.timeline;
  }
  assert.equal(doc.timeline.tracks.find((track) => track.id === 'V2').clips.find((clip) => clip.id === 'moving').start.value, 36);
});

test('clip pixel geometry is proportional at all tested zooms with no minimum-width distortion', () => {
  for (const zoom of [0.25, 1, 4]) {
    const pixelsPerSecond = 100 * zoom;
    for (const duration of [0.1, 0.2, 0.5, 4]) {
      const geometry = timelineClipPixelGeometry(1.37, duration, pixelsPerSecond, 158);
      assert.ok(geometry);
      assert.ok(Math.abs(geometry.width - duration * pixelsPerSecond) < 1e-9);
      const adjacent = timelineClipPixelGeometry(1.37 + duration, 0.2, pixelsPerSecond, 158);
      assert.ok(Math.abs(geometry.right - adjacent.left) < 1e-9);
      assert.equal(geometry.left, 158 + 1.37 * pixelsPerSecond);
    }
  }
  assert.equal(timelineClipPixelGeometry(0, 0.1, 25).width, 2.5);
  assert.equal(timelineClipPixelGeometry(0, 0.1, 10).width, 1);
  assert.equal(timelineClipPixelGeometry(0, 0.1, 0), null);
  assert.equal(timelineFramePositionLabel(1.37, 30), '1,367 s · f41/30');
});

test('magnet stays optional, only snaps within screen radius, and rejects occupied free positions', () => {
  const doc = interactionProject('video', 'video');
  const movingTrack = doc.timeline.tracks.find((track) => track.id === 'V2');
  movingTrack.clips[0].start.value = 30;
  movingTrack.clips[0].duration.value = 6;
  movingTrack.clips.push({ ...movingTrack.clips[0], id: 'previous-cut', start: { value: 24, timebase_num: 1, timebase_den: 30 } });
  const free = planTimelineDrop(doc, 'moving', 'V2', 'previous-cut', 0.25, 1.1, 1.1, 0);
  assert.equal(free.startSeconds, 1.1);
  assert.equal(free.valid, true);

  movingTrack.clips[0].start.value = 39;
  const snap = planTimelineDrop(doc, 'moving', 'V2', 'previous-cut', 0.25, 1.1, 1.01, 0.1);
  assert.equal(snap.startSeconds, 1);
  assert.equal(snap.valid, true);

  movingTrack.clips.push({ ...movingTrack.clips[0], id: 'blocker', start: { value: 33, timebase_num: 1, timebase_den: 30 }, duration: { value: 6, timebase_num: 1, timebase_den: 30 } });
  const before = JSON.stringify(doc);
  const collision = planTimelineDrop(doc, 'moving', 'V2', null, null, 1.1, 1.1, 0);
  assert.equal(collision.startSeconds, 1.1);
  assert.equal(collision.valid, false);
  assert.equal(commitTimelineDrop(doc, 'moving', collision).project, doc);
  assert.equal(JSON.stringify(doc), before);
});

test('short cut clip moves by 0.1 seconds instead of snapping back to its previous cut edge', () => {
  const doc = interactionProject('video', 'video');
  const sourceTrack = doc.timeline.tracks.find((track) => track.id === 'V2');
  const moving = sourceTrack.clips[0];
  moving.start.value = 30;
  moving.duration.value = 9;
  moving.source_in.value = 150;
  sourceTrack.clips.push({
    ...moving,
    id: 'previous-cut',
    start: { value: 0, timebase_num: 1, timebase_den: 30 },
    source_in: { value: 0, timebase_num: 1, timebase_den: 30 },
    duration: { value: 30, timebase_num: 1, timebase_den: 30 },
  });

  for (const zoom of [0.25, 1, 4]) {
    const pixelsPerSecond = 100 * zoom;
    const requestedStart = timelineStartFromPointerDelta(1, 0.1 * pixelsPerSecond, 0, pixelsPerSecond);
    const plan = planTimelineDrop(doc, 'moving', 'V2', null, null, requestedStart, requestedStart, 0.12);
    assert.equal(plan.startSeconds, 1.1);
    assert.equal(plan.valid, true);
    const result = commitTimelineDrop(doc, 'moving', plan);
    const moved = result.project.timeline.tracks.find((track) => track.id === 'V2').clips.find((clip) => clip.id === 'moving');
    assert.equal(result.error, null);
    assert.equal(moved.start.value, 33);
    assert.equal(moved.duration.value, 9);
    assert.equal(moved.source_in.value, 150);
    assert.equal(moved.id, 'moving');
  }

  const unsnapped = planTimelineDrop(doc, 'moving', 'V2', null, null, 1.1, 1.1, 0);
  assert.equal(unsnapped.startSeconds, 1.1);
  assert.equal(unsnapped.valid, true);
});

test('dragging an audio clip against or beyond timeline zero clamps its start without changing source trim or duration', () => {
  const doc = interactionProject('audio', 'audio');
  const track = doc.timeline.tracks.find((candidate) => candidate.id === 'A2');
  const moving = track.clips[0];
  moving.start.value = 3;
  moving.duration.value = 90;
  moving.source_in.value = 17;

  for (const requestedDeltaSeconds of [-0.1, -1]) {
    const requested = timelineStartFromPointerDelta(0.1, requestedDeltaSeconds * 100, 0, 100);
    assert.equal(requested, 0);
    const plan = planTimelineDrop(doc, moving.id, 'A2', null, null, requested, requested, 0);
    assert.equal(plan.valid, true);
    const result = commitTimelineDrop(doc, moving.id, plan);
    const moved = result.project.timeline.tracks.find((candidate) => candidate.id === 'A2').clips.find((clip) => clip.id === moving.id);
    assert.equal(moved.start.value, 0);
    assert.deepEqual(moved.source_in, moving.source_in);
    assert.deepEqual(moved.duration, moving.duration);
  }
});

test('frame-sized movements of a short trimmed clip work in both directions and collisions stay forbidden', () => {
  const doc = interactionProject('image', 'image');
  const sourceTrack = doc.timeline.tracks.find((track) => track.id === 'V2');
  const moving = sourceTrack.clips[0];
  moving.start.value = 300;
  moving.duration.value = 3;
  moving.source_in.value = 12;
  for (const [requestedFrame, expectedFrame] of [[301, 301], [299, 299]]) {
    const plan = planTimelineDrop(doc, 'moving', 'V2', null, null, requestedFrame / 30, requestedFrame / 30, 0);
    assert.equal(plan.startSeconds, expectedFrame / 30);
    const moved = commitTimelineDrop(doc, 'moving', plan).project.timeline.tracks.find((track) => track.id === 'V2').clips.find((clip) => clip.id === 'moving');
    assert.equal(moved.start.value, expectedFrame);
    assert.equal(moved.source_in.value, 12);
  }
  sourceTrack.clips.push({ ...moving, id: 'blocker', start: { value: 302, timebase_num: 1, timebase_den: 30 } });
  const before = JSON.stringify(doc);
  const blocked = planTimelineDrop(doc, 'moving', 'V2', null, null, 10.1, 10.1, 0);
  assert.equal(blocked.valid, false);
  assert.equal(commitTimelineDrop(doc, 'moving', blocked).project, doc);
  assert.equal(JSON.stringify(doc), before);
});

test('media library inserts on the exact target row and preserves the edited timeline through project JSON', () => {
  const doc = multiTrackProject();
  const still = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  doc.media.push(still);
  const videoMedia = doc.media.find((item) => item.id === 'video');
  const audioMedia = doc.media.find((item) => item.id === 'audio');
  let edited = addMediaAtTime(doc, still, 0, false, 'video', 'V2');
  edited = addMediaAtTime(edited, audioMedia, 0, false, 'audio', 'A1');
  edited = addMediaAtTime(edited, videoMedia, 20, false, 'video', 'V2');
  const added = edited.timeline.tracks[1].clips.at(-1);
  assert.equal(added.media_id, 'video');
  assert.equal(edited.timeline.tracks[1].clips.at(-2).media_id, still.id);
  assert.equal(edited.timeline.tracks[2].clips.at(-1).media_id, 'audio');
  assert.throws(() => addMediaAtTime(edited, still, 0, false, 'video', 'V2'), /chevauche/);
  assert.throws(() => addMediaAtTime(edited, still, 0, false, 'video', 'A1'), /incompatible/);
  const reopened = JSON.parse(JSON.stringify(edited));
  assert.deepEqual(toTimelineRows(reopened), toTimelineRows(edited));
  assert.deepEqual(reopened.timeline, edited.timeline);
  const deleted = removeTimelineClip(reopened, added.id);
  assert.equal(deleted.timeline.tracks[1].clips.some((clip) => clip.id === added.id), false);
  assert.deepEqual(deleted.media, edited.media);
});

test('fit frames a long project at both viewport widths and permits cursor zoom afterwards', () => {
  const endSeconds = 226.5;
  for (const viewport of [840, 1440]) {
    const zoom = fitTimelineZoom(endSeconds, viewport, 20, 100);
    assert.ok(zoom < 0.25);
    assert.ok(Math.abs(endSeconds * 100 * zoom + 20 + 24 - viewport) < 1e-8);
    const rulerStep = timelineRulerStep(100 * zoom);
    assert.ok(rulerStep > 1);
    assert.ok(rulerStep * 100 * zoom >= 50);
    const center = viewport / 2;
    const next = zoomAtPointer({ zoom, deltaY: -1, pointerX: center, scrollLeft: 0, startLeft: 20, scaleWidth: 100 * zoom, minimumZoom: zoom });
    assert.ok(next.zoom > zoom && next.zoom < 0.25);
    assert.ok(Math.abs((center - 20) / (100 * zoom) - (center + next.scrollLeft - 20) / (100 * next.zoom)) < 1e-8);
  }
});

test('PNG and JPG retain their media ids through insert, move, extended trim and project reload', () => {
  const doc = multiTrackProject();
  const stills = ['png', 'jpg'].map(ext => ({ id: ext, path: 'still.' + ext, name: 'still.' + ext, media_type: 'image', missing: false }));
  doc.media.push(...stills);
  let edited = addMediaAtTime(doc, stills[0], 25, false, 'video', 'V2');
  edited = addMediaAtTime(edited, stills[1], 40, false, 'video', 'V1');
  const pngClip = edited.timeline.tracks[1].clips.at(-1);
  const jpgClip = edited.timeline.tracks[0].clips.at(-1);
  assert.equal(pngClip.duration.value, 150);
  assert.equal(jpgClip.duration.value, 150);
  assert.throws(() => addMediaAtTime(edited, stills[0], 0, false, 'audio', 'A1'), /piste/);
  const plan = planTimelineDrop(edited, pngClip.id, 'V1', null, null, 26);
  const moved = commitTimelineDrop(edited, pngClip.id, plan);
  assert.equal(moved.error, null);
  const rows = toTimelineRows(moved.project);
  rows[0].actions.find(action => action.id === pngClip.id).end = 39;
  const reopened = JSON.parse(JSON.stringify(applyTimelineRows(moved.project, rows)));
  const png = reopened.timeline.tracks[0].clips.find(clip => clip.id === pngClip.id);
  assert.equal(png.media_id, stills[0].id);
  assert.equal(png.start.value, 780);
  assert.equal(png.duration.value, 390);
  assert.deepEqual(png.source_in, pngClip.source_in);
  assert.ok(reopened.timeline.tracks[0].clips.some(clip => clip.id === jpgClip.id && clip.media_id === stills[1].id));
  assert.equal(validateTimelineDocument(reopened).valid, true);
});

test('audio clips can coexist on separate tracks and on one track at adjacent times', () => {
  const doc = multiTrackProject();
  const audio = doc.media.find(item => item.media_type === 'audio');
  let edited = addMediaAtTime(doc, audio, 25, false, 'audio', 'A1');
  const first = edited.timeline.tracks[2].clips.at(-1);
  const end = frameTimeToSeconds(first.start) + frameTimeToSeconds(first.duration);
  edited = addMediaAtTime(edited, audio, end, false, 'audio', 'A1');
  edited = addMediaAtTime(edited, audio, 25, false, 'audio', 'A2');
  assert.equal(validateTimelineDocument(edited).valid, true);
  const second = edited.timeline.tracks[2].clips.at(-1);
  const otherTrack = edited.timeline.tracks[3].clips.at(-1);
  assert.equal(new Set([first.id, second.id, otherTrack.id]).size, 3);
  assert.deepEqual(first.start, otherTrack.start);
});

test('swaps still-image content atomically while preserving clip slots, ids and unequal durations', () => {
  const a = { id: 'image-a', path: 'a.png', name: 'A.png', media_type: 'image', missing: false };
  const b = { id: 'image-b', path: 'b.png', name: 'B.png', media_type: 'image', missing: false };
  const originalA = clipAt('clip-a', a.id, 4, 0.17, 0.03);
  const originalB = clipAt('clip-b', b.id, 4.8, 0.13, 0.06);
  const music = { id: 'music', path: 'music.wav', name: 'music.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 20 } };
  const sound = clipAt('sound', music.id, 0, 10);
  const doc = { ...project(), media: [a, b, music], timeline: { tracks: [
    { id: 'v', name: 'V1', kind: 'video', clips: [originalA, originalB] },
    { id: 'a', name: 'A1', kind: 'audio', clips: [sound] },
  ] } };
  const swapped = swapTimelineClipContents(doc, originalA.id, originalB.id);
  const [nextA, nextB] = swapped.timeline.tracks[0].clips;
  assert.equal(nextA.id, originalA.id);
  assert.deepEqual(nextA.start, originalA.start);
  assert.deepEqual(nextA.duration, originalA.duration);
  assert.equal(nextA.media_id, b.id);
  assert.deepEqual(nextA.source_in, originalB.source_in);
  assert.equal(nextB.id, originalB.id);
  assert.deepEqual(nextB.start, originalB.start);
  assert.deepEqual(nextB.duration, originalB.duration);
  assert.equal(nextB.media_id, a.id);
  assert.deepEqual(nextB.source_in, originalA.source_in);
  assert.deepEqual(swapped.timeline.tracks[1], doc.timeline.tracks[1]);
  assert.equal(resolveVisualAtTime(swapped, 4.01).media.id, b.id);
  assert.equal(resolveVisualAtTime(swapped, 4.81).media.id, a.id);
  const history = new TimelineHistory(doc);
  history.record(doc, swapped);
  const undone = history.undo(swapped);
  assert.deepEqual(undone.timeline, doc.timeline);
  const redone = history.redo(undone);
  assert.deepEqual(redone.timeline, swapped.timeline);
});

test('swaps visual content across visual tracks without moving either slot', () => {
  const a = { id: 'image-a', path: 'a.png', name: 'A.png', media_type: 'image', missing: false };
  const b = video('video-b', 12);
  const first = clipAt('first', a.id, 2, 0.2);
  const second = clipAt('second', b.id, 6, 0.4, 1);
  const doc = { ...project(), media: [a, b], timeline: { tracks: [
    { id: 'v1', name: 'V1', kind: 'video', clips: [first] },
    { id: 'v2', name: 'V2', kind: 'video', clips: [second] },
  ] } };
  const swapped = swapTimelineClipContents(doc, first.id, second.id);
  assert.equal(swapped.timeline.tracks[0].clips[0].media_id, b.id);
  assert.deepEqual(swapped.timeline.tracks[0].clips[0].start, first.start);
  assert.deepEqual(swapped.timeline.tracks[0].clips[0].duration, first.duration);
  assert.equal(swapped.timeline.tracks[1].clips[0].media_id, a.id);
  assert.deepEqual(swapped.timeline.tracks[1].clips[0].start, second.start);
  assert.deepEqual(swapped.timeline.tracks[1].clips[0].source_in, a.id === first.media_id ? first.source_in : second.source_in);
});

test('refuses swaps that are identical, missing, audio or exceed a video source range without mutation', () => {
  const shortVideo = video('short-video', 10);
  const still = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const audio = { id: 'audio', path: 'audio.wav', name: 'audio.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 10 } };
  const short = clipAt('short', shortVideo.id, 0, 1, 9);
  const longStill = clipAt('long', still.id, 2, 1.5);
  const sound = clipAt('sound', audio.id, 0, 1);
  const doc = { ...project(), media: [shortVideo, still, audio], timeline: { tracks: [
    { id: 'v', name: 'V1', kind: 'video', clips: [short, longStill] },
    { id: 'a', name: 'A1', kind: 'audio', clips: [sound] },
  ] } };
  assert.throws(() => swapTimelineClipContents(doc, short.id, short.id), /distincts/);
  assert.throws(() => swapTimelineClipContents(doc, short.id, 'missing'), /introuvable/);
  assert.throws(() => swapTimelineClipContents(doc, short.id, sound.id), /visuels/);
  assert.throws(() => swapTimelineClipContents(doc, short.id, longStill.id), /durée/);
  assert.equal(doc.timeline.tracks[0].clips[0].media_id, shortVideo.id);
  assert.deepEqual(doc.timeline.tracks[0].clips[0].source_in, short.source_in);
});

test('duplicates an image clip with its exact frame duration and independent identity and timing', () => {
  const still = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const original = clipAt('original', still.id, 4, 46 / 30, 0);
  const doc = { ...project(), media: [still], timeline: { tracks: [{ id: 'v', name: 'V1', kind: 'video', clips: [original] }] } };
  const result = duplicateTimelineClips(doc, [original.id], ['copy']);
  const copy = result.project.timeline.tracks[0].clips.find((clip) => clip.id === 'copy');
  assert.equal(result.clipIds[0], 'copy');
  assert.equal(copy.media_id, still.id);
  assert.deepEqual(copy.duration, original.duration);
  assert.deepEqual(copy.source_in, original.source_in);
  assert.equal(frameTimeToSeconds(copy.start), 4 + 46 / 30);
  assert.notEqual(copy, original);
  assert.notEqual(copy.duration, original.duration);
  const extended = applyTimelineRows(result.project, toTimelineRows(result.project).map((row) => ({ ...row, actions: row.actions.map((action) => action.id === 'copy' ? { ...action, end: action.end + 2 } : action) })));
  assert.equal(frameTimeToSeconds(extended.timeline.tracks[0].clips.find((clip) => clip.id === 'copy').duration), frameTimeToSeconds(original.duration) + 2);
  assert.deepEqual(result.project.timeline.tracks[0].clips.find((clip) => clip.id === original.id), original);
});

test('duplicates trimmed video content independently and respects the source-duration limit', () => {
  const source = video('source', 10);
  const original = { ...clipAt('trimmed', source.id, 0, 2, 3), audio: { muted: false, volume_db: -6 } };
  const doc = { ...project(), media: [source], timeline: { tracks: [{ id: 'v', name: 'V1', kind: 'video', clips: [original] }] } };
  const result = duplicateTimelineClips(doc, [original.id], ['copy']);
  const copy = result.project.timeline.tracks[0].clips.find((clip) => clip.id === 'copy');
  assert.deepEqual(copy.source_in, original.source_in);
  assert.deepEqual(copy.duration, original.duration);
  assert.deepEqual(copy.audio, original.audio);
  assert.notEqual(copy.audio, original.audio);
  copy.audio.volume_db = -18;
  assert.equal(original.audio.volume_db, -6);
  assert.deepEqual(result.project.timeline.tracks[0].clips.find((clip) => clip.id === original.id), original);
  assert.throws(() => pasteTimelineClips(doc, copyTimelineClips(doc, [original.id]), 0.5), /occupée/);
  const invalidCopies = copyTimelineClips(doc, [original.id]);
  invalidCopies[0].clip.duration = { value: 240, timebase_num: 1, timebase_den: 30 };
  assert.throws(() => pasteTimelineClips(doc, invalidCopies, 12), /durée disponible/);
  const trimmed = applyTimelineRows(result.project, toTimelineRows(result.project).map((row) => ({ ...row, actions: row.actions.map((action) => action.id === 'copy' ? { ...action, start: action.start + 0.2, end: action.end - 0.2 } : action) })));
  const editedCopy = trimmed.timeline.tracks[0].clips.find((clip) => clip.id === 'copy');
  assert.equal(editedCopy.id, 'copy');
  assert.equal(frameTimeToSeconds(editedCopy.source_in), 3.2);
  assert.equal(frameTimeToSeconds(editedCopy.duration), 1.6);
  assert.deepEqual(trimmed.timeline.tracks[0].clips.find((clip) => clip.id === original.id), original);
});

test('a cut keeps clip mute and gain on both independently editable segments', () => {
  const source = video('source', 10);
  const original = { ...clipAt('trimmed', source.id, 0, 2, 3), audio: { muted: true, volume_db: -9 } };
  const doc = { ...project(), media: [source], timeline: { tracks: [{ id: 'v', name: 'V1', kind: 'video', clips: [original] }] } };
  const split = splitTimelineClip(doc, planTimelineClipSplit(doc, original.id, 1), 'right');
  const [left, right] = split.timeline.tracks[0].clips;
  assert.deepEqual(left.audio, { muted: true, volume_db: -9 });
  assert.deepEqual(right.audio, { muted: true, volume_db: -9 });
  assert.notEqual(left.audio, right.audio);
  const changedRight = { ...right, audio: { ...right.audio, muted: false, volume_db: -18 } };
  assert.deepEqual(left.audio, { muted: true, volume_db: -9 });
  assert.deepEqual(changedRight.audio, { muted: false, volume_db: -18 });
  const history = new TimelineHistory(split);
  const edited = { ...split, timeline: { ...split.timeline, tracks: split.timeline.tracks.map((track) => ({ ...track, clips: track.clips.map((clip) => clip.id === right.id ? changedRight : clip) })) } };
  history.record(split, edited);
  assert.deepEqual(history.undo(edited).timeline, split.timeline);
  assert.deepEqual(history.redo(split).timeline, edited.timeline);
  assert.deepEqual(JSON.parse(JSON.stringify(edited)).timeline, edited.timeline);
});

test('duplicates audio clips on their original track without sharing mutable timing values', () => {
  const music = { id: 'music', path: 'music.wav', name: 'music.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 20 } };
  const original = clipAt('audio-original', music.id, 1, 1.5, 2);
  const doc = { ...project(), media: [music], timeline: { tracks: [{ id: 'a', name: 'A1', kind: 'audio', clips: [original] }] } };
  const duplicate = duplicateTimelineClips(doc, [original.id], ['audio-copy']);
  const copied = duplicate.project.timeline.tracks[0].clips.find((clip) => clip.id === 'audio-copy');
  assert.equal(copied.media_id, music.id);
  assert.deepEqual(copied.source_in, original.source_in);
  assert.deepEqual(copied.duration, original.duration);
  assert.notEqual(copied.start, original.start);
  copied.start.value += 1;
  assert.equal(original.start.value, 30);
});

test('copy/paste preserves multi-clip spacing, refuses occupied slots atomically and survives project reload', () => {
  const still = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const first = clipAt('first', still.id, 1, 1);
  const second = clipAt('second', still.id, 4, 0.5);
  const doc = { ...project(), media: [still], timeline: { tracks: [{ id: 'v', name: 'V1', kind: 'video', clips: [first, second] }] } };
  const copies = copyTimelineClips(doc, [first.id, second.id]);
  const pasted = pasteTimelineClips(doc, copies, 10, ['paste-1', 'paste-2']);
  const clips = pasted.project.timeline.tracks[0].clips;
  assert.equal(frameTimeToSeconds(clips.find((clip) => clip.id === 'paste-1').start), 10);
  assert.equal(frameTimeToSeconds(clips.find((clip) => clip.id === 'paste-2').start), 13);
  assert.equal(validateTimelineDocument(JSON.parse(JSON.stringify(pasted.project))).valid, true);
  assert.throws(() => pasteTimelineClips(doc, copies, 1, ['bad-1', 'bad-2']), /occupée/);
  assert.equal(doc.timeline.tracks[0].clips.length, 2);
});

test('paste-here maps a copied clip to the chosen compatible track at the requested project frame', () => {
  const still = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const original = clipAt('original', still.id, 2, 1.5, 0.25);
  const doc = { ...project(), media: [still], timeline: { tracks: [
    { id: 'v1', name: 'V1', kind: 'video', clips: [original] },
    { id: 'v2', name: 'V2', kind: 'video', clips: [] },
    { id: 'a1', name: 'A1', kind: 'audio', clips: [] },
  ] } };
  const copies = copyTimelineClips(doc, [original.id]);
  assert.equal(canPasteTimelineClipsOnTrack(doc, copies, 'v2'), true);
  assert.equal(canPasteTimelineClipsOnTrack(doc, copies, 'a1'), false);
  assert.equal(canPasteTimelineClipsOnTrack(doc, copies, 'missing-track'), false);
  const pasted = pasteTimelineClips(doc, copies, 10.5, ['paste-here'], 'v2');
  const placed = pasted.project.timeline.tracks.find((track) => track.id === 'v2').clips[0];
  assert.equal(placed.id, 'paste-here');
  assert.equal(frameTimeToSeconds(placed.start), 10.5);
  assert.deepEqual(placed.duration, original.duration);
  assert.deepEqual(placed.source_in, original.source_in);
  assert.equal(placed.media_id, original.media_id);
  assert.notEqual(placed, original);
  assert.equal(doc.timeline.tracks.find((track) => track.id === 'v2').clips.length, 0);
  assert.equal(validateTimelineDocument(JSON.parse(JSON.stringify(pasted.project))).valid, true);
  const history = new TimelineHistory(doc);
  history.record(doc, pasted.project);
  const undone = history.undo(pasted.project);
  assert.equal(undone.timeline.tracks.find((track) => track.id === 'v2').clips.length, 0);
  assert.equal(history.redo(undone).timeline.tracks.find((track) => track.id === 'v2').clips[0].id, 'paste-here');
});

test('paste-here supports audio on a compatible existing audio track', () => {
  const music = { id: 'music', path: 'music.wav', name: 'music.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 20 } };
  const original = clipAt('audio-original', music.id, 1, 2, 3);
  const doc = { ...project(), media: [music], timeline: { tracks: [
    { id: 'a1', name: 'A1', kind: 'audio', clips: [original] },
    { id: 'a2', name: 'A2', kind: 'audio', clips: [] },
    { id: 'v1', name: 'V1', kind: 'video', clips: [] },
  ] } };
  const copies = copyTimelineClips(doc, [original.id]);
  assert.equal(canPasteTimelineClipsOnTrack(doc, copies, 'a2'), true);
  assert.equal(canPasteTimelineClipsOnTrack(doc, copies, 'v1'), false);
  const pasted = pasteTimelineClips(doc, copies, 6, ['audio-paste'], 'a2');
  const placed = pasted.project.timeline.tracks.find((track) => track.id === 'a2').clips[0];
  assert.equal(frameTimeToSeconds(placed.start), 6);
  assert.deepEqual(placed.duration, original.duration);
  assert.equal(placed.media_id, music.id);
});

test('paste-here refuses occupied or incompatible tracks without changing the project or clipboard', () => {
  const still = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const audio = { id: 'audio', path: 'audio.wav', name: 'audio.wav', media_type: 'audio', missing: false };
  const original = clipAt('original', still.id, 2, 1.5);
  const occupant = clipAt('occupant', still.id, 10.5, 1);
  const doc = { ...project(), media: [still, audio], timeline: { tracks: [
    { id: 'v1', name: 'V1', kind: 'video', clips: [original] },
    { id: 'v2', name: 'V2', kind: 'video', clips: [occupant] },
    { id: 'a1', name: 'A1', kind: 'audio', clips: [] },
  ] } };
  const copies = copyTimelineClips(doc, [original.id]);
  const beforeProject = JSON.stringify(doc);
  const beforeClipboard = JSON.stringify(copies);
  assert.throws(() => pasteTimelineClips(doc, copies, 10.5, ['collision'], 'v2'), /occupée/);
  assert.throws(() => pasteTimelineClips(doc, copies, 10.5, ['incompatible'], 'a1'), /incompatible/);
  assert.equal(JSON.stringify(doc), beforeProject);
  assert.equal(JSON.stringify(copies), beforeClipboard);
});

test('paste-here does not create tracks and refuses a multitrack copied group for a single target', () => {
  const still = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const a = clipAt('a', still.id, 1, 0.5);
  const b = clipAt('b', still.id, 3, 0.5);
  const doc = { ...project(), media: [still], timeline: { tracks: [
    { id: 'v1', name: 'V1', kind: 'video', clips: [a] },
    { id: 'v2', name: 'V2', kind: 'video', clips: [b] },
  ] } };
  const copies = copyTimelineClips(doc, [a.id, b.id]);
  assert.equal(canPasteTimelineClipsOnTrack(doc, copies, 'v1'), false);
  assert.throws(() => pasteTimelineClips(doc, copies, 8, ['copy-a', 'copy-b'], 'v1'), /même piste/);
  assert.equal(canPasteTimelineClipsOnTrack(doc, copyTimelineClips(doc, [a.id]), 'new-track'), false);
  assert.equal(doc.timeline.tracks.length, 2);
});

test('duplicate is one undoable/redoable timeline operation and save/reopen retains copied clips', () => {
  const still = { id: 'still', path: 'still.png', name: 'still.png', media_type: 'image', missing: false };
  const original = clipAt('original', still.id, 2, 1.5);
  const doc = { ...project(), media: [still], timeline: { tracks: [{ id: 'v', name: 'V1', kind: 'video', clips: [original] }] } };
  const history = new TimelineHistory(doc);
  const result = duplicateTimelineClips(doc, [original.id], ['copy']);
  history.record(doc, result.project);
  assert.equal(history.canUndo(), true);
  const undone = history.undo(result.project);
  assert.equal(undone.timeline.tracks[0].clips.length, 1);
  const redone = history.redo(undone);
  assert.equal(redone.timeline.tracks[0].clips.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(redone)).timeline, result.project.timeline);
});

test('timeline keyboard shortcuts preserve editable-field copy/paste and support clip selection groups', () => {
  assert.equal(resolveTimelineShortcut({ key: 'c', ctrlKey: true }), 'copy');
  assert.equal(resolveTimelineShortcut({ key: 'v', ctrlKey: true }), 'paste');
  assert.equal(resolveTimelineShortcut({ key: 'd', ctrlKey: true }), 'duplicate');
  assert.equal(resolveTimelineShortcut({ key: 'c', ctrlKey: true, altKey: true }), null);
  assert.equal(resolveTimelineShortcut({ key: 'v', ctrlKey: true, metaKey: true }), null);
  assert.equal(shouldToggleTimelineSelection({ ctrlKey: true }), true);
  assert.equal(shouldToggleTimelineSelection({ metaKey: true }), true);
  assert.equal(shouldToggleTimelineSelection({}), false);
});

test('exchange requires its explicit mode, a recognized drag, and a different clip target', () => {
  assert.equal(shouldCommitClipExchange(true, false, 'source', 'target'), false);
  assert.equal(shouldCommitClipExchange(true, true, 'source', null), false);
  assert.equal(shouldCommitClipExchange(true, true, 'source', 'source'), false);
  assert.equal(shouldCommitClipExchange(false, true, 'source', 'target'), false);
  assert.equal(shouldCommitClipExchange(true, true, 'source', 'target'), true);
  assert.equal(shouldCommitClipExchange(true, isTimelineDrag(100, 80, 102, 82), 'source', 'target'), false);
  assert.equal(shouldCommitClipExchange(true, isTimelineDrag(100, 80, 108, 80), 'source', 'target'), true);
});

test('track mute, solo and gain edits persist through one undo and redo transaction', () => {
  const initial = { ...project(), timeline: { tracks: [
    { id: 'v1', name: 'V1', kind: 'video', clips: [] },
    { id: 'a1', name: 'A1', kind: 'audio', clips: [] },
  ] } };
  const changed = { ...initial, timeline: { tracks: initial.timeline.tracks.map((track) => track.id === 'a1'
    ? { ...track, audio: { muted: true, solo: true, volume_db: -9 } }
    : track) } };
  const history = new TimelineHistory(initial);
  history.record(initial, changed);
  assert.equal(history.canUndo(), true);
  const undone = history.undo(changed);
  assert.equal(undone.timeline.tracks.find((track) => track.id === 'a1').audio, undefined);
  const redone = history.redo(undone);
  assert.deepEqual(redone.timeline.tracks.find((track) => track.id === 'a1').audio, { muted: true, solo: true, volume_db: -9 });
  const reopened = JSON.parse(JSON.stringify(redone));
  assert.deepEqual(reopened.timeline.tracks.find((track) => track.id === 'a1').audio, { muted: true, solo: true, volume_db: -9 });
});

test('clip audio edits change only the addressed clip, validate gain and round-trip through history', () => {
  const source = video('source', 10);
  const first = clipAt('first', source.id, 0, 2);
  const second = clipAt('second', source.id, 2, 2);
  const initial = { ...project(), media: [source], timeline: { tracks: [{ id: 'v', name: 'V1', kind: 'video', clips: [first, second] }] } };
  const changed = updateTimelineClipAudio(initial, first.id, { muted: true, volume_db: -12 });
  const changedFirst = changed.timeline.tracks[0].clips.find((clip) => clip.id === first.id);
  assert.deepEqual(changedFirst.audio, { muted: true, volume_db: -12 });
  assert.equal(changed.timeline.tracks[0].clips.find((clip) => clip.id === second.id), second);
  assert.equal(changedFirst.media_id, first.media_id);
  assert.deepEqual(changedFirst.start, first.start);
  assert.deepEqual(changedFirst.duration, first.duration);
  assert.throws(() => updateTimelineClipAudio(changed, first.id, { volume_db: -61 }), /compris entre/);
  assert.throws(() => updateTimelineClipAudio(initial, 'missing', { muted: true }), /introuvable/);

  const history = new TimelineHistory(initial);
  history.record(initial, changed);
  assert.equal(history.undo(changed).timeline.tracks[0].clips[0].audio, undefined);
  const redone = history.redo(initial);
  assert.deepEqual(redone.timeline, changed.timeline);
  assert.deepEqual(JSON.parse(JSON.stringify(redone)).timeline, changed.timeline);
});
