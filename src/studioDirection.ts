import type { MontageCut, MontagePlan } from './automaticMontage';
import type { MusicAnalysis, ShotAnalysis } from './projectApi';
import { projectFramesToSeconds, secondsToProjectFrames } from './frameRate.js';
import { durationSecondsToFrames } from './timelineOperations.js';
import { normalizeMediaPath } from './mediaImport.js';

export type StudioProgression = 'rise' | 'fall';
export type StudioCriteria = { prefer?: string; action?: string; mood?: string; progression?: StudioProgression };
export type StudioIntent = StudioCriteria & { description?: string; avoid?: string; pace?: number; intensity?: number };
export type SectionIntent = StudioIntent & { mode: 'inherit' | 'auto' | 'custom' };
export type StudioExcludedRange = { source: string; start_us: number; end_us: number };
export type StudioStory = {
  lead?: string; supporting?: string; arc?: string; chronology?: 'source' | 'free';
  events?: { description: string; section?: string }[]; preferences?: string; decisions?: string;
};
export type ReplacementRates = { min: number; max: number };
export const MAX_STUDIO_EXCLUSIONS = 500;
export type StudioDirection = {
  music: string; global: string; density: number; sections: Record<string, SectionIntent>; cuts?: Record<string, string>;
  globalCriteria?: StudioCriteria; globalAvoid?: string; excluded?: StudioExcludedRange[]; story?: StudioStory;
  replacementRates?: ReplacementRates;
};
export type StudioSection = { id: string; kind: string; start: number; end: number };
export type NamedStudioSection = StudioSection & { occurrence?: number };
export type CutContent = Pick<MontageCut, 'source' | 'sourceInUs' | 'playbackRate'>;
export type StudioTarget = { kind: 'cut'; start: number } | { kind: 'section'; id: string };
export type StudioCutError = 'missingCut' | 'lockedCut' | 'tooShort' | 'invalidPlan' | 'differentMusic';
export type StudioEditResult = { ok: true; plan: MontagePlan } | { ok: false; reason: StudioCutError };

export function studioSections(analysis: MusicAnalysis, fps: number): StudioSection[] {
  const end = durationSecondsToFrames(analysis.duration_seconds, fps);
  if (!Number.isSafeInteger(end) || end < 1) return [];
  const output: StudioSection[] = [];
  let cursor = 0;
  const ranges = (analysis.sections ?? []).filter(({ start_seconds, end_seconds }) =>
    Number.isFinite(start_seconds) && Number.isFinite(end_seconds) && end_seconds > start_seconds)
    .sort((a, b) => a.start_seconds - b.start_seconds);
  // Without a structure detector, offer editable blocks aligned to musical
  // boundaries. Do not invent verse/drop labels or leave a tiny last block.
  if (!ranges.length && analysis.duration_seconds >= 24) {
    const markers = analysis.downbeats_seconds?.length ? analysis.downbeats_seconds : analysis.beats_seconds;
    for (const second of markers ?? []) {
      if (!Number.isFinite(second) || second < 0 || second > analysis.duration_seconds - 8) continue;
      const frame = secondsToProjectFrames(second, fps);
      if (frame - cursor < secondsToProjectFrames(15, fps)) continue;
      output.push({ id: `gap:${cursor}`, kind: 'unknown', start: cursor, end: frame });
      cursor = frame;
    }
  }
  for (const range of ranges) {
    const start = Math.max(cursor, secondsToProjectFrames(Math.max(0, Math.min(analysis.duration_seconds, range.start_seconds)), fps));
    const finish = Math.min(end, secondsToProjectFrames(Math.min(analysis.duration_seconds, range.end_seconds), fps));
    if (finish <= start) continue;
    if (start > cursor) output.push({ id: `gap:${cursor}`, kind: 'unknown', start: cursor, end: start });
    const id = `${Math.max(0, Math.round(range.start_seconds * 1e6))}:${Math.round(range.end_seconds * 1e6)}`;
    output.push({ id, kind: range.kind, start, end: finish });
    cursor = finish;
  }
  if (cursor < end) output.push({ id: `gap:${cursor}`, kind: 'unknown', start: cursor, end });
  return output;
}

export function resolveStudioIntent(direction: StudioDirection, id?: string): StudioIntent {
  const local = id === undefined ? undefined : direction.sections[id];
  if (local?.mode === 'auto') return {};
  if (local?.mode === 'custom') return local;
  return { ...direction.globalCriteria, description: direction.global, pace: direction.density };
}

export function studioQueries(intent: StudioIntent, globalAvoid?: string, cutDescription?: string) {
  const distinct = (texts: (string | undefined)[]) => [...new Set(texts.flatMap((text) => text?.trim() || []))];
  return {
    positive: cutDescription?.trim() ? [cutDescription.trim()] : distinct([intent.description, intent.prefer, intent.action, intent.mood]),
    negative: distinct([globalAvoid, intent.avoid]),
  };
}

export function numberStudioSections(sections: StudioSection[]): NamedStudioSection[] {
  const counts = new Map<string, number>();
  for (const { kind } of sections) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const occurrences = new Map<string, number>();
  return sections.map((section) => {
    if ((counts.get(section.kind) ?? 0) < 2) return section;
    const occurrence = (occurrences.get(section.kind) ?? 0) + 1;
    occurrences.set(section.kind, occurrence);
    return { ...section, occurrence };
  });
}

export function studioRangeOverlaps(first: StudioExcludedRange, second: StudioExcludedRange) {
  return first.start_us < second.end_us && second.start_us < first.end_us
    && normalizeMediaPath(first.source) === normalizeMediaPath(second.source);
}

export function sourceWindowUs(frames: number, fps: number, playbackRate = 1) {
  return Math.ceil(projectFramesToSeconds(frames, fps) * playbackRate * 1e6 - 1e-7);
}

export function fitShotRate(requiredUs: number, availableUs: number, minimum = 0.9, requested?: number) {
  if (requested !== undefined) return availableUs >= Math.ceil(requiredUs * requested - 1e-7) ? requested : undefined;
  if (availableUs >= requiredUs) return 1;
  return availableUs >= requiredUs * minimum ? availableUs / requiredUs : undefined;
}

export function studioSceneFits(sources: ShotAnalysis[], content: CutContent, frames: number, fps: number) {
  const rate = content.playbackRate ?? 1;
  return Number.isSafeInteger(content.sourceInUs) && content.sourceInUs >= 0
    && rate >= 0.9 && rate <= 1.1
    && sources.some(({ source, scenes }) => normalizeMediaPath(source) === normalizeMediaPath(content.source) && scenes.some(({ start_us, end_us }) =>
      start_us <= content.sourceInUs && content.sourceInUs + sourceWindowUs(frames, fps, rate) <= end_us));
}

export function studioPlanIsContiguous(plan: MontagePlan) {
  let cursor = 0;
  for (const cut of plan.cuts) {
    if (cut.startFrame !== cursor || !Number.isSafeInteger(cut.frames) || cut.frames < 1) return false;
    if (cut.playbackRate !== undefined && !(cut.playbackRate >= 0.9 && cut.playbackRate <= 1.1)) return false;
    cursor += cut.frames;
  }
  return cursor > 0 && cursor === plan.frames;
}

export function sameStudioCuts(first: MontagePlan, second: MontagePlan) {
  return first.cuts.length === second.cuts.length && first.cuts.every((cut, index) => {
    const other = second.cuts[index];
    return other && cut.startFrame === other.startFrame && cut.frames === other.frames
      && cut.source === other.source && cut.sourceInUs === other.sourceInUs && (cut.playbackRate ?? 1) === (other.playbackRate ?? 1);
  });
}

export function studioReuseCount(plan: MontagePlan) {
  let reused = 0;
  const windows = new Map<string, { start: number; end: number }[]>();
  for (const cut of plan.cuts) {
    const end = cut.sourceInUs + sourceWindowUs(cut.frames, plan.fps, cut.playbackRate);
    const existing = windows.get(cut.source) ?? [];
    if (existing.some((window) => window.start < end && cut.sourceInUs < window.end)) reused++;
    existing.push({ start: cut.sourceInUs, end });
    windows.set(cut.source, existing);
  }
  return reused;
}

export type StudioPlanEdit = { kind: 'lock'; start: number; value: boolean }
  | { kind: 'replace'; start: number; content: CutContent }
  | { kind: 'rate'; start: number; value: number }
  | { kind: 'swap'; start: number; other: number };

export function editStudioPlan(plan: MontagePlan, edit: StudioPlanEdit, sources: ShotAnalysis[]): StudioEditResult {
  const first = plan.cuts.find((cut) => cut.startFrame === edit.start);
  const second = edit.kind === 'swap' ? plan.cuts.find((cut) => cut.startFrame === edit.other) : undefined;
  if (!studioPlanIsContiguous(plan)) return { ok: false, reason: 'invalidPlan' };
  if (!first || (edit.kind === 'swap' && (!second || first === second))) return { ok: false, reason: 'missingCut' };
  if (edit.kind !== 'lock' && (first.locked || second?.locked)) return { ok: false, reason: 'lockedCut' };
  const content = edit.kind === 'replace' ? edit.content
    : edit.kind === 'rate' ? { ...first, playbackRate: edit.value } : second;
  if ((content && !studioSceneFits(sources, content, first.frames, plan.fps))
    || (second && !studioSceneFits(sources, first, second.frames, plan.fps))) return { ok: false, reason: 'tooShort' };
  const setContent = (cut: MontageCut, donor: CutContent) => {
    const { playbackRate: _oldRate, ...slot } = cut;
    return { ...slot, source: donor.source, sourceInUs: donor.sourceInUs,
      ...(donor.playbackRate !== undefined && donor.playbackRate !== 1 ? { playbackRate: donor.playbackRate } : {}) };
  };
  const updated = { ...plan, cuts: plan.cuts.map((cut) => {
    if (cut === first) return edit.kind === 'lock' ? { ...cut, locked: edit.value } : setContent(cut, content!);
    return cut === second ? setContent(cut, first) : cut;
  }) };
  return { ok: true, plan: edit.kind === 'lock' ? updated : { ...updated, reused: studioReuseCount(updated) } };
}

const boundedPercent = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
  ? Math.max(0, Math.min(100, value)) : undefined;
const boundedText = (value: unknown) => typeof value === 'string' ? value.slice(0, 400) : undefined;
const isSectionId = (id: string) => id.length <= 40 && /^(?:gap:\d+|\d+:\d+)$/.test(id);
function readStory(story: StudioStory | undefined): StudioStory | undefined {
  if (!story || typeof story !== 'object') return undefined;
  return {
    lead: boundedText(story.lead), supporting: boundedText(story.supporting), arc: boundedText(story.arc),
    preferences: boundedText(story.preferences), decisions: boundedText(story.decisions),
    chronology: story.chronology === 'source' || story.chronology === 'free' ? story.chronology : undefined,
    events: Array.isArray(story.events) ? story.events.slice(0, 12).flatMap((entry) => {
      const description = boundedText(entry?.description);
      return description?.trim() ? [{ description, section: typeof entry?.section === 'string' && isSectionId(entry.section)
        ? entry.section : undefined }] : [];
    }) : undefined,
  };
}
const readCriteria = (value: StudioCriteria): StudioCriteria => ({
  prefer: boundedText(value.prefer), action: boundedText(value.action), mood: boundedText(value.mood),
  progression: value.progression === 'rise' || value.progression === 'fall' ? value.progression : undefined,
});

export function readStudioDirection(value: unknown): StudioDirection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const direction = value as Partial<StudioDirection>;
  if (typeof direction.music !== 'string' || typeof direction.global !== 'string'
    || direction.music.length > 32_768 || boundedPercent(direction.density) === undefined) return undefined;
  const sections: Record<string, SectionIntent> = {};
  for (const [id, entry] of Object.entries(direction.sections ?? {}).slice(0, 512)) {
    if (!isSectionId(id) || !entry || !['auto', 'custom', 'inherit'].includes(entry.mode)) continue;
    sections[id] = { ...readCriteria(entry), mode: entry.mode, description: boundedText(entry.description),
      avoid: boundedText(entry.avoid), pace: boundedPercent(entry.pace), intensity: boundedPercent(entry.intensity) };
  }
  const cuts: Record<string, string> = {};
  for (const [id, entry] of Object.entries(direction.cuts ?? {}).slice(0, 2000)) {
    if (/^\d{1,15}$/.test(id) && typeof entry === 'string') cuts[id] = entry.slice(0, 400);
  }
  const excluded = Array.isArray(direction.excluded) ? direction.excluded.slice(0, MAX_STUDIO_EXCLUSIONS).filter((entry) =>
    entry && typeof entry.source === 'string' && entry.source.length > 0 && entry.source.length <= 32_768
    && Number.isSafeInteger(entry.start_us) && entry.start_us >= 0
    && Number.isSafeInteger(entry.end_us) && entry.end_us > entry.start_us) : undefined;
  const rates = direction.replacementRates;
  const replacementRates = rates && rates.min >= 0.9 && rates.min <= 1 && rates.max >= 1 && rates.max <= 1.1
    ? { min: rates.min, max: rates.max } : undefined;
  return { music: direction.music, global: direction.global.slice(0, 400), density: boundedPercent(direction.density)!, sections, cuts,
    globalCriteria: direction.globalCriteria ? readCriteria(direction.globalCriteria) : undefined,
    globalAvoid: boundedText(direction.globalAvoid), excluded, story: readStory(direction.story), replacementRates };
}
