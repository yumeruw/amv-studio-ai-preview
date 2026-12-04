import assert from 'node:assert/strict';
import test from 'node:test';
import { agentIntent, runLocalEditingAgent } from '../../node_modules/.cache/amv-agent-tests/localEditingAgent.js';
import { TimelineHistory } from '../../node_modules/.cache/amv-agent-tests/timelineHistory.js';
import { planAutomaticMontage, transferStudioMontage } from '../../node_modules/.cache/amv-agent-tests/automaticMontage.js';
import { frameTimeToSeconds, planTimelineClipSplit, splitTimelineClip } from '../../node_modules/.cache/amv-agent-tests/timelineOperations.js';
import { indexedAgentSources } from '../../node_modules/.cache/amv-agent-tests/studioSourceSelection.js';
import { describeAgentDraft } from '../../node_modules/.cache/amv-agent-tests/agentDraft.js';
import { reviewStudioDraft } from '../../node_modules/.cache/amv-agent-tests/studioDraftReview.js';
import { recordStudioHistory, stepStudioHistory } from '../../node_modules/.cache/amv-agent-tests/studioProjectState.js';

const time = (value) => ({ value, timebase_num: 1, timebase_den: 30 });
const media = ['A', 'B', 'C'].map((id) => ({
  id, name: id + '.mp4', path: id + '.mp4', media_type: 'video', missing: false, metadata: { duration_seconds: 30 },
}));
const clip = (id, index) => ({ id: 'clip-' + id, media_id: id, start: time(index * 30), source_in: time(0), duration: time(30) });
const project = { id: 'p', name: 'Test agent', resolution: '1080p', fps: 30, media, schema_version: 2,
  timeline: { tracks: [{ id: 'video', name: 'V1', kind: 'video', clips: [clip('A', 0), clip('B', 1)] }] } };
const sources = media.map(({ path }) => ({ source: path, scenes: [{ start_us: 0, end_us: 30_000_000 }], semantic_count: 1 }));
const direction = { music: 'track.wav', global: '', sections: {}, density: 50 };
const plan = { fps: 30, music: 'track.wav', frames: 60, reused: 0, cuts: [
  { startFrame: 0, frames: 30, source: 'A.mp4', sourceInUs: 0, locked: true },
  { startFrame: 30, frames: 30, source: 'B.mp4', sourceInUs: 0 },
] };
const call = (name, args = {}) => ({ tool_calls: [{ id: 'call-' + name, type: 'function',
  function: { name, arguments: JSON.stringify(args) } }] });
const answer = { content: 'Proposition vérifiée.' };
const observations = (count, kind = 'introduction', relation = 'compatible') => ({
  shots: Array.from({ length: count }, () => ({ visible: 'A traveler', action: 'Walks', emotion: 'Unclear',
    atmosphere: 'Quiet', evolution: 'Keeps walking', kind, sensitivity: 'none_observed', confidence: 'medium' })),
  transitions: Array.from({ length: count - 1 }, () => ({ relation, evidence: 'Same setting', confidence: 'medium' })),
});
const reply = (messages) => JSON.parse(messages.filter(({ role }) => role === 'tool').at(-1).content);
const analysis = { duration_seconds: 2, bpm: 120, beats_seconds: [0.5, 1, 1.5], downbeats_seconds: [0, 1],
  drops_seconds: [], sections: [{ start_seconds: 0, end_seconds: 1, kind: 'drop' }, { start_seconds: 1, end_seconds: 2, kind: 'drop' }],
  onsets: [], intensity: [] };
const sections = [{ id: '0:1000000', kind: 'drop', start: 0, end: 30 }, { id: '1000000:2000000', kind: 'drop', start: 30, end: 60 }];
const context = (steps, extra = {}) => {
  const events = [];
  let i = 0;
  return { surface: 'studio', sources, direction, project, plan, analysis, sections, allowApply: true,
    signal: new AbortController().signal,
    query: async () => sources.slice(2).map(({ source, scenes }) => ({ source, ...scenes[0], score: .88 })),
    inspect: async (_, times) => times.map(() => 'data:image/jpeg;base64,ZW1wdHk='),
    composeSequence: async (rows) => { assert.ok(rows.every((row) => row.length === 2)); return rows[0][0]; },
    complete: async (messages) => {
      const next = steps[i++];
      assert.ok(next, 'The agent should finish within the allotted steps');
      return typeof next === 'function' ? next(messages) : next;
    },
    rank: async (direction, existing, target) => planAutomaticMontage(30, 'track.wav', analysis, sources, 50,
      new AbortController().signal, () => {}, [], { direction, existing, target }),
    onEvent: (event) => events.push(event), events, ...extra };
};

test('a conversational question exposes read tools and rejects unsolicited timeline edits', async () => {
  let calls = 0;
  const ctx = context([], {
    complete: async (messages, tools) => {
      assert.ok(tools.every(({ function: tool }) => !['set_direction', 'regenerate', 'verify'].includes(tool.name)));
      if (calls++ === 0) return call('set_direction', { description: 'louder' });
      assert.equal(reply(messages).error, 'readOnlyRequest');
      return { content: 'Le deuxième plan est plus intense.' };
    },
    rank: async () => assert.fail('No regeneration was requested'),
  });
  const result = await runLocalEditingAgent('Pourquoi le deuxième plan paraît-il plus intense ?', ctx);
  assert.equal(result.message, 'Le deuxième plan est plus intense.');
  assert.equal(result.direction, undefined);
  assert.equal(result.apply, false);
});

test('a 128-shot Studio audit uses cached evidence and a natural follow-up stages only the three marked shots', async () => {
  const fps = 24000 / 1001;
  const slots = [24, 96, 144];
  const layer = { ...plan, fps, frames: 128 * 24, cuts: Array.from({ length: 128 }, (_, i) =>
    ({ startFrame: i * 24, frames: 24, source: 'B.mp4', sourceInUs: i * 2_000_000 })) };
  const revisions = [
    { source: 'B.mp4', scenes: layer.cuts.map(({ startFrame, sourceInUs }) => ({
      start_us: sourceInUs, end_us: sourceInUs + 1_200_000,
      visual: { activity: slots.includes(startFrame) ? .06 : .55, intensity: .4, brightness: .4 },
      content: { samples: 3, artifact: slots.includes(startFrame) ? 'text_card' : null,
        tags: [{ name: 'scenery', score: .9, category: 0, frames: 3 }] },
    })) },
    { source: 'C.mp4', scenes: slots.map((_, i) => ({
      start_us: 4_000_000 * i, end_us: 4_000_000 * i + 3_000_000, visual: { activity: .55 },
    })) },
    { source: 'A.mp4', scenes: [{ start_us: 0, end_us: 3_000_000, visual: { activity: .08 } }] },
  ];
  const data = [];
  let loads = 0;
  const soundtrack = { ...analysis, duration_seconds: 128.128, rhythm_engine: 'librosa',
    sections: [{ kind: 'drop', start_seconds: 0, end_seconds: 128.128 }],
    beats_seconds: layer.cuts.map((_, i) => i * 1.001), drops_seconds: [1.01],
    downbeats_seconds: [0, 4.004], onsets: [{ time_seconds: 1.005, strength: .8, accent: true }] };
  const base = { project: { ...project, fps }, plan: layer, analysis: soundtrack,
    sections: [{ id: 'drop-all', kind: 'drop', start: 0, end: layer.frames }],
    direction: { ...direction, global: 'Paysages avec un rythme rapide' },
    sources: data, visualAvailable: true, locale: 'fr', authorizedSources: ['B.mp4', 'C.mp4', 'A.mp4'],
    loadDraftSources: async () => { if (!loads++) data.push(...revisions); } };
  await runLocalEditingAgent('Quels repères musicaux y a-t-il après une seconde ?', context([
    call('music', { seconds: 1, end_seconds: 1.02 }),
    (messages) => {
      assert.deepEqual(reply(messages).markers.map(({ kind }) => kind), ['beat', 'accent', 'drop']);
      return answer;
    },
  ], base));
  let reviewCalls = 0;
  const consult = context([], { ...base, complete: async (messages, tools, schema) => {
    reviewCalls++;
    assert.deepEqual(tools, []);
    assert.match(messages[0].content, /"indexed":128,"tagged":128/);
    assert.match(messages[0].content, /Paysages avec un rythme rapide/);
    assert.ok(slots.every((slot) => schema.properties.shots.items.properties.shot.enum.includes('studio-' + slot)));
    return { content: JSON.stringify({ summary: '', shots: slots.map((slot) =>
      ({ shot: 'studio-' + slot, reason: 'Carton détecté', query: 'static' })) }) };
  } });
  const request = 'Analyse mon montage sans le modifier et identifie les trois passages les moins cohérents avec sa direction artistique. Explique pourquoi.';
  const report = await runLocalEditingAgent(request, consult);
  assert.equal(reviewCalls, 1);
  assert.equal(loads, 1);
  assert.deepEqual(report.findings.map(({ slot }) => slot), slots);
  assert.deepEqual([report.findings[0].start, report.findings[0].end], [1.001, 2.002]);
  assert.match(report.findings[0].reason, /mesure une activité faible/);
  assert.equal(report.plan, undefined);
  assert.equal(report.apply, false);
  await assert.rejects(runLocalEditingAgent(request, context([], { ...base, complete: async () => ({ content: JSON.stringify({
    summary: '', shots: [{ shot: 'studio-123456', reason: 'Unsupported', query: 'scenery' }],
  }) }) })), /invalidArguments/);

  const history = [{ request, status: 'readOnly', findings: report.findings, events: consult.events }];
  const searched = [];
  const evaluated = [];
  const retouch = context([], { ...base, history, query: async (query, scope) => {
    assert.equal(query, 'landscape with active movement');
    assert.deepEqual(scope, ['B.mp4', 'C.mp4', 'A.mp4']);
    const scene = revisions[1].scenes[searched.length];
    searched.push(scene.start_us);
    return [{ source: 'A.mp4', start_us: 0, end_us: 3_000_000, score: .98 },
      { ...scene, source: 'C.mp4', score: .9 }, { ...scene, source: 'private.mp4', score: 1 }];
  }, complete: async (messages, tools, schema) => {
    assert.deepEqual(tools, []);
    if (schema.properties.shots) return { content: JSON.stringify(observations(schema.properties.shots.minItems)) };
    const example = JSON.parse(messages.at(-1).content);
    assert.ok(example.observation.shots.length >= 2);
    assert.ok(example.observation.shots[example.candidatePosition]);
    evaluated.push(example.target);
    return { content: '{"supports_fit":true,"clear_conflict":false}' };
  } });
  const draft = await runLocalEditingAgent('Oui, change-moi ça.', retouch);
  assert.equal(draft.apply, false);
  assert.ok(draft.checkedContent);
  assert.deepEqual(searched, [0, 4_000_000, 8_000_000]);
  assert.deepEqual(evaluated, slots);
  assert.deepEqual(draft.remainingFindings, []);
  assert.equal(retouch.events.at(-1).tool, 'verify');
  const changed = draft.plan.cuts.filter(({ source }) => source === 'C.mp4');
  assert.deepEqual(changed.map(({ startFrame }) => startFrame), slots);
  assert.ok(changed.every(({ sourceInUs }, index) => sourceInUs >= searched[index] + 990_000
    && sourceInUs <= searched[index] + 1_010_000));
  assert.equal(layer.cuts.every(({ source }) => source === 'B.mp4'), true);

  const stale = await runLocalEditingAgent('Oui, change-moi ça.', context([], { ...base, history: [{ ...history[0], findings: [] }] }));
  assert.equal(stale.issue, 'findingTargetMissing');
  assert.equal(stale.plan, undefined);
});

test('scene inspection becomes available once the agent has an indexed candidate', async () => {
  let step = 0;
  const result = await runLocalEditingAgent('Quel plan correspond à une montagne enneigée ?', context([], {
    complete: async (messages, tools) => {
      const offered = tools.some(({ function: tool }) => tool.name === 'inspect_scene');
      if (step++ === 0) {
        assert.equal(offered, false);
        return call('search_scenes', { query: 'snowy mountain' });
      }
      assert.equal(offered, true);
      if (step === 2) return call('inspect_scene', { candidate: reply(messages).alternatives[0].id });
      assert.equal(reply(messages).timestamps_us.length, 3);
      return { content: 'Le plan C correspond à la description.' };
    },
  }));
  assert.equal(result.message, 'Le plan C correspond à la description.');
  assert.equal(result.plan, undefined);
});

test('a read-only request to find indexed shots gets a search if the model only reads the source list', async () => {
  let step = 0;
  const result = await runLocalEditingAgent('Quels plans à fond bleu trouves-tu dans les sources sélectionnées ?', context([], {
    authorizedSources: sources.map(({ source }) => source),
    complete: async (messages, tools) => {
      switch (step++) {
        case 0: return call('sources');
        case 1: return { content: 'Je ne peux pas rechercher dans les sources.' };
        case 2:
          assert.match(messages.at(-1).content, /call search_scenes/);
          assert.deepEqual(tools.map(({ function: tool }) => tool.name), ['search_scenes']);
          return call('search_scenes', { query: 'blue background' });
        default:
          assert.equal(reply(messages).alternatives[0].source, 'C.mp4');
          return { content: 'C.mp4 contient un plan pertinent.' };
      }
    },
  }));
  assert.equal(result.message, 'C.mp4 contient un plan pertinent.');
  assert.equal(result.apply, false);
});

test('a visual comparison cannot end a requested replacement with a false draft claim', async () => {
  let step = 0;
  let replacement;
  const result = await runLocalEditingAgent('Remplace le plan à 1,5 seconde par une montagne enneigée, sans appliquer la retouche.', context([], {
    surface: 'montage', plan: undefined, visualAvailable: true, allowApply: false,
    complete: async (messages, _tools, schema) => {
      if (schema) return { content: JSON.stringify(observations(schema.properties.shots.minItems)) };
      switch (step++) {
        case 0: return call('search_scenes', { query: 'snowy mountain' });
        case 1:
          replacement = reply(messages).alternatives[0].replacement;
          return call('replace_clip', replacement);
        case 2:
          assert.equal(reply(messages).error, 'compareCandidateFirst');
          return call('review_sequence', replacement);
        case 3:
          assert.equal(reply(messages).staged, false);
          assert.deepEqual(reply(messages).next, { tool: 'replace_clip', ...replacement });
          assert.ok(reply(messages).cuts.some(({ preview_candidate }) => preview_candidate === true));
          return { content: 'La retouche est déjà préparée.' };
        case 4:
          assert.match(messages.at(-1).content, /A comparison does not stage an edit/);
          assert.ok(messages.at(-1).content.includes(JSON.stringify(replacement)));
          return call('replace_clip', replacement);
        default:
          assert.equal(reply(messages).staged, true);
          return call('verify', { apply: true });
      }
    },
  }));
  assert.equal(result.apply, false);
  assert.equal(result.message, '');
  assert.equal(result.project.timeline.tracks[0].clips[1].media_id, 'C');
});

test('conversation, consultation, delegated creation and a targeted retouch use different paths', () => {
  assert.equal(agentIntent('Bonjour !', 'studio'), 'conversation');
  assert.equal(agentIntent('Bonsoir !', 'montage'), 'conversation');
  assert.equal(agentIntent('Peux-tu me dire combien de plans il y a ?', 'studio'), 'consultation');
  assert.equal(agentIntent('Crée un AMV, tu as carte blanche.', 'studio'), 'creation');
  assert.equal(agentIntent('Could you replace the shot at 12 seconds?', 'studio'), 'retouch');
  assert.equal(agentIntent('Génère un nouveau plan pour le drop existant.', 'studio'), 'retouch');
});

test('a context overflow retries once with compact history and keeps the original brief', async () => {
  let requests = 0;
  const prompt = 'Quels plans contient le brouillon ?';
  const result = await runLocalEditingAgent(prompt, context([], {
    history: Array.from({ length: 5 }, (_, i) => ({ request: 'unused history ' + i, status: 'readOnly', events: [] })),
    complete: async (messages) => {
      assert.equal(messages.some((item) => item.content === prompt), true);
      if (++requests === 1) {
        assert.ok(messages.length > 2);
        throw new Error('llama.cpp HTTP 400 (context: 11452/8192 tokens)');
      }
      assert.equal(messages.length, 2);
      return answer;
    },
  }));
  assert.equal(requests, 2);
  assert.equal(result.pause, undefined);
  assert.equal(result.message, answer.content);
});

test('proactive compaction keeps the current brief and complete tool call pairs', async () => {
  let requests = 0;
  let compacted = 0;
  const prompt = 'Quelles sources sont disponibles pour ce brouillon ?';
  const result = await runLocalEditingAgent(prompt, context([], {
    history: Array.from({ length: 10 }, (_, index) => ({ request: `Garder le motif ${index}`, status: 'readOnly', events: [] })),
    contextBudget: () => ({ limit: 8192, used: requests === 0 ? 900 : 6700, compactAt: 75 }),
    onCompact: () => { compacted++; },
    complete: async (messages) => {
      if (++requests === 1) return call('sources');
      assert.equal(messages.filter(({ role }) => role === 'assistant').length, 1);
      assert.equal(messages.find(({ role }) => role === 'tool').tool_call_id, 'call-sources');
      assert.ok(messages.some(({ content }) => content === prompt));
      assert.match(messages[0].content, /Garder le motif 9/);
      return answer;
    },
  }));
  assert.equal(compacted, 1);
  assert.equal(result.message, answer.content);
});

test('artist notes are read on demand from a prior project and changes remain in the draft', async () => {
  const story = { lead: 'The navigator', arc: 'Confident to hesitant',
    chronology: 'free', events: [{ description: 'A final glance', section: sections[1].id }] };
  const result = await runLocalEditingAgent('Mémorise cette direction artistique sans l’appliquer directement.', context([
    call('artistic_memory', { section: sections[1].id }),
    (messages) => {
      assert.equal(reply(messages).story.lead, story.lead);
      assert.deepEqual(reply(messages).events, story.events);
      return call('set_artistic_memory', { supporting: 'A companion', decisions: 'End with a long hold' });
    },
    call('verify', { apply: false }), answer,
  ], { direction: { ...direction, story }, allowApply: false }));
  assert.deepEqual(result.direction.story, { ...story, supporting: 'A companion', decisions: 'End with a long hold' });
  assert.equal(result.plan, undefined);
  assert.equal(result.apply, false);
});

test('a replacement can accelerate within its project limits and keep the original duration', async () => {
  const result = await runLocalEditingAgent('Peux-tu remplacer le deuxième plan à une vitesse de 105 % ?', context([
    call('clip_alternatives', { clip: 'clip-B' }),
    (messages) => {
      const { alternatives } = reply(messages);
      assert.equal(alternatives[0].playbackRate, 1.05);
      return call('replace_clip', alternatives[0].replacement);
    },
    call('verify', { apply: false }), answer,
  ], { surface: 'montage', authorizedSources: ['C.mp4'], direction: { ...direction, replacementRates: { min: .95, max: 1.05 } } }));
  const edited = result.project.timeline.tracks[0].clips[1];
  assert.equal(edited.playback_rate, 1.05);
  assert.deepEqual(edited.duration, clip('B', 1).duration);
});

test('draft review uses continuity evidence across a change of characters and flags actual reuse', () => {
  const scene = (start_us, name) => ({ start_us, end_us: start_us + 1_000_000, previous_similarity: .68,
    content: { samples: 3, artifact: null, tags: [{ name, category: 4, frames: 3, score: .99 }] } });
  const proposed = { ...plan, frames: 90, cuts: [0, 1_000_000, 0].map((sourceInUs, index) =>
    ({ source: 'A.mp4', sourceInUs, startFrame: index * 30, frames: 30, locked: index === 2 })) };
  const result = reviewStudioDraft(proposed, { ...direction, story: { chronology: 'source' } }, [
    { source: 'A.mp4', scenes: [scene(0, 'First actor'), scene(1_000_000, 'Second actor')] },
  ]);
  assert.equal(result.indexed, 3);
  assert.equal(result.findings.some(({ frame, kind }) => frame === 30 && kind === 'subjectChange'), false);
  assert.ok(result.findings.some(({ frame, kind }) => frame === 60 && kind === 'repetition'));
  assert.ok(result.findings.some(({ frame, kind }) => frame === 60 && kind === 'chronology'));
  assert.equal(proposed.cuts[2].locked, true);
});

test('delegated creation fills every musical passage, generates and checks a contiguous draft', async () => {
  const kinds = ['intro', 'verse', 'build', 'drop', 'bridge', 'chorus'];
  const music = { ...analysis, duration_seconds: 6, beats_seconds: Array.from({ length: 12 }, (_, i) => i * 0.5),
    sections: kinds.map((kind, i) => ({ kind, start_seconds: i, end_seconds: i + 1 })) };
  const passages = kinds.map((kind, i) => ({ kind, id: `${i * 1e6}:${(i + 1) * 1e6}`, start: i * 30, end: (i + 1) * 30 }));
  const result = await runLocalEditingAgent('Crée un AMV, tu as carte blanche. Prépare un brouillon.', context([
    call('music'), call('sources'), call('set_directions', { global: 'Travel from stillness to resolve',
      passages: [{ section: passages[3].id, description: 'A rapid pursuit' }] }),
    call('regenerate'), call('review_sequence', { section: passages[3].id, images: false }),
    call('verify', { apply: false }), answer,
  ], {
    analysis: music, sections: passages, plan: undefined,
    rank: (direction, existing, target) => planAutomaticMontage(30, 'track.wav', music, sources, direction.density,
      new AbortController().signal, () => {}, [], { direction, existing, target }),
  }));
  assert.equal(result.apply, false);
  assert.equal(result.pause, undefined);
  assert.equal(result.direction.global, 'Travel from stillness to resolve');
  assert.equal(result.direction.sections[passages[3].id].description, 'A rapid pursuit');
  for (const { id } of passages) {
    const intent = result.direction.sections[id];
    assert.ok(intent.description && typeof intent.pace === 'number' && intent.mode === 'custom');
  }
  assert.equal(result.direction.sections[passages[2].id].progression, 'rise');
  assert.equal(result.plan.cuts.reduce((frame, cut) => {
    assert.equal(cut.startFrame, frame);
    return frame + cut.frames;
  }, 0), 180);
});

test('excluding a scene can replace it with a slightly shorter indexed shot and keep the transferred slot', async () => {
  const short = { source: 'C.mp4', scenes: [{ start_us: 0, end_us: 940_000 }], semantic_count: 0 };
  const result = await runLocalEditingAgent('Exclus la scène du deuxième plan et remplace-la.', context([
    call('exclude_plan', { frame: 30 }),
    call('alternatives', { frame: 30 }),
    (messages) => call('replace_plan', reply(messages).alternatives[0].replacement),
    call('verify', { apply: true }),
  ], { sources: [...sources.slice(0, 2), short], authorizedSources: media.map(({ path }) => path) }));
  assert.equal(result.direction.excluded[0].source, 'B.mp4');
  assert.deepEqual(result.plan.cuts[0], plan.cuts[0]);
  assert.deepEqual(result.plan.cuts[1], { ...plan.cuts[1], source: 'C.mp4', playbackRate: 0.94 });
  const track = { id: 'music', name: 'Track', media_type: 'audio', path: 'track.wav', metadata: { duration_seconds: 2 } };
  const applied = transferStudioMontage({ ...project, timeline: { tracks: [] } }, result.plan, [track]);
  assert.equal(applied.timeline.tracks.find(({ kind }) => kind === 'video').clips[1].playback_rate, 0.94);
  assert.equal(frameTimeToSeconds(applied.timeline.tracks.find(({ kind }) => kind === 'audio').clips[0].duration), 2);
});

test('a creation that reaches the visual limit still presents the verified draft and its observations', async () => {
  const steps = [call('regenerate'),
    call('review_sequence', { offset: 0, images: true }), call('review_sequence', { offset: 1, images: true }),
    call('review_sequence', { frame: 30, images: true })];
  const events = [];
  const result = await runLocalEditingAgent('Create an AMV. The creative choices are yours.', context([], {
    plan: undefined, visualAvailable: true, rank: async () => plan,
    complete: async (_messages, _tools, schema) => schema
      ? { content: JSON.stringify(observations(schema.properties.shots.minItems)) } : steps.shift(),
    onEvent: (event) => events.push(event),
  }));
  assert.equal(result.plan, plan);
  assert.equal(result.apply, false);
  assert.equal(result.pause, undefined);
  assert.equal(result.reviews.length, 3);
  assert.ok(events.some(({ reason }) => reason === 'visionBudget'));
  assert.deepEqual(events[events.length - 1], { tool: 'verify', ok: true });
});

test('search reports the actual rejection and reuses a normalized query instead of ranking again', async () => {
  let queries = 0;
  const ctx = context([
    call('search_scenes', { query: 'Quiet scene', frame: 30, offset: null }),
    (messages) => {
      assert.deepEqual(reply(messages), { alternatives: [], reason: 'scenesTooShort', rejected: { scenesTooShort: 1 } });
      return call('search_scenes', { query: 'quiet scene!', frame: 30 });
    },
    (messages) => {
      assert.equal(reply(messages).reason, 'scenesTooShort');
      return { content: 'Les plans retrouvés sont trop courts.' };
    },
  ], {
    query: async () => { queries++; return [{ source: 'C.mp4', start_us: 0, end_us: 500_000, score: 0.88 }]; },
  });
  const result = await runLocalEditingAgent('Remplace le deuxième plan par une scène calme.', ctx);
  assert.equal(result.issue, 'scenesTooShort');
  assert.equal(queries, 1);
});

test('a duration limit proven for the indexed scope stops rephrased searches', async () => {
  let queries = 0;
  const ctx = context([
    call('search_scenes', { query: 'Quiet scene', frame: 30 }),
    call('search_scenes', { query: 'Gentle scene', frame: 30 }),
    call('search_scenes', { query: 'Peaceful scene', frame: 30 }),
  ], {
    query: async (_query, _sources, seconds) => {
      queries++;
      assert.equal(seconds, 0.9);
      throw new Error('scenesTooShort');
    },
  });
  const result = await runLocalEditingAgent('Remplace le deuxième plan par une scène calme.', ctx);
  assert.equal(result.issue, 'scenesTooShort');
  assert.equal(queries, 1);
});

test('a generated 4:10 Studio edit transfers to Montage, supports a timed draft after manual editing, and undoes cleanly', async () => {
  const [original, alternate] = media.map((entry) => ({ ...entry, metadata: { duration_seconds: 300 } }));
  const soundtrack = { id: 'song', name: 'track.wav', path: 'track.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 250 } };
  const empty = { ...project, media: [alternate], timeline: { tracks: [] } };
  const source = { source: original.path, scenes: Array.from({ length: 60 }, (_, i) => ({ start_us: i * 5_000_000, end_us: (i + 1) * 5_000_000 })), semantic_count: 0 };
  const music = { ...analysis, duration_seconds: 250, sections: [], downbeats_seconds: [],
    beats_seconds: Array.from({ length: 499 }, (_, i) => (i + 1) / 2) };
  const studioPlan = await planAutomaticMontage(30, soundtrack.path, music, [source], 50, new AbortController().signal, () => {}, []);
  const transferred = transferStudioMontage(empty, studioPlan, [original, soundtrack]);
  assert.ok(transferred && studioPlan.cuts.length > 18);
  const history = new TimelineHistory(empty);
  history.record(empty, transferred);
  const video = transferred.timeline.tracks.find(({ kind }) => kind === 'video');
  const first = video.clips[0];
  const manuallyEdited = splitTimelineClip(transferred, planTimelineClipSplit(transferred, first.id, frameTimeToSeconds(first.duration) / 2), 'manual-split');
  history.record(transferred, manuallyEdited);
  let alternativesLoaded = 0;
  const ctx = context([], { surface: 'montage', project: manuallyEdited, plan: studioPlan, sources: [], allowApply: false,
    loadSources: async () => {
      alternativesLoaded++;
      ctx.sources.push({ source: alternate.path, scenes: [{ start_us: 0, end_us: 9_000_000 }], semantic_count: 0 });
      return { sources: ctx.sources };
    }, inspect: async () => assert.fail('Timeline lookup and a plain replacement do not require visual inference') });
  const read = await runLocalEditingAgent('Consulte la timeline', ctx);
  assert.equal(read.timelineSummary.duration, 250);
  assert.equal(read.timelineSummary.clips, studioPlan.cuts.length + 2);
  assert.equal(alternativesLoaded, 0);
  const draft = await runLocalEditingAgent('Remplace la scène entre 43 et 45 secondes', ctx);
  assert.equal(alternativesLoaded, 1);
  assert.equal(draft.apply, false);
  const before = manuallyEdited.timeline.tracks.find(({ kind }) => kind === 'video').clips;
  const after = draft.project.timeline.tracks.find(({ kind }) => kind === 'video').clips;
  const differences = after.flatMap((clip, index) => clip === before[index] ? [] : [index]);
  assert.equal(differences.length, 1);
  const i = differences[0];
  assert.ok(frameTimeToSeconds(before[i].start) <= 44 && frameTimeToSeconds(before[i].start) + frameTimeToSeconds(before[i].duration) > 44);
  assert.deepEqual(after[i], { ...before[i], media_id: alternate.id, source_in: { value: 0, timebase_num: 1, timebase_den: 1_000_000 } });
  assert.deepEqual(draft.project.timeline.tracks.find(({ kind }) => kind === 'audio'), manuallyEdited.timeline.tracks.find(({ kind }) => kind === 'audio'));
  const confirmed = await runLocalEditingAgent('Oui', { ...ctx, pending: draft,
    history: [{ request: 'Remplace la scène entre 43 et 45 secondes', events: [], status: 'draft' }] });
  assert.equal(confirmed.apply, true);
  history.record(manuallyEdited, confirmed.project);
  assert.deepEqual(history.undo(confirmed.project), manuallyEdited);
});

test('a timed request with two overlapping video clips stops without starting inference or choosing a track', async () => {
  const secondTrack = { ...project.timeline.tracks[0], id: 'overlay', clips: [clip('C', 0)] };
  const ctx = context([], { surface: 'montage', project: { ...project, timeline: { tracks: [...project.timeline.tracks, secondTrack] } } });
  const result = await runLocalEditingAgent('Remplace le plan entre 0,2 et 0,8 secondes', ctx);
  assert.equal(result.issue, 'ambiguousTimelineTarget');
  assert.equal(result.project, undefined);
  assert.equal(result.pause, undefined);
});

test('Montage resumes a compared candidate from the last page of a saved folder, previews it, and imports it in the undoable transaction', async () => {
  const [before, unwanted, after] = media.map((item) => ({ ...item, path: `/index/Arc3/${item.path}`, metadata: { duration_seconds: 300 } }));
  const soundtrack = { id: 'song', name: 'track.wav', path: '/index/track.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 250 } };
  const selection = [before.path, unwanted.path, after.path, ...Array.from({ length: 663 }, (_, index) => `/index/Arc3/shot-${index}.mp4`)];
  const replacement = selection.at(-1);
  const foreign = '/index/Other/scene.mp4';
  const outside = '/index/NotSelected/scene.mp4';
  const savedSelection = [...selection, foreign];
  const studioPlan = { ...plan, music: soundtrack.path, frames: 7500, cuts: [
    { source: before.path, sourceInUs: 0, startFrame: 0, frames: 1292, locked: true },
    { source: unwanted.path, sourceInUs: 0, startFrame: 1292, frames: 62 },
    { source: after.path, sourceInUs: 0, startFrame: 1354, frames: 6146 },
  ] };
  const reopened = JSON.parse(JSON.stringify(transferStudioMontage({ ...project, media: [], timeline: { tracks: [] } },
    studioPlan, [before, unwanted, after, soundtrack], savedSelection)));
  const indexed = (source, scenes) => ({ source, scenes, semantic_count: 1 });
  const rows = new Map([...savedSelection, outside].map((source) => [source, indexed(source, [{ start_us: 0,
    end_us: source === replacement ? 5_000_000 : 1_000_000 }])]));
  rows.get(before.path).scenes.push(...Array.from({ length: 108 }, (_, n) => ({ start_us: (n + 1) * 1_000_000, end_us: (n + 2) * 1_000_000 })));
  rows.set(unwanted.path, indexed(unwanted.path, [{ start_us: 0, end_us: 10_000_000 }]));
  const library = indexedAgentSources(reopened.studio_sources, reopened.media,
    [...rows.keys()].map((source) => ({ source, status: 'ready' })), 'montage');
  assert.equal(library.length, 667);
  assert.equal(selection.reduce((count, source) => count + rows.get(source).scenes.length, 0), 774);
  assert.ok(!library.some(({ source }) => source === outside));
  const video = reopened.timeline.tracks.find(({ kind }) => kind === 'video');
  const target = video.clips[1];
  const imports = [];
  const inspected = [];
  const indexedPaths = [];
  const batchSize = 12;
  let replacementArgs;
  const createContext = (complete) => {
    const sources = [];
    const loadSource = async (source) => {
      assert.ok(library.some((entry) => entry.source === source));
      if (!sources.some((entry) => entry.source === source)) sources.push(rows.get(source));
    };
    return context([], { surface: 'montage', project: reopened, plan: undefined, allowApply: false, visualAvailable: true,
      authorizedSources: library.map(({ source }) => source), sources, loadSource,
      loadSources: async (offset, searchPaths) => {
        assert.equal(searchPaths.length, 666);
        assert.ok(!searchPaths.includes(foreign));
        const batch = searchPaths.slice(offset, offset + batchSize);
        for (const source of batch) await loadSource(source);
        indexedPaths.push(...batch);
        return { sources: batch.map((source) => rows.get(source)), nextOffset: offset + batchSize < searchPaths.length ? offset + batchSize : undefined };
      },
      inspect: async (source, moments) => { inspected.push(source); return moments.map(() => 'data:image/jpeg;base64,ZW1wdHk='); },
      referenceMedia: async (source) => {
        imports.push(source);
        assert.equal(source, replacement);
        return { id: 'new-reference', name: 'replacement.mp4', media_type: 'video', path: source, missing: false, metadata: { duration_seconds: 5 } };
      }, complete,
    });
  };
  let step = 0;
  const brief = 'Remplace la scène entre 43,07 et 45,14 secondes par une scène calme. Ne mélange pas les dossiers.';
  const paused = await runLocalEditingAgent(brief, createContext(async (messages, _tools, schema) => {
    if (schema) return { content: JSON.stringify(observations(schema.properties.shots.minItems)) };
    if (step++ === 0) return call('timeline');
    if (step === 2) {
      assert.equal(reply(messages).clips[0].id, target.id);
      return call('clip_alternatives');
    }
    if (step === 3) {
      const { alternatives } = reply(messages);
      assert.equal(alternatives.length, 1);
      replacementArgs = alternatives[0].replacement;
      return call('review_sequence', replacementArgs);
    }
    if (step === 4) {
      assert.deepEqual(reply(messages).cuts.map(({ slot }) => slot), video.clips.map(({ id }) => id));
      return call('verify', { apply: true });
    }
    assert.deepEqual(reply(messages).next, { tool: 'replace_clip', ...replacementArgs });
    throw new Error('llama.cpp HTTP 500');
  }));
  assert.equal(indexedPaths.length, 666);
  assert.deepEqual(inspected, [before.path, replacement, after.path]);
  assert.equal(paused.pause.reason, 'inferenceInterrupted');
  assert.equal(paused.pause.checkpoint.incompleteEdit, true);
  assert.equal(paused.project, undefined);
  assert.deepEqual(imports, []);
  let resumedStep = 0;
  const resumedContext = createContext(async (messages) => {
    if (resumedStep++ === 0) return call('replace_clip', { candidate: replacementArgs.candidate });
    assert.deepEqual(reply(messages).replacement, replacementArgs);
    return call('verify', { apply: true });
  });
  const draft = await runLocalEditingAgent(brief, { ...resumedContext, resume: paused.pause.checkpoint });
  assert.equal(draft.apply, false);
  assert.deepEqual(imports, [replacement]);
  assert.ok(!reopened.media.some(({ path }) => path === replacement));
  const [change] = describeAgentDraft({ project: reopened }, draft);
  assert.equal(change.kind, 'shotReplaced');
  assert.equal(change.before.excerpt.source, unwanted.path);
  assert.equal(change.after.excerpt.source, replacement);
  assert.equal(change.before.duration, change.after.duration);
  const confirmed = await runLocalEditingAgent('Oui', { ...resumedContext, pending: draft,
    history: [{ request: brief, status: 'draft', events: [] }] });
  assert.equal(confirmed.apply, true);
  const newVideo = confirmed.project.timeline.tracks.find(({ kind }) => kind === 'video');
  assert.deepEqual(newVideo.clips, [video.clips[0], { ...target, media_id: 'new-reference' }, video.clips[2]]);
  assert.deepEqual(confirmed.project.timeline.tracks.find(({ kind }) => kind === 'audio'), reopened.timeline.tracks.find(({ kind }) => kind === 'audio'));
  assert.deepEqual(confirmed.project.studio_sources, savedSelection);
  const history = new TimelineHistory(reopened);
  history.record(reopened, confirmed.project);
  assert.deepEqual(history.undo(confirmed.project), reopened);
});

for (const surface of ['montage', 'studio']) test(`${surface} searches another authorized indexed folder for a targeted edit`, async () => {
  const [before, current, alternate] = media.map((item, index) => ({ ...item, path: `/index/${index === 2 ? 'Mountain' : 'City'}/${item.path}` }));
  const privateSource = '/index/Private/off-limits.mp4';
  const inputProject = { ...project, media: [before, current], studio_sources: [before.path, current.path, alternate.path] };
  const inputPlan = { ...plan, cuts: [{ ...plan.cuts[0], source: before.path }, { ...plan.cuts[1], source: current.path }] };
  const scene = { start_us: 0, end_us: 6_000_000 };
  const rows = [before, current, alternate].map(({ path }) => ({ source: path, scenes: [scene], semantic_count: 1 }));
  let bound;
  const result = await runLocalEditingAgent('Remplace le plan à 1,5 seconde par une montagne enneigée.', context([
    call('search_scenes', { query: 'snowy mountain' }),
    (messages) => {
      assert.deepEqual(reply(messages).alternatives.map(({ source }) => source), [alternate.name]);
      bound = reply(messages).alternatives[0].replacement;
      return call(surface === 'montage' ? 'replace_clip' : 'replace_plan', bound);
    },
    (messages) => { assert.equal(reply(messages).staged, true); return call('verify', { apply: true }); },
  ], {
    surface, project: inputProject, plan: surface === 'studio' ? inputPlan : undefined,
    sources: rows, authorizedSources: inputProject.studio_sources, allowApply: false,
    query: async (_, scoped) => {
      assert.deepEqual(scoped, inputProject.studio_sources);
      return [{ source: privateSource, ...scene, score: 0.99 }, { source: alternate.path, ...scene, score: 0.91 }];
    },
    referenceMedia: async (source) => { assert.equal(source, alternate.path); return alternate; },
  }));
  assert.equal(result.pause, undefined);
  assert.equal(result.apply, false);
  if (surface === 'montage') {
    const [unchanged, replaced] = result.project.timeline.tracks[0].clips;
    assert.deepEqual(unchanged, clip('A', 0));
    assert.equal(replaced.media_id, alternate.id);
    assert.deepEqual(replaced.start, clip('B', 1).start);
    assert.deepEqual(replaced.duration, clip('B', 1).duration);
    assert.deepEqual(result.project.media, [...inputProject.media, alternate]);
  } else {
    assert.deepEqual(result.plan.cuts[0], inputPlan.cuts[0]);
    assert.equal(result.plan.cuts[1].source, alternate.path);
  }
});

test('Studio looks up a slot in seconds and uses a scoped semantic result for a staged preview, application, undo and transfer', async () => {
  const [one, two, newMedia] = media.map((item) => ({ ...item, path: `/index/Arc3/${item.path}` }));
  const other = '/index/Other/rejected.mp4';
  const importedSong = { id: 'song', name: 'track.wav', path: 'track.wav', media_type: 'audio', missing: false, metadata: { duration_seconds: 2 } };
  const inputProject = { ...project, media: [one, two], studio_sources: [one.path, two.path, newMedia.path, other] };
  const originalPlan = { ...plan, cuts: [{ ...plan.cuts[0], source: one.path }, { ...plan.cuts[1], source: two.path }] };
  const unlocked = originalPlan.cuts[1];
  const details = [{ source: newMedia.path, start_us: 2_000_000, end_us: 6_000_000, score: .88 },
    { source: two.path, start_us: 0, end_us: 5_000_000, score: .93 },
    { source: other, start_us: 0, end_us: 5_000_000, score: .99 }];
  let step = 0;
  let args;
  const ctx = context([], { plan: originalPlan, project: inputProject, sources: [...inputProject.media, newMedia].map(({ path }) =>
    ({ source: path, scenes: [{ start_us: 0, end_us: 10_000_000 }], semantic_count: 1 })), authorizedSources: inputProject.studio_sources,
  visualAvailable: true, allowApply: false, query: async (_, scoped) => {
    assert.deepEqual(scoped, inputProject.studio_sources.slice(0, -1));
    return details;
  }, complete: async (messages, _tools, schema) => {
    if (schema) return { content: JSON.stringify(observations(schema.properties.shots.minItems)) };
    if (step++ === 0) return call('proposal', { seconds: 1.5 });
    if (step === 2) return call('search_scenes', { query: 'un plan calme', frame: reply(messages).cuts[0].startFrame });
    if (step === 3) {
      const { alternatives: match } = reply(messages);
      assert.equal(match.length, 1);
      args = match[0].replacement;
      return call('review_sequence', args);
    }
    if (step === 4) return call('replace_plan', { frame: 0, candidate: args.candidate });
    if (step === 5) { assert.equal(reply(messages).error, 'lockedCut'); return call('replace_plan', args); }
    return call('verify', { apply: true });
  } });
  const brief = 'Remplace le deuxième plan par une scène calme. Ne mélange pas les dossiers.';
  const draft = await runLocalEditingAgent(brief, ctx);
  assert.equal(draft.apply, false);
  assert.deepEqual(draft.plan.cuts, [originalPlan.cuts[0], { ...unlocked, source: newMedia.path, sourceInUs: 2_000_000 }]);
  assert.equal(draft.plan.music, originalPlan.music);
  assert.equal(draft.plan.frames, originalPlan.frames);
  assert.ok(!inputProject.media.some(({ path }) => path === newMedia.path));
  const [change] = describeAgentDraft({ project: inputProject, plan: originalPlan }, draft);
  assert.equal(change.before.excerpt.source, two.path);
  assert.deepEqual(change.after, { start: 1, duration: 1, excerpt: { source: newMedia.path, sourceIn: 2, duration: 1 }, media: newMedia.path });
  const accepted = await runLocalEditingAgent('Oui', { ...ctx, pending: draft, history: [{ request: brief, status: 'draft', events: [] }] });
  assert.ok(accepted.apply);
  const history = recordStudioHistory({ undo: [], redo: [] }, { plan: originalPlan });
  assert.equal(stepStudioHistory(history, 'undo', { plan: accepted.plan }).snapshot.plan, originalPlan);
  const transferred = transferStudioMontage(inputProject, accepted.plan, [newMedia, importedSong], inputProject.studio_sources);
  assert.ok(transferred.media.some(({ path }) => path === newMedia.path));
  assert.equal(transferred.timeline.tracks.find(({ kind, id }) => kind === 'video' && id !== 'video').clips[0].locked_for_agent, true);
});

test('a visual exclusion rejects the matching candidate and permits the next inspected shot', async () => {
  const [original, neighbor, calm] = media;
  const flagged = { ...calm, id: 'violent', path: 'violent.mp4' };
  const scopedProject = { ...project, media: [original, neighbor, calm, flagged] };
  const observationsFor = (count, violent = false) => {
    const result = observations(count);
    if (violent) result.shots[0].sensitivity = 'violence';
    return { content: JSON.stringify(result) };
  };
  let step = 0;
  let lastImageSource;
  let replacement;
  const ctx = context([], { project: scopedProject, surface: 'montage', visualAvailable: true, allowApply: false,
    sources: [...sources, { source: flagged.path, scenes: [{ start_us: 0, end_us: 5_000_000 }], semantic_count: 1 }],
    query: async () => [flagged, calm].map(({ path }) => ({ source: path, start_us: 0, end_us: 5_000_000, score: .9 })),
    inspect: async (source, times) => { lastImageSource = source; return times.map(() => 'data:image/jpeg;base64,ZW1wdHk='); },
    complete: async (messages, _tools, schema) => {
      if (schema) return observationsFor(schema.properties.shots.minItems, lastImageSource === flagged.path);
      if (step++ === 0) return call('search_scenes', { query: 'calme', clip: 'clip-B' });
      if (step === 2) {
        const [first, second] = reply(messages).alternatives;
        replacement = second.replacement;
        return call('review_sequence', first.replacement);
      }
      if (step === 3) { assert.equal(reply(messages).error, 'contentExclusion'); return call('review_sequence', replacement); }
      if (step === 4) return call('replace_clip', reply(messages).replacement);
      return call('verify', { apply: true });
    },
  });
  const draft = await runLocalEditingAgent('Remplace le deuxième plan par une scène sans violence.', ctx);
  assert.equal(draft.project.timeline.tracks[0].clips[1].media_id, calm.id);
  assert.equal(draft.apply, false);
});

test('Montage can inspect the selected clip with its neighbors and corrects an empty-timeline claim', async () => {
  const ctx = context([
    call('timeline', { seconds: 1.1 }),
    (messages) => {
      const read = reply(messages);
      assert.equal(read.total, 2);
      assert.deepEqual(read.clips.map(({ id }) => id), ['clip-B']);
      return call('review_sequence', { clip: 'clip-B', images: false });
    },
    (messages) => {
      assert.deepEqual(reply(messages).cuts.map(({ slot }) => slot), ['clip-A', 'clip-B']);
      return { content: 'La timeline est toujours vide.' };
    },
  ], { surface: 'montage', selectedClip: 'clip-B' });
  const result = await runLocalEditingAgent('Que vois-tu dans ce plan ?', ctx);
  assert.deepEqual(result.timelineSummary, { clips: 2, duration: 2 });
  assert.equal(result.project, undefined);
});

test('a failed Studio inference keeps the HTTP status without claiming that the process exited', async () => {
  const ctx = context([], { complete: async () => { throw new Error('llama.cpp HTTP 500'); } });
  const result = await runLocalEditingAgent('Crée un montage calme', ctx);
  assert.equal(result.pause.reason, 'inferenceInterrupted');
  assert.equal(result.pause.diagnostic, 'llama.cpp HTTP 500');
  assert.equal(result.apply, false);
});

test('a visual alternative can be compared on the native slot and verified without affecting neighboring clips', async () => {
  let step = 0;
  let candidate;
  const clips = project.timeline.tracks[0].clips;
  const frames = [];
  const ctx = context([], { surface: 'montage', allowApply: false,
    inspect: async (source, timestamps) => {
      frames.push({ source, timestamps });
      return timestamps.map(() => 'data:image/jpeg;base64,ZW1wdHk=');
    },
    complete: async (messages, _tools, schema) => {
      if (schema) return { content: JSON.stringify(observations(schema.properties.shots.minItems)) };
      if (step++ === 0) return call('clip_alternatives', { clip: 'clip-B' });
      if (step === 2) {
        candidate = reply(messages).alternatives.find(({ source }) => source === 'C.mp4').id;
        return call('review_sequence', { clip: 'clip-B', candidate });
      }
      if (step === 3) {
        assert.deepEqual(reply(messages).cuts.map(({ slot, preview_candidate }) => [slot, preview_candidate]), [
          ['clip-A', undefined], ['clip-B', true],
        ]);
        assert.ok(reply(messages).cuts[1].timestamps_us.every((at) => at > 0 && at < 1_000_000));
        return call('replace_clip', { clip: 'clip-B', candidate });
      }
      return call('verify', { apply: true });
    } });
  const result = await runLocalEditingAgent('Compare une variante pour le deuxième plan avant la retouche', ctx);
  assert.equal(result.project.timeline.tracks[0].clips[0], clips[0]);
  assert.equal(result.project.timeline.tracks[0].clips[1].media_id, 'C');
  assert.equal(result.apply, false);
  assert.deepEqual(frames.map(({ source }) => source), ['A.mp4', 'C.mp4']);
  assert.equal(result.progress.visionQueries, 3);
});

test('a scene search supplies opaque IDs, timestamped visual evidence and an edit for an unlocked slot only', async () => {
  let candidateId;
  const ctx = context([
    call('proposal'), (m) => { assert.equal(reply(m).cuts.length, 2); return call('search_scenes', { query: 'Un duel tendu sous la neige' }); },
    (m) => { const [candidate] = reply(m).alternatives; assert.equal(candidate.source, 'C.mp4'); candidateId = candidate.id; return call('inspect_scene', { candidate: candidateId }); },
    (m) => {
      assert.deepEqual(reply(m).timestamps_us, [7_500_000, 15_000_000, 22_500_000]);
      assert.equal(m.at(-1).content.filter(({ type }) => type === 'image_url').length, 3);
      return call('replace_plan', { frame: 0, candidate: candidateId });
    },
    (m) => { assert.equal(reply(m).error, 'lockedCut'); return call('replace_plan', { frame: 30, candidate: candidateId }); },
    call('verify'), (m) => { assert.equal(reply(m).locksKept, true); return answer; },
  ]);
  const result = await runLocalEditingAgent('Remplace le second plan par un duel dans la neige.', ctx);
  assert.equal(result.plan.cuts[1].source, 'C.mp4');
  assert.deepEqual(result.plan.cuts[0], plan.cuts[0]);
  assert.equal(plan.cuts[1].source, 'B.mp4');
  assert.equal(ctx.events.filter(({ ok }) => ok).length, 5);
});

test('second drop regeneration reuses the planner and preserves the first drop', async () => {
  const ctx = context([call('music'), call('set_direction', { section: sections[1].id, description: 'Un duel', pace: 100 }),
    call('regenerate', { section: sections[1].id }), call('verify'), answer]);
  const result = await runLocalEditingAgent('Refais le deuxième drop.', ctx);
  assert.equal(result.direction.sections[sections[1].id].mode, 'custom');
  assert.deepEqual(result.plan.cuts[0], plan.cuts[0]);
});

test('a targeted Studio request cannot trigger full regeneration of an existing proposal', async () => {
  const ctx = context([
    call('regenerate'),
    (messages) => {
      assert.equal(reply(messages).error, 'wholeProposalRequiresRequest');
      return answer;
    },
    answer,
  ], { rank: async () => assert.fail('The full planner must not run') });
  const result = await runLocalEditingAgent('Retouche le deuxième plan de la proposition.', ctx);
  assert.equal(result.plan, undefined);
  assert.equal(result.pause?.reason, 'wholeProposalRequiresRequest');
});

test('Studio can verify a targeted edit after rejecting an unnecessary full regeneration', async () => {
  const ctx = context([
    call('regenerate'),
    call('swap_plans', { first: 0, second: 30 }),
    call('verify'),
    answer,
  ], {
    plan: { ...plan, cuts: plan.cuts.map(({ locked, ...cut }) => cut) },
    rank: async () => assert.fail('The full planner must not run'),
  });
  const result = await runLocalEditingAgent('Intervertis le début et la fin.', ctx);
  assert.deepEqual(result.plan.cuts.map(({ source }) => source), ['B.mp4', 'A.mp4']);
  assert.equal(result.pause, undefined);
});

test('Montage executes the actual exchange, refuses arbitrary action and makes one undoable draft', async () => {
  const ctx = context([call('timeline'), call('run_command', { command: 'anything' }),
    (m) => { assert.equal(reply(m).error, 'invalidTool'); return call('swap_clips', { first: 'clip-A', second: 'clip-B' }); },
    answer, (m) => { assert.match(m.at(-1).content, /verify/); return call('verify'); }, answer], { surface: 'montage' });
  const result = await runLocalEditingAgent('Échange les deux clips en gardant les coupes.', ctx);
  assert.deepEqual(result.project.timeline.tracks[0].clips.map(({ media_id }) => media_id), ['B', 'A']);
  assert.deepEqual(result.project.timeline.tracks[0].clips.map(({ start }) => start.value), [0, 30]);
  const history = new TimelineHistory(project);
  history.record(project, result.project);
  assert.deepEqual(history.undo(result.project), project);
});

test('cancellation discards all staged native changes and stops subsequent calls', async () => {
  const controller = new AbortController();
  const ctx = context([call('swap_clips', { first: 'clip-A', second: 'clip-B' }), () => {
    controller.abort(); return call('verify');
  }], { surface: 'montage', signal: controller.signal });
  await assert.rejects(runLocalEditingAgent('Échange les deux clips.', ctx), { name: 'AbortError' });
  assert.equal(project.timeline.tracks[0].clips[0].media_id, 'A');
});

test('a short confirmation resumes the exact previous draft over a new model connection', async () => {
  const draft = await runLocalEditingAgent('Propose une autre version du second drop, sans l’appliquer.', context([
    call('set_direction', { section: sections[1].id, pace: 0, intensity: 30 }),
    call('regenerate', { section: sections[1].id }),
    call('verify', { apply: false }), { content: 'Voici une version plus posée du second drop. Je peux l’appliquer.' },
  ], { rank: async () => ({ ...plan, cuts: [plan.cuts[0], { ...plan.cuts[1], source: 'C.mp4' }] }) }));
  assert.equal(draft.apply, false);
  assert.ok(draft.facts.includes('1000000:2000000'));
  const history = [{ request: 'Propose une autre version du second drop, sans l’appliquer.', reply: draft.message,
    events: [], status: 'draft', facts: draft.facts }];
  const resumed = await runLocalEditingAgent('Continue et applique ce brouillon.', context([
    (messages) => {
      assert.equal(messages.at(-1).content, 'Continue et applique ce brouillon.');
      assert.match(messages.at(-2).content, /second drop/);
      assert.match(messages.at(-2).content, /1000000:2000000/);
      assert.equal(messages.some(({ content }) => Array.isArray(content)), false);
      return call('accept_draft');
    },
    call('verify', { apply: true }),
    answer,
  ], { history, pending: draft }));
  assert.equal(resumed.apply, true);
  const accepted = await runLocalEditingAgent('Oui, fais-le.', context([], { history, pending: draft }));
  assert.equal(accepted.apply, true);
  assert.deepEqual(accepted.plan, draft.plan);
  assert.deepEqual(accepted.plan.cuts[0], plan.cuts[0]);
});

test('a short yes cannot accept an older draft after a different exchange', async () => {
  const ctx = context([answer], { pending: { plan }, history: [
    { request: 'Prépare un brouillon.', events: [], status: 'draft' },
    { request: 'Est-ce le deuxième drop ?', events: [], status: 'readOnly' },
  ] });
  assert.equal((await runLocalEditingAgent('Oui.', ctx)).apply, false);
  assert.deepEqual(ctx.events, []);
});

test('a preview request cannot publish an edit even when the model asks to apply it', async () => {
  for (const brief of ['Prépare un brouillon, laisse-moi confirmer son application.', 'Show me a preview without applying it.']) {
    const ctx = context([
      call('swap_clips', { first: 'clip-A', second: 'clip-B' }), call('verify', { apply: true }),
      (messages) => { assert.equal(reply(messages).willApply, false); return answer; },
    ], { surface: 'montage' });
    const result = await runLocalEditingAgent(brief, ctx);
    assert.ok(result.project);
    assert.equal(result.apply, false);
  }
});

test('a model tool call cannot grant itself publication rights', async () => {
  const ctx = context([
    call('timeline'), call('swap_clips', { first: 'clip-A', second: 'clip-B' }), call('verify', { apply: true }),
  ], { surface: 'montage', allowApply: undefined });
  const result = await runLocalEditingAgent('Prépare des retouches pour ce montage.', ctx);
  assert.ok(result.project);
  assert.equal(result.apply, false);
  assert.equal(project.timeline.tracks[0].clips[0].media_id, 'A');
});

test('batch directions are atomic if any section ID is invalid', async () => {
  const ctx = context([
    call('set_directions', { passages: [{ section: sections[0].id, pace: 0 }, { section: 'unknown', pace: 100 }] }),
    (messages) => { assert.equal(reply(messages).error, 'invalidSection'); return call('verify', { apply: true }); },
    (messages) => { assert.equal(reply(messages).willApply, false); return answer; },
  ]);
  const result = await runLocalEditingAgent('Prépare ces deux passages.', ctx);
  assert.equal(result.direction, undefined);
  assert.equal(result.apply, false);
});

test('an unsuccessful regeneration cannot publish its preceding direction edits', async () => {
  const ctx = context([
    call('set_direction', { section: sections[1].id, pace: 100 }),
    call('regenerate', { section: sections[1].id }),
    (messages) => { assert.equal(reply(messages).error, 'scenesTooShort'); return call('verify', { apply: true }); },
    (messages) => { assert.equal(reply(messages).willApply, false); return answer; },
    ...Array(9).fill(answer),
  ], { rank: async () => { throw new Error('Les plans sélectionnés sont trop courts.'); } });
  const result = await runLocalEditingAgent('Refais le deuxième drop.', ctx);
  assert.equal(result.pause.reason, 'scenesTooShort');
  assert.equal(result.apply, false);
  assert.equal(result.direction, undefined);
  assert.equal(result.pause.checkpoint.changes.direction.sections[sections[1].id].pace, 100);
  assert.deepEqual(direction.sections, {});
});

test('regeneration must produce a different cut before the agent can publish it', async () => {
  let attempts = 0;
  const ctx = context([
    call('regenerate', { section: sections[1].id }),
    (messages) => { assert.equal(reply(messages).error, 'unchangedCuts'); return call('verify', { apply: true }); },
    (messages) => { assert.equal(reply(messages).willApply, false); return call('set_direction', { section: sections[1].id, pace: 0 }); },
    call('regenerate', { section: sections[1].id }), call('verify', { apply: true }), answer,
  ], { rank: async () => ++attempts === 1 ? { ...plan } : { ...plan, cuts: [plan.cuts[0], { ...plan.cuts[1], sourceInUs: 1_000_000 }] } });
  const result = await runLocalEditingAgent('Refais le deuxième drop.', ctx);
  assert.equal(result.apply, true);
  assert.equal(result.plan.cuts[1].sourceInUs, 1_000_000);
});

test('sequence review samples adjacent cuts in playback order within their visible source intervals', async () => {
  const samples = [];
  const ctx = context([
    call('review_sequence'),
    (messages) => {
      assert.equal(messages[0].content.filter(({ type }) => type === 'image_url').length, 1);
      return { content: JSON.stringify(observations(1)) };
    },
    { content: JSON.stringify(observations(1)) },
    { content: JSON.stringify(observations(2)) },
    (messages) => {
      assert.deepEqual(reply(messages).cuts.map(({ slot, timeline_seconds, timestamps_us }) => [slot, timeline_seconds, timestamps_us]), [
        [0, 0, [333333, 666666]], [30, 1, [333333, 666666]],
      ]);
      assert.equal(reply(messages).observation.shots[0].kind, 'introduction');
      return answer;
    },
  ], { inspect: async (source, times) => { samples.push([source, times]); return times.map(() => 'data:image/jpeg;base64,ZW1wdHk='); } });
  const result = await runLocalEditingAgent('Vérifie si les deux plans s’enchaînent.', ctx);
  assert.deepEqual(samples.map(([source]) => source), ['A.mp4', 'B.mp4']);
  assert.equal(result.plan, undefined);
});

test('fourteen model replies preserve valid edits for resumption and short circuits stop a repeated tool', async () => {
  const imageFree = Array.from({ length: 13 }, (_, offset) => call('proposal', { offset }));
  const stopped = await runLocalEditingAgent('Remplace le second plan.', context([
    call('search_scenes', { query: 'alternative' }), call('replace_plan', { frame: 30, candidate: 'scene-1' }), ...imageFree,
  ]));
  assert.equal(stopped.pause.reason, 'modelBudget');
  assert.equal(stopped.progress.turns, 14);
  assert.equal(stopped.apply, false);
  assert.equal(stopped.pause.checkpoint.changes.plan.cuts[1].source, 'C.mp4');
  const resumed = await runLocalEditingAgent('Reprendre', context([call('verify', { apply: true })], { resume: stopped.pause.checkpoint }));
  assert.equal(resumed.apply, true);
  assert.deepEqual(resumed.plan.cuts[0], plan.cuts[0]);
  assert.equal(resumed.plan.cuts[1].source, 'C.mp4');
  const loop = await runLocalEditingAgent('Vérifie le plan.', context(Array(3).fill(call('proposal'))));
  assert.equal(loop.pause.reason, 'repeatStopped');
  assert.equal(loop.progress.calls, 3);
});

test('multi-call responses can reach the tool budget before the model reply limit', async () => {
  const steps = Array.from({ length: 6 }, (_, turn) => ({ tool_calls: Array.from({ length: 4 }, (_, n) => {
    const offset = turn * 4 + n;
    return { ...call('proposal', { offset }).tool_calls[0], id: `page-${offset}` };
  }) }));
  const result = await runLocalEditingAgent('Examine le montage.', context(steps));
  assert.equal(result.pause.reason, 'toolBudget');
  assert.deepEqual(result.progress, { turns: 6, calls: 22, reviewed: 0, visionQueries: 0 });
});

test('structured candidate review compares actual neighbors and invalidates cached data when the file changes', async () => {
  const sequenceCache = new Map();
  let version = 'one';
  let extractions = 0;
  const support = { sequenceCache, sourceRevision: async () => version,
    inspect: async (_, times) => { extractions++; return times.map(() => 'data:image/jpeg;base64,ZW1wdHk='); } };
  const observed = (count, kind, relation) => ({ content: JSON.stringify(observations(count, kind, relation)) });
  const result = await runLocalEditingAgent('Articule présentation, échange et tension sans rupture arbitraire.', context([
    call('review_sequence'), observed(1, 'drama'), observed(1, 'drama'), observed(2, 'drama', 'abrupt'),
    (m) => { assert.equal(reply(m).observation.transitions[0].relation, 'abrupt'); return call('search_scenes', { query: 'same character reacts calmly' }); },
    (m) => call('replace_plan', { frame: 30, candidate: reply(m).alternatives[0].id }),
    (m) => {
      assert.equal(reply(m).error, 'compareCandidateFirst');
      return call('review_sequence', { frame: 30, candidate: reply(m).next.candidate, source_us: 2_000_000 });
    }, observed(1, 'introduction'), observed(2, 'introduction', 'reaction'),
    (m) => {
      const { observation, cuts } = reply(m);
      assert.equal(observation.transitions[0].relation, 'reaction');
      assert.equal(cuts[1].preview_candidate, true);
      return call('replace_plan', { frame: 30, candidate: cuts[1].candidate });
    }, call('review_sequence'),
    (m) => { assert.equal(reply(m).cached, true); return call('verify', { apply: true }); },
  ], support));
  assert.equal(result.plan.cuts[1].sourceInUs, 2_000_000);
  assert.equal(result.progress.visionQueries, 5);
  assert.equal(extractions, 3);
  version = 'two';
  await runLocalEditingAgent('Décris le raccord.', context([call('review_sequence'), observed(1, 'drama'), observed(1, 'drama'), observed(2, 'drama', 'abrupt'), answer], support));
  assert.equal(extractions, 5);
});

test('a known timestamp in the same source can be compared and used without a semantic search', async () => {
  const cachedShots = new Map();
  const shot = { content: JSON.stringify(observations(1)) };
  const sequence = { content: JSON.stringify(observations(2)) };
  const result = await runLocalEditingAgent('Compare le plan en place puis utilise 3,5 s dans cette même source.', context([
    call('review_sequence'), shot, shot, sequence,
    call('review_shot_at', { timeline_seconds: 1, source_seconds: 3.5 }), shot, sequence,
    (messages) => { assert.equal(reply(messages).cuts[1].source_us, 3_500_000);
      assert.equal(reply(messages).staged, false);
      return call('verify', { apply: true }); },
    (messages) => { assert.equal(reply(messages).error, 'noEditsStaged');
      const { frame, candidate } = reply(messages).next;
      return call('replace_plan', { frame, candidate }); },
    call('verify', { apply: true }),
  ], { sequenceCache: cachedShots, sourceRevision: async () => 'revision-1', query: async () => assert.fail('Unexpected semantic search') }));
  assert.equal(result.apply, true);
  assert.equal(result.plan.cuts[1].source, plan.cuts[1].source);
  assert.equal(result.plan.cuts[1].sourceInUs, 3_500_000);
});

test('a passage name resolves only when it identifies a single passage', async () => {
  const result = await runLocalEditingAgent('Examine les passages.', context([
    call('review_sequence', { section: 'drop', images: false }),
    (messages) => { assert.equal(reply(messages).error, 'invalidSection'); return call('review_sequence', { section: 'intro', images: false }); },
    (messages) => { assert.equal(reply(messages).section, 'intro-id'); return answer; },
  ], { sections: [...sections, { id: 'intro-id', kind: 'intro', start: 0, end: 30 }] }));
  assert.equal(result.pause, undefined);
  assert.equal(result.progress.visionQueries, 0);
});

test('Montage split and replacement reuse clip constraints and keep audio and duration', async () => {
  const withAudio = { ...project, timeline: { tracks: [{ ...project.timeline.tracks[0],
    clips: [{ ...project.timeline.tracks[0].clips[0], audio: { muted: true, volume_db: -4 } },
      project.timeline.tracks[0].clips[1]] }] } };
  const ctx = context([
    call('split_clip', { clip: 'clip-A', seconds: 0.5 }),
    (messages) => { assert.ok(reply(messages).rightClip); return call('search_scenes', { query: 'une scène de remplacement' }); },
    (messages) => call('replace_clip', { clip: 'clip-A', candidate: reply(messages).alternatives[0].id }),
    call('verify', { apply: true }),
    answer,
  ], { surface: 'montage', project: withAudio });
  const result = await runLocalEditingAgent('Découpe le premier clip en deux et remplace le début.', ctx);
  const cuts = result.project.timeline.tracks[0].clips;
  assert.equal(cuts.length, 3);
  assert.equal(cuts[0].media_id, 'C');
  assert.equal(cuts[1].media_id, 'A');
  assert.deepEqual(cuts[0].audio, { muted: true, volume_db: -4 });
  assert.deepEqual(cuts[1].audio, cuts[0].audio);
  assert.equal(result.apply, true);
});
