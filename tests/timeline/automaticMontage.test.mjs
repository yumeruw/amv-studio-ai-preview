import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { montageAppendFrame, planAutomaticMontage } from '../../node_modules/.cache/amv-timeline-tests/automaticMontage.js';
import { addMediaAtTime, appendGeneratedMontage, planTimelineClipSplit, splitTimelineClip, updateTimelineClipAudio } from '../../node_modules/.cache/amv-timeline-tests/timelineOperations.js';
import { validateTimelineDocument } from '../../node_modules/.cache/amv-timeline-tests/timelineEditorAdapter.js';
import { TimelineHistory } from '../../node_modules/.cache/amv-timeline-tests/timelineHistory.js';
import { projectFramesToSeconds, secondsToProjectFrames } from '../../node_modules/.cache/amv-timeline-tests/frameRate.js';
import { editStudioPlan, numberStudioSections, readStudioDirection, studioPlanIsContiguous, studioSections,
  resolveStudioIntent, studioQueries } from '../../node_modules/.cache/amv-timeline-tests/studioDirection.js';
import { reviewStudioDraft } from '../../node_modules/.cache/amv-timeline-tests/studioDraftReview.js';

const fps = 29.97;
const rhythm = {
  duration_seconds: 12,
  beats_seconds: Array.from({ length: 23 }, (_, i) => (i + 1) * 0.5),
  onsets: [{ accent: true, time_seconds: 1.05, strength: 1 }],
  intensity: Array.from({ length: 12 }, (_, i) => ({ time_seconds: i, rms: i < 6 ? 0.9 : 0.1 })),
};
const sources = ['a.mp4', 'b.mp4'].map((source) => ({ source, scenes: [{ start_us: 500_000, end_us: 8_500_000 }] }));
const generate = (pace, signal = new AbortController().signal, progress = () => {}) =>
  planAutomaticMontage(fps, 'music.wav', rhythm, sources, pace, signal, progress);

test('adapts cut density, snaps a nearby accent and uses nonoverlapping source windows when possible', async () => {
  const fast = await generate('fast');
  const calm = await generate('calm');
  const auto = await generate('auto');
  assert.ok(fast.cuts.length > calm.cuts.length);
  assert.equal(auto.cuts[0].frames, secondsToProjectFrames(1.05, fps));
  assert.equal(auto.cuts.reduce((sum, clip) => sum + clip.frames, 0), auto.frames);
  assert.equal(auto.reused, 0);
  assert.notEqual(auto.cuts[0].source, auto.cuts[1].source);
  for (const { source, scenes: [bounds] } of sources) {
    let end = bounds.start_us;
    for (const clip of auto.cuts.filter((cut) => cut.source === source)) {
      assert.ok(clip.sourceInUs >= end);
      end = clip.sourceInUs + 1e6 * projectFramesToSeconds(clip.frames, fps);
      assert.ok(end <= bounds.end_us);
    }
  }
});

test('cancels generation before publishing a result and rejects inadequate sources', async () => {
  const controller = new AbortController();
  await assert.rejects(generate('fast', controller.signal, () => controller.abort()), { name: 'AbortError' });
  await assert.rejects(planAutomaticMontage(fps, 'music.wav', rhythm, [], 'fast', new AbortController().signal, () => {}), /trop courts/);
});

test('chooses the more visually active shot for louder music when both shots fit', async () => {
  const indexed = sources.map((entry, index) => ({
    ...entry, scenes: entry.scenes.map((scene) => ({ ...scene, visual_change: 1 + index * 4 })),
  }));
  const plan = await planAutomaticMontage(fps, 'music.wav', rhythm, indexed, 'auto', new AbortController().signal, () => {});
  assert.equal(plan.cuts[0].source, indexed[1].source);
});

test('prefers measured visual intensity even when the older cut score favors another source', async () => {
  const indexed = sources.map((entry, index) => ({
    ...entry, scenes: entry.scenes.map((scene) => ({
      ...scene, visual_change: index ? 1 : 50,
      visual: {
        intensity: index ? 0.85 : 0.10, activity: index ? 0.9 : 0.1,
        motion_type: index ? 'zoom_in' : 'static', motion_magnitude: index ? 0.8 : 0,
        brightness: 0.5, contrast: 0.2, flash_count: 0,
      },
    })),
  }));
  const run = (inputs) => planAutomaticMontage(fps, 'music.wav', rhythm, inputs, 'auto', new AbortController().signal, () => {});
  const legacy = await run(indexed.map((entry) => ({
    ...entry, scenes: entry.scenes.map(({ visual, ...scene }) => scene),
  })));
  const enriched = await run(indexed);
  assert.equal(legacy.cuts[0].source, indexed[0].source);
  assert.equal(enriched.cuts[0].source, indexed[1].source);
  assert.equal(legacy.frames, enriched.frames);
});

test('appends an editable document in one history transaction with muted originals and audible music', async () => {
  const plan = await generate('auto');
  const media = ['a.mp4', 'b.mp4', 'music.wav'].map((path) => ({
    id: path, name: path, path, media_type: path.endsWith('.wav') ? 'audio' : 'video',
    metadata: { duration_seconds: 12 }, missing: false,
  }));
  const previous = addMediaAtTime({ id: 'project', fps, media, timeline: { tracks: [] } }, media[0], 0);
  const start = montageAppendFrame(previous);
  const next = appendGeneratedMontage(previous, start, media[2], plan.frames,
    plan.cuts.map((cut) => ({ ...cut, media: media.find((entry) => entry.path === cut.source) })));
  const [video, existing, audio] = next.timeline.tracks;
  assert.deepEqual(existing.clips, previous.timeline.tracks[0].clips);
  assert.equal(video.clips[0].start.value, start);
  assert.deepEqual(audio.clips[0].start, video.clips[0].start);
  assert.equal(audio.clips[0].duration.value, plan.frames);
  assert.equal(audio.clips[0].audio?.muted, undefined);
  assert.ok(video.clips.every((clip) => clip.audio.muted));
  const history = new TimelineHistory(previous);
  history.record(previous, next);
  const undone = history.undo(next);
  assert.deepEqual(undone, previous);
  assert.deepEqual(history.redo(undone), next);
  const reopened = JSON.parse(JSON.stringify(next));
  assert.deepEqual(validateTimelineDocument(reopened), { valid: true, error: null });
  const edited = updateTimelineClipAudio(reopened, video.clips[0].id, { muted: false });
  const split = planTimelineClipSplit(edited, video.clips[0].id, projectFramesToSeconds(start + 2, fps));
  const cut = splitTimelineClip(edited, split, 'retouched-clip');
  assert.equal(cut.timeline.tracks[0].clips[0].audio?.muted, undefined);
  assert.equal(cut.timeline.tracks[0].clips.length, video.clips.length + 1);
});

test('opposite semantic rankings change the first plan without moving beat-aligned cuts', async () => {
  const relevance = sources.map(({ source, scenes: [scene] }, index) => ({ source, ...scene, score: index ? 0.30 : 0.15 }));
  const run = (scores) => planAutomaticMontage(fps, 'music.wav', rhythm, sources, 'auto', new AbortController().signal, () => {}, scores);
  const first = await run(relevance);
  const second = await run(relevance.map((match) => ({ ...match, score: 0.45 - match.score })));
  assert.equal(first.cuts[0].source, sources[1].source);
  assert.equal(second.cuts[0].source, sources[0].source);
  assert.deepEqual(first.cuts.map(({ startFrame, frames }) => [startFrame, frames]),
    second.cuts.map(({ startFrame, frames }) => [startFrame, frames]));
});

const directedRhythm = {
  ...rhythm, duration_seconds: 16,
  beats_seconds: Array.from({ length: 31 }, (_, i) => (i + 1) / 2),
  sections: [{ start_seconds: 0, end_seconds: 8, kind: 'drop' }, { start_seconds: 8, end_seconds: 16, kind: 'drop' }],
};
const passages = studioSections(directedRhythm, 30);
const catalog = ['forest.mp4', 'city.mp4', 'lake.mp4', 'dunes.mp4'].map((source) => ({
  source, scenes: [{ start_us: 0, end_us: 40_000_000 }],
}));
const query = (preferred) => catalog.map(({ source }) => ({ source, start_us: 0, score: source === preferred ? 0.9 : 0.1 }));
const baseDirection = { music: 'music.wav', global: 'forest', density: 50, sections: {} };
const runDirected = (direction, extra = {}) => planAutomaticMontage(30, 'music.wav', directedRhythm, catalog, 50,
  new AbortController().signal, () => {}, [], {
    direction, matches: new Map([['forest', query('forest.mp4')], ['city', query('city.mp4')]]), ...extra,
  });

test('WD evidence keeps a known character across successive shots without reusing one or selecting text cards', async () => {
  const scene = (start, name, artifact = null) => ({
    start_us: start * 1e6, end_us: start * 1e6 + 1_300_000,
    content: { samples: 3, artifact, tags: [{ name, category: 4, score: 0.95, frames: 3 }] },
  });
  const inputs = [
    { source: 'series - 01.mp4', scenes: [scene(0, 'guts_(berserk)'), scene(2, 'guts_(berserk)'), scene(4, 'guts_(berserk)')] },
    { source: 'another.mp4', scenes: [scene(0, 'somebody_else'), scene(2, 'somebody_else'), scene(4, 'somebody_else')] },
    { source: 'credits.mp4', scenes: [scene(0, 'guts_(berserk)', 'credits')] },
  ];
  const music = { duration_seconds: 3, beats_seconds: [0.5, 1, 1.5, 2, 2.5], onsets: [], intensity: [] };
  const matches = inputs.flatMap(({ source, scenes }) => scenes.map((shot) => ({ source, ...shot,
    score: source === 'credits.mp4' ? 0.95 : source === 'another.mp4' ? 0.42 : 0.38,
  })));
  const run = (sources, globalAvoid) => planAutomaticMontage(30, 'music.wav', music, sources, 'fast',
    new AbortController().signal, () => {}, [], { direction: { music: 'music.wav', global: 'Guts', globalAvoid, density: 100, sections: {} },
      matches: new Map([['Guts', matches]]) });
  const withTags = await run(inputs);
  const withoutTags = await run(inputs.map(({ source, scenes }) => ({ source, scenes: scenes.map(({ content, ...shot }) => shot) })));
  assert.equal(withoutTags.cuts[0].source, 'credits.mp4');
  assert.deepEqual(withTags.cuts.map(({ source }) => source), Array(3).fill(inputs[0].source));
  assert.equal(new Set(withTags.cuts.map(({ sourceInUs }) => sourceInUs)).size, 3);
  assert.deepEqual(withTags.cuts.map(({ startFrame, frames }) => [startFrame, frames]),
    withoutTags.cuts.map(({ startFrame, frames }) => [startFrame, frames]));
  assert.ok((await run(inputs, 'Guts')).cuts.every(({ source }) => source === 'another.mp4'));
  await assert.rejects(run(inputs, 'Sans Guts ni somebody_else'), /allExcluded/);
});

test('a recap with distinct source bounds does not repeat the same imagery back to back', async () => {
  const first = ['d5a12ee4b82cf1a8', 'b5aa12ee4b82cf1a', '9c42e71dbdef1414'];
  const similar = ['d5a12ee4b82cf1a0', 'b5aa12ee4b82cf10', '9c42e71dbdef1418'];
  const different = ['1234567812345678', '8765432187654321', '0123456789abcdef'];
  const inputs = ['episode 1', 'recap', 'original continuation'].map((source, i) => ({ source, scenes: [{
    start_us: 0, end_us: 1_100_000, content: { samples: 3, artifact: null, tags: [], fingerprints: [first, similar, different][i] },
  }] }));
  const music = { duration_seconds: 2, beats_seconds: [0.5, 1, 1.5], onsets: [], intensity: [] };
  const relevance = inputs.map(({ source }, i) => ({ source, start_us: 0, end_us: 1_100_000, score: [0.90, 0.88, 0.81][i] }));
  const plan = await planAutomaticMontage(30, 'music.wav', music, inputs, 'fast',
    new AbortController().signal, () => {}, relevance);
  assert.deepEqual(plan.cuts.map(({ source }) => source), ['episode 1', 'original continuation']);
});

test('a tag exclusion shortens available beat windows without bringing the excluded scene back', async () => {
  const music = { duration_seconds: 3, beats_seconds: [0.5, 1, 1.5, 2, 2.5], onsets: [], intensity: [] };
  const content = { samples: 3, artifact: null, tags: [{ name: 'blood', category: 0, score: 0.96, frames: 3 }] };
  const inputs = [
    { source: 'excluded.mp4', scenes: [{ start_us: 0, end_us: 3_900_000, content }] },
    { source: 'allowed.mp4', scenes: [0, 2_000_000, 4_000_000].map((start_us) => ({ start_us, end_us: start_us + 1_100_000 })) },
  ];
  const plan = await planAutomaticMontage(30, 'music.wav', music, inputs, 'calm', new AbortController().signal, () => {}, [],
    { direction: { music: 'music.wav', global: '', globalAvoid: 'Sans sang', density: 10, sections: {} } });
  assert.deepEqual(plan.cuts.map(({ source, frames }) => [source, frames]), Array(3).fill(['allowed.mp4', 30]));
});

test('repeated drops have independent descriptions and pace; automatic ignores the global prompt', async () => {
  const [first, second] = passages;
  assert.notEqual(first.id, second.id);
  assert.deepEqual(numberStudioSections([...passages, { id: 'gap:480', kind: 'unknown', start: 480, end: 500 }])
    .map(({ id, occurrence }) => [id, occurrence]), [[first.id, 1], [second.id, 2], ['gap:480', undefined]]);
  const direction = { ...baseDirection, sections: {
    [first.id]: { mode: 'custom', description: 'forest', pace: 0 },
    [second.id]: { mode: 'custom', prefer: 'city', pace: 100 },
  } };
  const plan = await runDirected(direction);
  const firstCuts = plan.cuts.filter((cut) => cut.startFrame < first.end);
  const secondCuts = plan.cuts.filter((cut) => cut.startFrame >= second.start);
  assert.equal(firstCuts[0].source, 'forest.mp4');
  assert.equal(secondCuts[0].source, 'city.mp4');
  assert.ok(firstCuts.length < secondCuts.length);
  assert.equal(firstCuts.at(-1).startFrame + firstCuts.at(-1).frames, second.start);
  assert.deepEqual(resolveStudioIntent({ ...direction, sections: { [first.id]: { mode: 'auto', description: 'city' } } }, first.id), {});
  assert.deepEqual(resolveStudioIntent(baseDirection, first.id), { description: 'forest', pace: 50 });
});

test('several artistic criteria favor a scene that fits the action and mood together', async () => {
  const [first] = passages;
  const scores = (values) => catalog.map(({ source }, index) => ({ source, start_us: 0, score: values[index] }));
  const matches = new Map([
    ['red cloaked fighter', scores([0.85, 0.9, 0.9, 0.1])],
    ['swift sword exchange', scores([0.76, 0.9, 0.2, 0.1])],
    ['tense anticipation', scores([0.75, 0.1, 0.7, 0.5])],
    ['solitary figure alone', scores([0.2, 0.4, 0.7, 0.9])],
    ['silently watching the horizon', scores([0.1, 0.3, 0.8, 0.9])],
    ['melancholy and stillness', scores([0.1, 0.2, 0.6, 0.9])],
  ]);
  const create = (prefer, action, mood) => runDirected({ ...baseDirection, sections: {
    [first.id]: { mode: 'custom', prefer, action, mood },
  } }, { matches });
  const duel = await create('red cloaked fighter', 'swift sword exchange', 'tense anticipation');
  const solitude = await create('solitary figure alone', 'silently watching the horizon', 'melancholy and stillness');
  assert.equal(duel.cuts[0].source, 'forest.mp4');
  assert.equal(solitude.cuts[0].source, 'dunes.mp4');
  assert.deepEqual(duel.cuts.map(({ startFrame, frames }) => [startFrame, frames]),
    solitude.cuts.map(({ startFrame, frames }) => [startFrame, frames]));
});

test('global preferences and strict scene ranges still apply to automatic passages', async () => {
  const [first] = passages;
  const direction = { ...baseDirection, sections: { [first.id]: { mode: 'auto', avoid: 'ignored' } },
    globalAvoid: 'opening credits', excluded: [{ source: 'forest.mp4', start_us: 5_000_000, end_us: 7_000_000 }] };
  const calls = [];
  const plan = await runDirected(direction, { matches: undefined, query: async (text) => {
    calls.push(text);
    return query(text === 'opening credits' ? 'city.mp4' : 'forest.mp4');
  } });
  assert.equal(plan.cuts[0].source, 'lake.mp4');
  assert.ok(calls.includes('opening credits'));
  assert.ok(!calls.includes('ignored'));
  assert.ok(plan.cuts.every(({ source }) => source !== 'forest.mp4'));
  const original = await runDirected(baseDirection);
  const locked = editStudioPlan(original, { kind: 'lock', start: 0, value: true }, catalog).plan;
  await assert.rejects(runDirected(direction, { existing: locked }), /excludedFixed/);
  const serialized = readStudioDirection(JSON.parse(JSON.stringify(direction)));
  assert.deepEqual(serialized.excluded, direction.excluded);
  assert.deepEqual(studioQueries({ prefer: 'fighter', description: ' fighter ', avoid: direction.globalAvoid }, direction.globalAvoid),
    { positive: ['fighter'], negative: ['opening credits'] });
});

test('regenerating a section can change its rhythm without touching locked or outside cuts', async () => {
  const [first, second] = passages;
  const previous = await runDirected({ ...baseDirection, density: 100 });
  const locked = editStudioPlan(previous, { kind: 'lock', start: second.start, value: true }, catalog).plan;
  const next = await runDirected({ ...baseDirection, sections: { [second.id]: { mode: 'custom', description: 'city', pace: 0 } } },
    { existing: locked, target: { kind: 'section', id: second.id } });
  assert.deepEqual(next.cuts.filter((cut) => cut.startFrame < first.end), previous.cuts.filter((cut) => cut.startFrame < first.end));
  assert.deepEqual(next.cuts.find((cut) => cut.startFrame === second.start), locked.cuts.find((cut) => cut.startFrame === second.start));
  assert.ok(next.cuts.length < previous.cuts.length);
  assert.ok(studioPlanIsContiguous(next));
  await assert.rejects(runDirected(baseDirection, { existing: locked, target: { kind: 'cut', start: second.start } }), /lockedCut/);
});

test('alternatives and a cut regeneration fit the exact slot and preserve the rest of the proposal', async () => {
  const plan = await runDirected(baseDirection);
  let alternatives = [];
  const next = await runDirected(baseDirection, { existing: plan, target: { kind: 'cut', start: 0 }, cutDescription: 'city',
    alternatives: (results) => { alternatives = results; } });
  assert.equal(next.cuts[0].frames, plan.cuts[0].frames);
  assert.notEqual(next.cuts[0].source, plan.cuts[0].source);
  assert.deepEqual(next.cuts.slice(1), plan.cuts.slice(1));
  assert.ok(alternatives.length > 1);
  const updated = editStudioPlan(plan, { kind: 'replace', start: 0, content: alternatives[1] }, catalog);
  assert.equal(updated.ok, true);
  assert.equal(updated.plan.cuts[0].source, alternatives[1].source);
  assert.ok(studioPlanIsContiguous(updated.plan));
});

test('exchanges validate both source windows and reject locked shots and overlong replacements', () => {
  const plan = { fps: 30, music: 'music.wav', frames: 90, reused: 0, cuts: [
    { source: 'a', sourceInUs: 4_000_000, startFrame: 0, frames: 30 },
    { source: 'b', sourceInUs: 0, startFrame: 30, frames: 60 },
  ] };
  const sources = ['a', 'b'].map((source) => ({ source, scenes: [{ start_us: 0, end_us: 5_000_000 }] }));
  assert.deepEqual(editStudioPlan(plan, { kind: 'swap', start: 0, other: 30 }, sources), { ok: false, reason: 'tooShort' });
  const fitting = { ...plan, cuts: [{ ...plan.cuts[0], sourceInUs: 3_000_000 }, plan.cuts[1]] };
  const swapped = editStudioPlan(fitting, { kind: 'swap', start: 0, other: 30 }, sources);
  assert.equal(swapped.ok, true);
  assert.deepEqual(swapped.plan.cuts.map(({ startFrame, frames, source }) => [startFrame, frames, source]), [[0, 30, 'b'], [30, 60, 'a']]);
  assert.deepEqual(editStudioPlan(fitting, { kind: 'replace', start: 30, content: { source: 'a', sourceInUs: 4_000_000 } }, sources),
    { ok: false, reason: 'tooShort' });
});

test('variants change the ordered shots while preserving total duration and boundaries on equal-fit sources', async () => {
  const neutral = { ...baseDirection, global: '' };
  const variants = await Promise.all([0, 1, 2, 3].map((variant) => runDirected(neutral, { variant })));
  assert.ok(new Set(variants.map(({ cuts }) => cuts.map(({ source }) => source).join(','))).size >= 3);
  for (const plan of variants) {
    assert.ok(studioPlanIsContiguous(plan));
    assert.equal(plan.frames, variants[0].frames);
    assert.ok(plan.cuts.every((cut) => cut.sourceInUs + projectFramesToSeconds(cut.frames, 30) * 1e6 <= 40_000_000));
  }
});

test('a targeted query ignores other passages and penalizes an excluded scene', async () => {
  const [first, second] = passages;
  const previous = await runDirected({ ...baseDirection, global: '' });
  const queried = [];
  const plan = await runDirected({ ...baseDirection, sections: {
    [first.id]: { mode: 'custom', description: 'unused' },
    [second.id]: { mode: 'custom', avoid: 'forest' },
  } }, { existing: previous, target: { kind: 'section', id: second.id }, matches: undefined, query: async (text) => {
    queried.push(text);
    return query('forest.mp4');
  } });
  assert.deepEqual(queried, ['forest']);
  assert.notEqual(plan.cuts.find(({ startFrame }) => startFrame === second.start).source, 'forest.mp4');
  assert.deepEqual(plan.cuts.filter(({ startFrame }) => startFrame < second.start), previous.cuts.filter(({ startFrame }) => startFrame < second.start));
});

test('a local visual intensity changes selection even with flat musical energy', async () => {
  const [first] = passages;
  const shots = catalog.slice(0, 2).map((shot, index) => ({
    ...shot, scenes: shot.scenes.map((scene) => ({ ...scene, visual_change: index ? 100 : 1 })),
  }));
  const localRhythm = { ...directedRhythm, intensity: directedRhythm.intensity.map((sample) => ({ ...sample, rms: 0.5 })) };
  const create = (intensity) => planAutomaticMontage(30, 'music.wav', localRhythm, shots, 50, new AbortController().signal, () => {}, [], {
    direction: { ...baseDirection, global: '', sections: { [first.id]: { mode: 'custom', intensity } } },
  });
  assert.equal((await create(0)).cuts[0].source, 'forest.mp4');
  assert.equal((await create(100)).cuts[0].source, 'city.mp4');
  const progression = (value) => planAutomaticMontage(30, 'music.wav', localRhythm, shots, 50, new AbortController().signal, () => {}, [], {
    direction: { ...baseDirection, global: '', sections: { [first.id]: { mode: 'custom', progression: value } } },
  });
  assert.equal((await progression('rise')).cuts[0].source, 'forest.mp4');
  assert.equal((await progression('fall')).cuts[0].source, 'city.mp4');
});

test('cached real SigLIP 2 scores favor a mountain or a city for the same passage on Sintel',
  { skip: !process.env.AMV_STUDIO_REAL_SCORES || !process.env.AMV_STUDIO_REAL_SCENES }, async () => {
    const raw = JSON.parse(readFileSync(process.env.AMV_STUDIO_REAL_SCORES, 'utf8'));
    const scenes = JSON.parse(readFileSync(process.env.AMV_STUDIO_REAL_SCENES, 'utf8'));
    const source = 'Sintel.mp4';
    const matches = new Map(Object.entries(raw).map(([text, scores]) => [text,
      scores.map(([start_us, score]) => ({ source, start_us, score }))]));
    const localRhythm = { ...rhythm, duration_seconds: 4, sections: [
      { start_seconds: 0, end_seconds: 2, kind: 'drop' }, { start_seconds: 2, end_seconds: 4, kind: 'drop' },
    ] };
    const [section] = studioSections(localRhythm, 30);
    const create = (description) => planAutomaticMontage(30, 'music.wav', localRhythm, [{ source, scenes }], 50,
      new AbortController().signal, () => {}, [], {
        direction: { ...baseDirection, global: '', sections: { [section.id]: { mode: 'custom', pace: 10, description } } }, matches,
      });
    const mountain = await create('a snowy mountain landscape');
    const city = await create('a city skyline in orange sunset light');
    assert.equal(mountain.cuts[0].sourceInUs, 0);
    assert.equal(city.cuts[0].sourceInUs, 23_791_667);
    assert.deepEqual(mountain.cuts.map(({ startFrame, frames }) => [startFrame, frames]),
      city.cuts.map(({ startFrame, frames }) => [startFrame, frames]));
  });

test('real SigLIP 2 cues steer the same half-second slot from a duel to a reaction on Sintel',
  { skip: !process.env.AMV_STUDIO_ART_DIRECTION_SCORES || !process.env.AMV_STUDIO_REAL_SCENES }, async () => {
    const raw = JSON.parse(readFileSync(process.env.AMV_STUDIO_ART_DIRECTION_SCORES, 'utf8'));
    const scenes = JSON.parse(readFileSync(process.env.AMV_STUDIO_REAL_SCENES, 'utf8'));
    const source = 'Sintel.mp4';
    const matches = new Map(Object.entries(raw).map(([text, scores]) => [text,
      scores.map(([start_us, score]) => ({ source, start_us, score }))]));
    const timing = { ...directedRhythm, duration_seconds: 4, sections: [
      { start_seconds: 0, end_seconds: 0.5, kind: 'intro' }, { start_seconds: 0.5, end_seconds: 4, kind: 'drop' },
    ] };
    const [section] = studioSections(timing, 30);
    const create = (prefer, action, mood) => {
      for (const text of [prefer, action, mood]) assert.ok(matches.has(text));
      return planAutomaticMontage(30, 'music.wav', timing, [{ source, scenes }], 50, new AbortController().signal, () => {}, [], {
        direction: { ...baseDirection, global: '', sections: { [section.id]: { mode: 'custom', prefer, action, mood } } }, matches,
      });
    };
    const duel = await create('a young woman dueling an armored attacker in a blizzard',
      'a thrust with a long spear straight at an attacker', 'tense frantic danger in a snowy fight');
    const reaction = await create('a frightened young woman with her eyes and mouth wide open',
      'a motionless young woman staring ahead in shock', 'sudden fear and shock, warm sunset light on a face');
    assert.equal(duel.cuts[0].sourceInUs, 16_500_000);
    assert.equal(reaction.cuts[0].sourceInUs, 27_416_667);
    assert.equal(reaction.cuts[0].frames, 15);
    assert.deepEqual(duel.cuts.map(({ startFrame, frames }) => [startFrame, frames]),
      reaction.cuts.map(({ startFrame, frames }) => [startFrame, frames]));
  });

test('cached episode indexes support a full draft and a bounded replacement without reindexing',
  { skip: !process.env.AMV_STUDIO_CACHED_EPISODES }, async (t) => {
    const files = JSON.parse(process.env.AMV_STUDIO_CACHED_EPISODES);
    assert.ok(Array.isArray(files) && files.length === 2);
    const indexed = files.map((file) => {
      const [header, ...lines] = readFileSync(file, 'utf8').trim().split(/\r?\n/);
      return {
        source: JSON.parse(header).source.split(/[\\/]/).at(-1),
        scenes: JSON.parse(lines.join('\n'))
          .filter(({ start_us }) => start_us >= 180_000_000 && start_us < 360_000_000).slice(0, 48),
      };
    });
    assert.ok(indexed.every(({ scenes }) => scenes.some(({ visual }) => visual)));
    const music = { ...rhythm, duration_seconds: 36, beats_seconds: Array.from({ length: 71 }, (_, i) => (i + 1) / 2),
      sections: [0, 8, 16, 28].map((start_seconds, index) => ({
        start_seconds, end_seconds: [8, 16, 28, 36][index], kind: ['intro', 'build', 'drop', 'outro'][index],
      })) };
    const direction = { ...baseDirection, story: { chronology: 'source' } };
    const signal = new AbortController().signal;
    const durations = [];
    let plan;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      plan = await planAutomaticMontage(30, 'music.wav', music, indexed, 70, signal, () => {}, [], { direction });
      durations.push(performance.now() - started);
    }
    assert.ok(studioPlanIsContiguous(plan));
    plan.cuts[0].locked = true;
    const position = Math.floor(plan.cuts.length / 2);
    const target = plan.cuts[position];
    const original = indexed.find(({ source }) => source === target.source).scenes.find(({ start_us, end_us }) =>
      start_us <= target.sourceInUs && target.sourceInUs < end_us);
    const reviewDirection = { ...direction, excluded: [{ source: target.source, start_us: original.start_us, end_us: original.end_us }] };
    const before = reviewStudioDraft(plan, reviewDirection, indexed, music);
    assert.ok(before.findings.some(({ frame, kind }) => frame === target.startFrame && kind === 'excluded'));
    const started = performance.now();
    const repaired = await planAutomaticMontage(30, 'music.wav', music, indexed, 70, signal, () => {}, [],
      { direction: reviewDirection, existing: plan, target: { kind: 'cut', start: target.startFrame } });
    const replacementMs = performance.now() - started;
    assert.ok(studioPlanIsContiguous(repaired));
    assert.equal(repaired.cuts[position].frames, target.frames);
    assert.deepEqual(repaired.cuts.filter((_, index) => index !== position), plan.cuts.filter((_, index) => index !== position));
    const after = reviewStudioDraft(repaired, reviewDirection, indexed, music);
    assert.ok(!after.findings.some(({ frame, kind }) => frame === target.startFrame && kind === 'excluded'));
    t.diagnostic(JSON.stringify({ cachedShots: indexed.reduce((sum, { scenes }) => sum + scenes.length, 0), cuts: plan.cuts.length,
      generationMs: durations.map(Math.round), replacementMs: Math.round(replacementMs),
      findingsBefore: before.findings.map(({ kind }) => kind), findingsAfter: after.findings.map(({ kind }) => kind) }));
  });
