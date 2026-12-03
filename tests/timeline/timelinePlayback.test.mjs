import assert from 'node:assert/strict';
import test from 'node:test';
import { areTimelineSourcesReady, clampTimelineTime, prepareTimelinePlayback, resolveTimelinePlayback, timelineCutTarget, timelineDurationSeconds, timelinePlaybackResumeTime, timelineSelectionSeekTarget, timelineTimeAtClock } from '../../node_modules/.cache/amv-timeline-tests/timelinePlayback.js';
import { clipAudioSettings, clipGainLinear, montageMediaElementVolume, trackAudioIsAudible, trackAudioSettings, trackGainLinear } from '../../node_modules/.cache/amv-timeline-tests/timelinePlayback.js';
import { appendGeneratedMontage } from '../../node_modules/.cache/amv-timeline-tests/timelineOperations.js';

const frameTime = (seconds, fps = 30) => ({ value: seconds * fps, timebase_num: 1, timebase_den: fps });
const clip = (id, mediaId, start, duration, sourceIn = 0) => ({
  id, media_id: mediaId, start: frameTime(start), source_in: frameTime(sourceIn), duration: frameTime(duration),
});
const media = (id, media_type) => ({ id, path: `${id}.media`, name: id, media_type, missing: false });
const fixture = (tracks, entries) => ({
  id: 'p', name: 'Project', resolution: '1920x1080', fps: 30, created_at: 0, modified_at: 0,
  schema_version: 2, media: entries, timeline: { tracks },
});

test('transferred NTSC cuts prepare trimmed visuals before the boundary and keep intentional gaps', () => {
  const [a, b, song] = [media('a', 'video'), media('b', 'video'), media('song', 'audio')]
    .map((item) => ({ ...item, metadata: { duration_seconds: 10 } }));
  const project = { ...fixture([], [a, b, song]), fps: 29.97 };
  const montage = appendGeneratedMontage(project, 1, song, 8, [
    { media: a, startFrame: 0, frames: 6, sourceInUs: 1_000_000 },
    { media: b, startFrame: 6, frames: 1, sourceInUs: 2_000_000 },
    { media: a, startFrame: 7, frames: 1, sourceInUs: 3_000_000 },
  ]);
  const frame = (value) => value * 1001 / 30000;
  const resolve = prepareTimelinePlayback(montage);
  // Two equivalent computations can land on adjacent representable doubles.
  assert.equal(resolve(frame(1) + frame(6)).visualLayers[0].media.id, a.id);
  const before = resolve(frame(7) - 0.001, 1);
  const during = resolve(frame(7), 1);
  assert.deepEqual(before.upcomingVisuals.map(({ sourceSeconds }) => sourceSeconds), [2, 3]);
  assert.equal(during.visualLayers[0].clip.id, before.upcomingVisuals[0].clip.id);
  assert.equal(during.audioSources[0].clip.id, before.audioSources[0].clip.id);
  assert.deepEqual(resolve(frame(9), 1).upcomingVisuals, []);
  const track = montage.timeline.tracks.find(({ kind }) => kind === 'video');
  track.clips[1].start.value++;
  track.clips[2].start.value++;
  const withGap = prepareTimelinePlayback(montage);
  assert.deepEqual(withGap(frame(7), 1).visualLayers, []);
  assert.deepEqual(withGap(frame(7) - 0.001, 1).upcomingVisuals, []);
});

test('cut navigation restarts the interval then crosses to the preceding cut', () => {
  const project = fixture([{ id: 'v', kind: 'video', clips: [clip('a', 'm', 1, 2), clip('b', 'm', 3, 2)] }], [media('m', 'image')]);
  assert.equal(timelineCutTarget(project, 4, -1), 3);
  assert.equal(timelineCutTarget(project, 3, -1), 1);
  assert.equal(timelineCutTarget(project, 3, 1), 5);
  const transition = timelineTimeAtClock(3, 0, 500, 10, 2);
  assert.equal(transition, 4);
  assert.equal(timelineTimeAtClock(transition, 500, 1500, 10, 0.25), 4.25);
});

test('prepared playback supports repeated seeks over unsorted cuts and preserves overlapping layer order', () => {
  const project = fixture([
    { id: 'v1', name: 'V1', kind: 'video', clips: [clip('next', 'image', 1, 1), clip('first', 'image', 0, 1)] },
    { id: 'v2', name: 'V2', kind: 'video', clips: [clip('later', 'video', 0.5, 1, 2), clip('earlier', 'video', 0, 1)] },
  ], [media('image', 'image'), media('video', 'video')]);
  const resolve = prepareTimelinePlayback(project);
  const ids = (time) => resolve(time).visualLayers.map((entry) => entry.clip.id);
  assert.deepEqual(ids(1), ['later', 'next']);
  assert.deepEqual(ids(0.5), ['earlier', 'later', 'first']);
  assert.deepEqual(ids(2), []);
  assert.deepEqual(ids(0), ['earlier', 'first']);
  assert.equal(resolve(0.75).visualLayers[1].sourceSeconds, 2.25);
});

test('image 0–5s remains active until its exclusive end while audio continues to 9s', () => {
  const project = fixture([
    { id: 'v1', name: 'V1', kind: 'video', clips: [clip('still', 'image', 0, 5)] },
    { id: 'a1', name: 'A1', kind: 'audio', clips: [clip('music', 'audio', 0, 9)] },
  ], [media('image', 'image'), media('audio', 'audio')]);
  assert.equal(resolveTimelinePlayback(project, 0).visualLayers[0]?.clip.id, 'still');
  assert.equal(resolveTimelinePlayback(project, 4.9).visualLayers[0]?.clip.id, 'still');
  assert.equal(resolveTimelinePlayback(project, 5).visualLayers.length, 0);
  assert.equal(resolveTimelinePlayback(project, 7).audioSources[0]?.clip.id, 'music');
  assert.equal(timelineDurationSeconds(project), 9);
});

test('single-frame and alternating one/two-frame video and still cuts resolve at 24, 30, and 60 fps', () => {
  for (const fps of [24, 30, 60]) {
    const frame = 1 / fps;
    const cuts = [
      { id: `video-${fps}`, mediaId: 'video', frames: 1 },
      { id: `still-${fps}`, mediaId: 'image', frames: 2 },
      { id: `video-last-${fps}`, mediaId: 'video', frames: 1 },
    ];
    let startFrame = 0;
    const clips = cuts.map(({ id, mediaId, frames }) => {
      const value = {
        id,
        media_id: mediaId,
        start: { value: startFrame, timebase_num: 1, timebase_den: fps },
        source_in: { value: 0, timebase_num: 1, timebase_den: fps },
        duration: { value: frames, timebase_num: 1, timebase_den: fps },
      };
      startFrame += frames;
      return value;
    });
    const project = fixture([
      { id: 'v1', name: 'V1', kind: 'video', clips },
    ], [media('video', 'video'), media('image', 'image')]);

    let cursorFrame = 0;
    for (const cut of cuts) {
      assert.equal(resolveTimelinePlayback(project, cursorFrame * frame).visualLayers[0]?.clip.id, cut.id, `${fps} fps at frame ${cursorFrame}`);
      cursorFrame += cut.frames;
    }
    assert.equal(resolveTimelinePlayback(project, cursorFrame * frame).visualLayers.length, 0, `${fps} fps uses an exclusive final boundary`);
  }
});

test('a 33 ms readout cadence can miss a one-frame cut at 60 fps for an unfavorable phase', () => {
  const fps = 60;
  const frame = 1 / fps;
  const project = fixture([
    { id: 'v1', name: 'V1', kind: 'video', clips: [
      { ...clip('background', 'background', 0, 0), duration: { value: 2, timebase_num: 1, timebase_den: fps } },
      { ...clip('one-frame-cut', 'image', 0, 0), start: { value: 2, timebase_num: 1, timebase_den: fps }, duration: { value: 1, timebase_num: 1, timebase_den: fps } },
      { ...clip('after-cut', 'background', 0, 0), start: { value: 3, timebase_num: 1, timebase_den: fps }, duration: { value: fps, timebase_num: 1, timebase_den: fps } },
    ] },
  ], [media('background', 'video'), media('image', 'image')]);
  const throttledSamples = [0, 0.033, 0.066];
  const cutStart = 2 * frame;

  assert.equal(resolveTimelinePlayback(project, cutStart).visualLayers[0]?.clip.id, 'one-frame-cut');
  assert.equal(resolveTimelinePlayback(project, cutStart + frame - 1e-6).visualLayers[0]?.clip.id, 'one-frame-cut');
  assert.equal(throttledSamples.some((time) => time >= cutStart && time < cutStart + frame), false);
});

test('sampling phases show one-frame cuts are safe below the 33 ms cadence but missable at 60 fps', () => {
  const cadence = 0.033;
  const phaseOffsets = Array.from({ length: 34 }, (_, index) => index / 1000);
  const missedByRate = new Map();

  for (const fps of [24, 30, 60]) {
    const frame = 1 / fps;
    let missed = 0;
    for (const phase of phaseOffsets) {
      const samples = Array.from({ length: 6 }, (_, index) => index * cadence);
      if (!samples.some((time) => time >= phase && time < phase + frame)) missed++;
    }
    missedByRate.set(fps, missed);
  }

  assert.equal(missedByRate.get(24), 0);
  assert.equal(missedByRate.get(30), 0);
  assert.ok(missedByRate.get(60) > 0);
});

test('audio beginning exactly at zero and audio beginning one frame later both resolve at their first sample', () => {
  const zeroProject = fixture([
    { id: 'a1', name: 'A1', kind: 'audio', clips: [clip('music-zero', 'audio', 0, 4, 0)] },
  ], [media('audio', 'audio')]);
  const atZero = resolveTimelinePlayback(zeroProject, 0).audioSources[0];
  assert.equal(atZero?.clip.id, 'music-zero');
  assert.equal(atZero?.timelineStart, 0);
  assert.equal(atZero?.sourceSeconds, 0);
  assert.equal(resolveTimelinePlayback(zeroProject, 4).audioSources.length, 0);

  const delayedProject = fixture([
    { id: 'a1', name: 'A1', kind: 'audio', clips: [clip('music-delayed', 'audio', 1 / 30, 4, 0)] },
  ], [media('audio', 'audio')]);
  assert.equal(resolveTimelinePlayback(delayedProject, 0).audioSources.length, 0);
  assert.equal(resolveTimelinePlayback(delayedProject, 1 / 30).audioSources[0]?.sourceSeconds, 0);
});

test('visual gaps resolve to black and late visual clips begin at their timeline position', () => {
  const project = fixture([{ id: 'v1', name: 'V1', kind: 'video', clips: [clip('still', 'image', 3, 2), clip('later', 'image', 7, 1)] }], [media('image', 'image')]);
  assert.equal(resolveTimelinePlayback(project, 2.99).visualLayers.length, 0);
  assert.equal(resolveTimelinePlayback(project, 3).visualLayers[0]?.sourceSeconds, 0);
  assert.equal(resolveTimelinePlayback(project, 5).visualLayers.length, 0);
  assert.equal(resolveTimelinePlayback(project, 6.99).visualLayers.length, 0);
  assert.equal(resolveTimelinePlayback(project, 7).visualLayers[0]?.clip.id, 'later');
});

test('a still image can be extended beyond its default five-second insertion length', () => {
  const project = fixture([
    { id: 'v1', name: 'V1', kind: 'video', clips: [clip('still', 'image', 0, 9)] },
    { id: 'a1', name: 'A1', kind: 'audio', clips: [clip('music', 'audio', 0, 9)] },
  ], [media('image', 'image'), media('audio', 'audio')]);
  assert.equal(resolveTimelinePlayback(project, 8.99).visualLayers[0]?.clip.id, 'still');
  assert.equal(timelineDurationSeconds(project), 9);
});

test('visual layers resolve bottom-to-top while interleaved audio rows stay outside composition', () => {
  const project = fixture([
    { id: 'v1', name: 'V1', kind: 'video', clips: [clip('base', 'video', 0, 10, 2)] },
    { id: 'a1', name: 'A1', kind: 'audio', clips: [clip('sound', 'audio', 0, 8)] },
    { id: 'v2', name: 'V2', kind: 'video', clips: [clip('overlay', 'image', 0, 10)] },
  ], [media('video', 'video'), media('audio', 'audio'), media('image', 'image')]);
  const snapshot = resolveTimelinePlayback(project, 4);
  assert.deepEqual(snapshot.visualLayers.map((entry) => entry.clip.id), ['overlay', 'base']);
  assert.deepEqual(snapshot.visualLayers.map((entry) => entry.sourceSeconds), [4, 6]);
  assert.deepEqual(snapshot.audioSources.map((entry) => entry.clip.id), ['sound']);
});

test('V1 foreground, V2 middle, and V3 background resolve in display order across seeks and reordering', () => {
  const tracks = [
    { id: 'v1', name: 'V1', kind: 'video', clips: [clip('front-still', 'front', 0, 5)] },
    { id: 'a1', name: 'A1', kind: 'audio', clips: [clip('sound', 'audio', 0, 12)] },
    { id: 'v2', name: 'V2', kind: 'video', clips: [clip('middle-still', 'middle', 1, 8)] },
    { id: 'v3', name: 'V3', kind: 'video', clips: [clip('background', 'video', 0, 12, 3)] },
  ];
  const project = fixture(tracks, [
    { ...media('front', 'image'), name: 'bright-pink-foreground.png' },
    { ...media('middle', 'image'), name: 'blue-middle.png' },
    { ...media('video', 'video'), name: 'dark-background.mp4' },
    media('audio', 'audio'),
  ]);

  const fullStack = resolveTimelinePlayback(project, 2);
  assert.deepEqual(fullStack.visualLayers.map((entry) => entry.clip.id), ['background', 'middle-still', 'front-still']);
  assert.deepEqual(fullStack.visualLayers.map((entry) => entry.sourceSeconds), [5, 1, 2]);
  assert.deepEqual(fullStack.audioSources.map((entry) => entry.clip.id), ['sound']);

  const afterForegroundEnds = resolveTimelinePlayback(project, 5);
  assert.deepEqual(afterForegroundEnds.visualLayers.map((entry) => entry.clip.id), ['background', 'middle-still']);
  assert.equal(afterForegroundEnds.visualLayers[0]?.sourceSeconds, 8);

  const afterBothStillsEnd = resolveTimelinePlayback(project, 9);
  assert.deepEqual(afterBothStillsEnd.visualLayers.map((entry) => entry.clip.id), ['background']);
  assert.equal(afterBothStillsEnd.visualLayers[0]?.sourceSeconds, 12);

  const reordered = { ...project, timeline: { tracks: [tracks[2], tracks[1], tracks[0], tracks[3]] } };
  assert.deepEqual(resolveTimelinePlayback(reordered, 2).visualLayers.map((entry) => entry.clip.id), ['background', 'front-still', 'middle-still']);
});

test('missing and incompatible references contribute no playable layer or audio', () => {
  const missing = { ...media('gone', 'image'), missing: true };
  const project = fixture([
    { id: 'v1', name: 'V1', kind: 'video', clips: [clip('gone-clip', 'gone', 0, 5), clip('wrong-kind', 'audio', 0, 5)] },
  ], [missing, media('audio', 'audio')]);
  assert.equal(resolveTimelinePlayback(project, 1).visualLayers.length, 0);
});

test('timeline clock clamps seeks and playback at both project boundaries', () => {
  assert.equal(clampTimelineTime(-1, 9), 0);
  assert.equal(clampTimelineTime(7, 9), 7);
  assert.equal(clampTimelineTime(12, 9), 9);
  assert.equal(timelineTimeAtClock(2, 1000, 3500, 9), 4.5);
  assert.equal(timelineTimeAtClock(8.9, 1000, 3000, 9), 9);
  assert.equal(timelineTimeAtClock(2, 2000, 1000, 9), 2);
});

test('several audio clips remain independently active and source offsets follow trims', () => {
  const project = fixture([
    { id: 'a1', name: 'A1', kind: 'audio', clips: [clip('music', 'audio', 0, 9, 1)] },
    { id: 'a2', name: 'A2', kind: 'audio', clips: [clip('impact', 'impact', 2, 3, 0.25)] },
  ], [media('audio', 'audio'), media('impact', 'audio')]);
  const beforeImpact = resolveTimelinePlayback(project, 1.99);
  assert.deepEqual(beforeImpact.audioSources.map((entry) => entry.clip.id), ['music']);
  const layeredAudio = resolveTimelinePlayback(project, 2.5);
  assert.deepEqual(layeredAudio.audioSources.map((entry) => entry.clip.id), ['music', 'impact']);
  assert.deepEqual(layeredAudio.audioSources.map((entry) => entry.sourceSeconds), [3.5, 0.75]);
});

test('resolving playback is read-only and does not alter project data or clip timing', () => {
  const project = fixture([
    { id: 'v1', name: 'V1', kind: 'video', clips: [clip('still', 'image', 0, 5)] },
  ], [media('image', 'image')]);
  const before = JSON.stringify(project);
  resolveTimelinePlayback(project, 2.5);
  assert.equal(JSON.stringify(project), before);
});

test('playback readiness waits for every active video/audio source before starting', () => {
  assert.equal(areTimelineSourcesReady([], []), true);
  assert.equal(areTimelineSourcesReady(['video'], []), false);
  assert.equal(areTimelineSourcesReady(['video', 'audio-1', 'audio-2'], ['video', 'audio-2']), false);
  assert.equal(areTimelineSourcesReady(['video', 'audio-1'], ['audio-1', 'video']), true);
});

test('selecting a clip seeks to its first frame only while paused and outside the clip', () => {
  assert.equal(timelineSelectionSeekTarget(0, 4, 1, false), 4);
  assert.equal(timelineSelectionSeekTarget(4.25, 4, 1, false), null);
  assert.equal(timelineSelectionSeekTarget(5, 4, 1, false), 4);
  assert.equal(timelineSelectionSeekTarget(0, 4, 1, true), null);
});

test('playback resume preserves the current montage position instead of restarting at zero', () => {
  assert.equal(timelinePlaybackResumeTime(4.25, 10), 4.25);
  assert.equal(timelinePlaybackResumeTime(10, 10), 10);
  assert.equal(timelinePlaybackResumeTime(11, 10), 10);
});

test('legacy tracks default to neutral audio settings and dB attenuation is converted consistently', () => {
  const track = { id: 'a1', name: 'A1', kind: 'audio', clips: [] };
  assert.deepEqual(trackAudioSettings(track), { muted: false, solo: false, volume_db: 0 });
  assert.equal(trackGainLinear(track), 1);
  assert.ok(Math.abs(trackGainLinear({ ...track, audio: { volume_db: -6 } }) - 0.501187) < 1e-5);
});

test('mute and multiple solo tracks apply to embedded video audio and explicit audio without affecting images', () => {
  const project = fixture([
    { id: 'v1', name: 'V1', kind: 'video', clips: [clip('video-sound', 'video', 0, 5)] },
    { id: 'v2', name: 'V2', kind: 'video', clips: [clip('still', 'image', 0, 5)], audio: { solo: true } },
    { id: 'a1', name: 'A1', kind: 'audio', clips: [clip('music', 'audio', 0, 5)], audio: { solo: true } },
    { id: 'a2', name: 'A2', kind: 'audio', clips: [clip('impact', 'impact', 0, 5)] },
  ], [media('video', 'video'), media('image', 'image'), media('audio', 'audio'), media('impact', 'audio')]);

  const soloMix = resolveTimelinePlayback(project, 1);
  assert.equal(soloMix.visualLayers.length, 2, 'solo must not hide visual layers');
  assert.equal(soloMix.visualLayers.find((entry) => entry.clip.id === 'video-sound').audioAudible, false);
  assert.equal(soloMix.visualLayers.find((entry) => entry.clip.id === 'still').audioAudible, true);
  assert.deepEqual(soloMix.audioSources.map((entry) => entry.clip.id), ['music']);

  const mutedSolo = { ...project, timeline: { tracks: project.timeline.tracks.map((track) => track.id === 'a1' ? { ...track, audio: { solo: true, muted: true } } : track) } };
  const mutedMix = resolveTimelinePlayback(mutedSolo, 1);
  assert.equal(mutedMix.visualLayers.find((entry) => entry.clip.id === 'video-sound').audioAudible, false);
  assert.deepEqual(mutedMix.audioSources, []);

  const withoutSolo = { ...project, timeline: { tracks: project.timeline.tracks.map((track) => ({ ...track, audio: { muted: track.id === 'v1' } })) } };
  assert.deepEqual(resolveTimelinePlayback(withoutSolo, 1).audioSources.map((entry) => entry.clip.id), ['music', 'impact']);
  assert.equal(resolveTimelinePlayback(withoutSolo, 1).visualLayers.find((entry) => entry.clip.id === 'video-sound').audioAudible, false);
});

test('clip mute and gain are independent and combine with track mute and solo without hiding video', () => {
  const first = { ...clip('first', 'video', 0, 2), audio: { muted: true, volume_db: -6 } };
  const second = clip('second', 'video', 2, 2);
  const audioA = { ...clip('audio-a', 'audio', 0, 2), audio: { volume_db: -12 } };
  const audioB = clip('audio-b', 'audio', 2, 2);
  const project = fixture([
    { id: 'v1', name: 'V1', kind: 'video', clips: [first, second] },
    { id: 'a1', name: 'A1', kind: 'audio', clips: [audioA, audioB] },
  ], [media('video', 'video'), media('audio', 'audio')]);

  const atOne = resolveTimelinePlayback(project, 1);
  assert.equal(atOne.visualLayers[0].clip.id, 'first', 'muting a clip must preserve its video layer');
  assert.equal(atOne.visualLayers[0].audioAudible, false);
  assert.equal(atOne.visualLayers[0].audioGain, 10 ** (-6 / 20));
  assert.equal(atOne.audioSources[0].clip.id, 'audio-a');
  assert.equal(atOne.audioSources[0].audioGain, 10 ** (-12 / 20));

  const atThree = resolveTimelinePlayback(project, 3);
  assert.equal(atThree.visualLayers[0].audioAudible, true, 'another clip on the same track stays audible');
  assert.equal(atThree.audioSources[0].clip.id, 'audio-b');

  const trackMuted = { ...project, timeline: { tracks: project.timeline.tracks.map((track) => track.id === 'a1' ? { ...track, audio: { muted: true } } : track) } };
  assert.deepEqual(resolveTimelinePlayback(trackMuted, 1).audioSources, [], 'track mute also overrides clip settings');
  const soloElsewhere = { ...project, timeline: { tracks: project.timeline.tracks.map((track) => track.id === 'v1' ? { ...track, audio: { solo: true } } : track) } };
  assert.deepEqual(resolveTimelinePlayback(soloElsewhere, 1).audioSources, [], 'track solo remains the global source filter');

  assert.deepEqual(clipAudioSettings(clip('legacy', 'video', 0, 1)), { muted: false, volume_db: 0 });
  assert.equal(clipGainLinear({ ...clip('attenuated', 'video', 0, 1), audio: { volume_db: -6 } }), trackGainLinear({ id: 'a', name: 'A1', kind: 'audio', clips: [], audio: { volume_db: -6 } }));
});

test('monitor applies combined track and clip gain once on top of its listening level', () => {
  const track = { id: 'a1', name: 'A1', kind: 'audio', clips: [], audio: { volume_db: -6 } };
  const clipGain = clipGainLinear({ ...clip('clip', 'audio', 0, 1), audio: { volume_db: -6 } });
  const combined = trackGainLinear(track) * clipGain;
  assert.ok(Math.abs(montageMediaElementVolume(0.8, combined) - 0.8 * 10 ** (-12 / 20)) < 1e-9);
  assert.equal(montageMediaElementVolume(0.8, 0), 0);
});
