import type { MontagePlan } from './automaticMontage.js';
import { projectFramesToSeconds, secondsToProjectFrames } from './frameRate.js';
import { normalizeMediaPath } from './mediaImport.js';
import type { MusicAnalysis, ShotAnalysis } from './projectApi';
import { resolveStudioIntent, sourceWindowUs, studioRangeOverlaps, studioSections, type StudioDirection } from './studioDirection.js';
import { exactWdExclusions, linksNarrativeEvent, nearDuplicate, shotEvidence, shotFingerprints, transitionCost } from './studioVisualContext.js';

export type DraftFinding = { frame: number; kind: 'artifact' | 'excluded' | 'repetition' | 'subjectChange'
  | 'intensityJump' | 'visualJump' | 'chronology' | 'musicSync' };
export type StudioDraftReview = { findings: DraftFinding[]; indexed: number; tagged: number; measured: number; total: number };

export function sceneAt(scenes: ShotAnalysis['scenes'] | undefined, time: number, end = time) {
  if (!scenes?.length) return undefined;
  let low = 0;
  let high = scenes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (scenes[middle]!.start_us <= time) low = middle + 1;
    else high = middle;
  }
  const scene = scenes[low - 1];
  return scene && time < scene.end_us && end <= scene.end_us + 1 ? scene : undefined;
}

export function reviewStudioDraft(plan: MontagePlan, direction: StudioDirection,
  sources: ShotAnalysis[], music?: MusicAnalysis): StudioDraftReview {
  const indexes = new Map(sources.map(({ source, scenes }) => [normalizeMediaPath(source), scenes]));
  const sections = music ? studioSections(music, plan.fps) : [];
  const boundaries = new Set(sections.map(({ start }) => start));
  const markers = music ? [...music.beats_seconds, ...(music.downbeats_seconds ?? []), ...(music.drops_seconds ?? []),
    ...music.onsets.filter(({ accent }) => accent).map(({ time_seconds }) => time_seconds)]
    .filter(Number.isFinite).map((time) => secondsToProjectFrames(time, plan.fps)).sort((a, b) => a - b) : [];
  const findings: DraftFinding[] = [];
  let marker = 0;
  let passage = 0;
  let indexed = 0;
  let tagged = 0;
  let measured = 0;
  const seen = new Map<string, { start: number; end: number }[]>();
  const recent: ReturnType<typeof shotFingerprints>[] = [];
  let previous: { path: string; shot: Parameters<typeof linksNarrativeEvent>[0] } | undefined;
  for (const cut of plan.cuts) {
    const frame = cut.startFrame;
    const path = normalizeMediaPath(cut.source);
    const start = cut.sourceInUs;
    const end = start + sourceWindowUs(cut.frames, plan.fps, cut.playbackRate);
    const scene = sceneAt(indexes.get(path), start, end);
    const add = (kind: DraftFinding['kind']) => findings.push({ frame, kind });
    const windows = seen.get(path) ?? [];
    const repeatedWindow = windows.some((window) => start < window.end && end > window.start);
    windows.push({ start, end });
    seen.set(path, windows);
    while ((sections[passage]?.end ?? Infinity) <= frame) passage++;
    const local = resolveStudioIntent(direction, sections[passage]?.id);
    const boundary = boundaries.has(frame);
    if (scene) {
      indexed++;
      if (scene.content?.tags.length) tagged++;
      if (scene.visual) measured++;
      const evidence = shotEvidence(scene.content);
      const shot = { start: scene.start_us, end: scene.end_us, visual: scene.visual, evidence,
        intensity: scene.visual?.intensity ?? undefined, previousSimilarity: scene.previous_similarity };
      if (scene.content?.artifact) add('artifact');
      const excluded = direction.excluded?.some((range) => studioRangeOverlaps(range, {
        source: cut.source, start_us: scene.start_us, end_us: scene.end_us,
      }));
      const unwantedTags = [direction.globalAvoid, local.avoid].flatMap((text) =>
        text ? exactWdExclusions(text, new Set(evidence.tags.keys())) : []);
      if (excluded || unwantedTags.some((tag) => (evidence.tags.get(tag) ?? 0) >= 0.75)) add('excluded');
      const fingerprints = shotFingerprints(scene.content);
      if (repeatedWindow || recent.some((other) => nearDuplicate(fingerprints, other))) add('repetition');
      recent.push(fingerprints);
      if (recent.length > 10) recent.shift();
      if (previous) {
        const left = previous.shot;
        const sameEvent = previous.path === path && linksNarrativeEvent(left, shot);
        if (direction.story?.chronology === 'source' && previous.path === path && left.start > shot.start) add('chronology');
        if (!boundary && !sameEvent && left.evidence.subjects.size && shot.evidence.subjects.size
          && ![...left.evidence.subjects].some((subject) => shot.evidence.subjects.has(subject))) add('subjectChange');
        if (!boundary && left.intensity !== undefined && shot.intensity !== undefined
          && Math.abs(shot.intensity - left.intensity) > 0.55) add('intensityJump');
        if (!boundary && !sameEvent && left.visual && shot.visual
          && Math.abs(left.visual.brightness - shot.visual.brightness) > 0.45
          && transitionCost(left, shot, 0, false) > 0.8) add('visualJump');
      }
      previous = { path, shot };
    } else {
      if (repeatedWindow) add('repetition');
      previous = undefined;
    }
    if (frame > 0 && !boundary && markers.length) {
      while ((markers[marker + 1] ?? Infinity) <= frame) marker++;
      const distance = Math.min(Math.abs(markers[marker]! - frame), Math.abs((markers[marker + 1] ?? Infinity) - frame));
      if (projectFramesToSeconds(distance, plan.fps) > 0.14) add('musicSync');
    }
  }
  return { findings, indexed, tagged, measured, total: plan.cuts.length };
}
