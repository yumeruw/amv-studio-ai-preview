import type { MediaReference, MusicAnalysis, ProjectDocument, SemanticMatch, ShotAnalysis, ShotVisualMetrics } from './projectApi';
import { appendGeneratedMontage, durationSecondsToFrames, frameTimeToSeconds, secondsToFrames } from './timelineOperations.js';
import { normalizeMediaPath, planMediaImport } from './mediaImport.js';
import { projectFramesToSeconds } from './frameRate.js';
import { exactWdExclusions, linksNarrativeEvent, nearDuplicate, shotEvidence, shotFingerprints, transitionCost,
  wdCriterion } from './studioVisualContext.js';
import { fitShotRate, resolveStudioIntent, sourceWindowUs, studioPlanIsContiguous, studioQueries, studioRangeOverlaps, studioReuseCount, studioSections,
  type CutContent, type StudioDirection, type StudioTarget } from './studioDirection.js';

export type MontagePace = 'auto' | 'calm' | 'dynamic' | 'fast';
export type MontageCut = { source: string; sourceInUs: number; startFrame: number; frames: number; locked?: boolean; playbackRate?: number };
export type MontagePlan = { fps: number; music: string; musicLabel?: string; frames: number; cuts: MontageCut[]; reused: number };

export type StudioMark = { frame: number; label: string };

// Match the actual clips so the guard also works after reopening or undoing.
export function findStudioTransfer(project: ProjectDocument, plan: MontagePlan) {
  if (project.fps !== plan.fps || !studioPlanIsContiguous(plan)) return;
  const paths = new Map(project.media.map(item => [item.id.toLowerCase(), normalizeMediaPath(item.path)]));
  const music = normalizeMediaPath(plan.music);
  const starts = new Set<number>();
  const frame = (time: Parameters<typeof frameTimeToSeconds>[0]) => secondsToFrames(frameTimeToSeconds(time), plan.fps);
  for (const track of project.timeline.tracks) {
    if (track.kind !== 'audio') continue;
    for (const clip of track.clips) {
      if (paths.get(clip.media_id.toLowerCase()) === music && frame(clip.duration) === plan.frames
        && !clip.source_in.value && (clip.playback_rate ?? 1) === 1) starts.add(frame(clip.start));
    }
  }
  if (!starts.size) return;
  for (const track of project.timeline.tracks) {
    if (track.kind !== 'video' || track.clips.length !== plan.cuts.length) continue;
    const first = track.clips[0]!;
    const start = frame(first.start);
    if (!starts.has(start)) continue;
    if (track.clips.every((clip, index) => {
      const cut = plan.cuts[index]!;
      return frame(clip.start) === start + cut.startFrame && frame(clip.duration) === cut.frames
        && Math.round(frameTimeToSeconds(clip.source_in) * 1e6) === cut.sourceInUs
        // Speeds close to 1 can differ by a few ULPs after a native JSON
        // round trip. Keep the frame and source time checks exact.
        && Math.abs((clip.playback_rate ?? 1) - (cut.playbackRate ?? 1)) <= 8 * Number.EPSILON
        && paths.get(clip.media_id.toLowerCase()) === normalizeMediaPath(cut.source);
    })) return { clip: first.id, seconds: projectFramesToSeconds(start, plan.fps) };
  }
  return undefined;
}

export function transferStudioMontage(project: ProjectDocument, plan: MontagePlan, imported: MediaReference[], sources?: string[],
  marks: StudioMark[] = []) {
  if (plan.fps !== project.fps) return null;
  const music = normalizeMediaPath(plan.music);
  const next = planMediaImport(project, imported.map((entry) => plan.musicLabel && normalizeMediaPath(entry.path) === music
    ? { ...entry, name: plan.musicLabel } : entry)).document;
  const byPath = new Map<string, MediaReference>();
  for (const media of next.media) {
    const path = normalizeMediaPath(media.path);
    if (!byPath.has(path)) byPath.set(path, media);
  }
  const soundtrack = byPath.get(music);
  const cuts = plan.cuts.map((cut) => ({ ...cut, media: byPath.get(normalizeMediaPath(cut.source)) }));
  if (!soundtrack || !cuts.every((cut): cut is typeof cut & { media: MediaReference } => Boolean(cut.media))) return null;
  const start = montageAppendFrame(project);
  const result = appendGeneratedMontage(sources ? { ...next, studio_sources: [...new Set(sources)] } : next,
    start, soundtrack, plan.frames, cuts);
  if (!marks.length) return result;
  const markers = [...(result.timeline.markers ?? [])];
  const occupied = new Set(markers.map(marker => marker.frame));
  for (const mark of marks) {
    const frame = start + mark.frame;
    if (!Number.isSafeInteger(frame) || mark.frame < 0 || mark.frame >= plan.frames || occupied.has(frame)) continue;
    occupied.add(frame);
    markers.push({ frame, label: mark.label, id: crypto.randomUUID() });
  }
  markers.sort((a, b) => a.frame - b.frame);
  return { ...result, timeline: { ...result.timeline, markers } };
}
export type StudioPlanOptions = {
  direction: StudioDirection;
  matches?: ReadonlyMap<string, SemanticMatch[]>;
  query?: (text: string) => Promise<SemanticMatch[]>;
  existing?: MontagePlan;
  target?: StudioTarget;
  variant?: number;
  cutDescription?: string;
  alternatives?: (choices: CutContent[]) => void;
  candidateSources?: ReadonlySet<string>;
  recentAlternatives?: readonly CutContent[];
};

function normalizedMatches(matches: SemanticMatch[]) {
  const valid = matches.filter(({ score }) => Number.isFinite(score));
  let low = Infinity;
  let high = -Infinity;
  for (const { score } of valid) { low = Math.min(low, score); high = Math.max(high, score); }
  const spread = Math.max(0.02, high - low);
  // Keep the 0.02 noise floor centered. A singleton or tied match gets neutral
  // evidence (0.5), not a worse rank than a shot with no embedding (0.25).
  const midpoint = (high + low) / 2;
  return new Map(valid.map(({ source, start_us, score }) => [`${source}\0${start_us}`, 0.5 + (score - midpoint) / spread]));
}

function seededPreference(index: number, start: number, variant: number) {
  const hash = Math.imul((index + 1) ^ Math.imul(start + 1, 0x9e3779b1) ^ variant, 0x85ebca6b);
  return ((hash ^ (hash >>> 13)) >>> 0) / 0x100000000;
}

// Adapted from _motion_fit in AMV Tools backend/music/matcher.py (MIT).
function motionFit(kind: string, visual: ShotVisualMetrics): number {
  if (visual.activity == null || visual.motion_magnitude == null) return 0.5;
  const activity = visual.activity;
  const magnitude = visual.motion_magnitude;
  const motion = visual.motion_type;
  if (kind === 'intro' || kind === 'bridge' || kind === 'outro') {
    return 1 - 0.6 * activity - 0.4 * magnitude - (motion === 'shake' ? 0.3 : 0);
  }
  if (kind === 'build') {
    const directed = motion === 'zoom_in' || motion === 'pan_left' || motion === 'pan_right' || motion === 'tilt_up';
    return 0.5 * magnitude + 0.3 * activity + (directed ? 0.2 : 0);
  }
  if (kind === 'drop' || kind === 'chorus') {
    const flashes = visual.flash_count ?? 0;
    return 0.5 * activity + 0.2 * Math.min(1, flashes / 2) + 0.3 * magnitude;
  }
  return 0.5 - 0.3 * Math.abs(activity - 0.4);
}

export function montageAppendFrame(project: ProjectDocument): number {
  let end = 0;
  for (const track of project.timeline.tracks) {
    for (const clip of track.clips) {
      const seconds = frameTimeToSeconds(clip.start) + frameTimeToSeconds(clip.duration);
      const frame = secondsToFrames(seconds, project.fps);
      end = Math.max(end, frame + Number(projectFramesToSeconds(frame, project.fps) + 1e-9 < seconds));
    }
  }
  return end;
}

// Adaptation of the beat-slot, nearby accent and nonoverlapping window strategy
// in AMV Tools backend/music/matcher.py. See docs/INTELLIGENT_ENGINE.md.
export async function planAutomaticMontage(
  fps: number, music: string, analysis: MusicAnalysis, sources: ShotAnalysis[], pace: MontagePace | number,
  signal: AbortSignal, progress: (ratio: number) => void, relevance: SemanticMatch[] = [], options?: StudioPlanOptions,
): Promise<MontagePlan> {
  signal.throwIfAborted();
  // Give the UI time to paint and accept cancellation without paying a full
  // timer tick for every eight cuts, even on small or already indexed projects.
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  let deadline = 0;
  const checkpoint = async () => {
    signal.throwIfAborted();
    if (performance.now() < deadline) return;
    if (scheduler?.yield) await scheduler.yield();
    else await new Promise<void>((resolve) => setTimeout(resolve, 0));
    signal.throwIfAborted();
    deadline = performance.now() + 8;
  };
  const end = durationSecondsToFrames(analysis.duration_seconds, fps);
  const min = Math.max(1, Math.ceil(secondsToFrames(1, fps) * 0.4));
  const grid = (times: number[]) => [...new Set(times.filter(Number.isFinite)
    .map((time) => secondsToFrames(time, fps)).filter((frame) => frame > 0 && frame < end))].sort((a, b) => a - b);
  const beats = grid(analysis.beats_seconds);
  const downbeats = new Set(grid(analysis.downbeats_seconds ?? []));
  const drops = new Set(grid(analysis.drops_seconds ?? []));
  const accents = grid(analysis.onsets.filter((onset) => onset.accent).map((onset) => onset.time_seconds));
  const markers = [...new Set([...(beats.length ? beats : accents), ...drops])].sort((a, b) => a - b);
  if (!markers.length || !Number.isSafeInteger(end) || end < min) throw new Error('Repères musicaux insuffisants.');
  const emptyEvidence = shotEvidence();
  const allShots = sources.flatMap(({ source, scenes }) => scenes
    .filter(({ start_us, end_us }) => Number.isSafeInteger(start_us) && start_us >= 0
      && Number.isSafeInteger(end_us) && end_us > start_us)
    .map(({ start_us, end_us, visual_change, visual, content, previous_similarity }) => ({
      source, start: start_us, end: end_us, key: `${source}\0${start_us}`, next: start_us, used: 0,
      visualChange: visual_change, visual, content, evidence: content ? shotEvidence(content) : emptyEvidence,
      fingerprints: shotFingerprints(content), intensity: undefined as number | undefined,
      previousSimilarity: previous_similarity, narrativeStart: start_us,
    })));
  const excludedBySource = new Map<string, NonNullable<StudioDirection['excluded']>>();
  for (const range of options?.direction.excluded ?? []) {
    const key = normalizeMediaPath(range.source);
    const ranges = excludedBySource.get(key);
    if (ranges) ranges.push(range);
    else excludedBySource.set(key, [range]);
  }
  const excluded = (shot: typeof allShots[number]) => excludedBySource.get(normalizeMediaPath(shot.source))?.some((range) =>
    studioRangeOverlaps(range, { source: shot.source, start_us: shot.start, end_us: shot.end }));
  const allowed = allShots.filter((shot) => !excluded(shot)
    && (!options?.candidateSources || options.candidateSources.has(normalizeMediaPath(shot.source))));
  if (!allowed.length && allShots.length) throw new Error('allExcluded');
  const shots = allowed.filter(({ content }) => !content?.artifact);
  if (!shots.length && allowed.length) throw new Error('allArtifacts');
  const minimumRate = options?.direction.replacementRates?.min ?? 0.9;
  const maxFrames = (shot: typeof shots[number]) =>
    durationSecondsToFrames((shot.end - shot.start) / (options ? minimumRate * 1e6 : 1e6), fps);
  const max = shots.reduce((frames, shot) => Math.max(frames, maxFrames(shot)), 0);
  if (max < min) throw new Error('Les plans sélectionnés sont trop courts.');

  const scores = normalizedMatches(relevance);
  const knownTags = new Set<string>();
  const knownNames = new Set<string>();
  for (const { evidence } of shots) {
    for (const tag of evidence.tags.keys()) knownTags.add(tag);
    for (const name of evidence.names) knownNames.add(name);
  }
  const names = [...knownNames].sort((a, b) => b.length - a.length);
  const lead = options?.direction.story?.lead;
  const leadTag = lead && wdCriterion(lead, knownTags, names);
  const chronology = options?.direction.story?.chronology;
  const storyEvents = options?.direction.story?.events ?? [];
  type Criterion = { semantic: Map<string, number>; wd: ReturnType<typeof wdCriterion> };
  const queries = new Map<string, Criterion>();
  const resolveQuery = async (text: string) => {
    let result = queries.get(text);
    if (result) queries.delete(text);
    else {
      const wd = wdCriterion(text, knownTags, names);
      const matches = options?.matches?.get(text) ?? await options?.query?.(text) ?? [];
      signal.throwIfAborted();
      result = { wd, semantic: normalizedMatches(matches) };
      if (queries.size >= 12) queries.delete(queries.keys().next().value!);
    }
    queries.set(text, result);
    return result;
  };
  const passages = options ? studioSections(analysis, fps) : [];
  const existing = options?.existing;
  const target = options?.target;
  if ((existing && (existing.fps !== fps || existing.frames !== end || existing.music !== music || !studioPlanIsContiguous(existing))) || (target && !existing)) {
    throw new Error('differentMusic');
  }
  const targetSection = target?.kind === 'section' ? passages.find(({ id }) => id === target.id) : undefined;
  const targetCut = target?.kind === 'cut' ? existing?.cuts.find(({ startFrame }) => startFrame === target.start) : undefined;
  const targetScene = targetCut && allShots.find(({ source, start, end }) => source === targetCut.source
    && start <= targetCut.sourceInUs && end > targetCut.sourceInUs);
  if (target?.kind === 'cut' && !targetCut || target?.kind === 'section' && !targetSection) throw new Error('missingCut');
  if (targetCut?.locked) throw new Error('lockedCut');
  const recentlyOffered = new Set((options?.recentAlternatives ?? []).flatMap(({ source, sourceInUs }) => {
    const scene = shots.find((shot) => shot.source === source && shot.start <= sourceInUs && sourceInUs < shot.end);
    return scene ? [scene] : [];
  }));
  const fixed = (existing?.cuts ?? []).filter((cut) => cut.locked || (target?.kind === 'cut' && cut !== targetCut)
    || (targetSection && (cut.startFrame < targetSection.start || cut.startFrame + cut.frames > targetSection.end)));
  if (targetSection && fixed.length === existing?.cuts.length) throw new Error('noEditableCuts');
  const shotsBySource = new Map<string, typeof shots>();
  for (const shot of allShots) {
    const sameSource = shotsBySource.get(shot.source);
    if (sameSource) sameSource.push(shot);
    else shotsBySource.set(shot.source, [shot]);
  }
  const reservations = new Map<string, { start: number; end: number }[]>();
  type Shot = typeof shots[number];
  const fixedShots = new Map<number, Shot>();
  for (const cut of fixed) {
    const end = cut.sourceInUs + sourceWindowUs(cut.frames, fps, cut.playbackRate);
    const source = shotsBySource.get(cut.source)?.find((shot) => shot.start <= cut.sourceInUs && shot.end >= end);
    if (!source) throw new Error('sourceChanged');
    if (excluded(source)) throw new Error('excludedFixed');
    fixedShots.set(cut.startFrame, source);
    const windows = reservations.get(cut.source) ?? [];
    windows.push({ start: cut.sourceInUs, end });
    reservations.set(cut.source, windows);
  }
  for (const [source, windows] of reservations) {
    const merged: typeof windows = [];
    for (const window of windows.sort((a, b) => a.start - b.start)) {
      const last = merged[merged.length - 1];
      if (last && last.end >= window.start) last.end = Math.max(last.end, window.end);
      else merged.push(window);
    }
    reservations.set(source, merged);
  }
  const fixedScenes = new Set(fixedShots.values());
  const availableStart = (source: string, start: number, length: number) => {
    const windows = reservations.get(source);
    if (!windows) return start;
    let left = 0;
    let right = windows.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (windows[mid]!.end <= start) left = mid + 1;
      else right = mid;
    }
    for (let i = left; i < windows.length; i++) {
      const window = windows[i]!;
      if (start + length <= window.start) break;
      if (start < window.end) start = window.end;
    }
    return start;
  };

  const levels = analysis.intensity.filter((sample) => Number.isFinite(sample.rms) && Number.isFinite(sample.time_seconds));
  const sortedLevels = levels.map(({ rms }) => rms).sort((a, b) => a - b);
  const quiet = sortedLevels[Math.floor(sortedLevels.length * 0.33)] ?? 0;
  const loud = sortedLevels[Math.floor(sortedLevels.length * 0.67)] ?? 0;
  const visualLevels = shots.flatMap(({ visualChange }) => visualChange === undefined ? [] : [visualChange]).sort((a, b) => a - b);
  const visualQuiet = visualLevels[Math.floor(visualLevels.length * 0.2)] ?? 0;
  const visualLoud = visualLevels[Math.floor(visualLevels.length * 0.8)] ?? 0;
  const enrichedLevels = shots.flatMap(({ visual }) => visual?.intensity == null ? [] : [visual.intensity]).sort((a, b) => a - b);
  const enrichedQuiet = enrichedLevels[Math.floor(enrichedLevels.length * 0.2)] ?? 0;
  const enrichedLoud = enrichedLevels[Math.floor(enrichedLevels.length * 0.8)] ?? 0;
  const sourceOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
  const episodes = sources.map(({ source }) => {
    const separator = Math.max(source.lastIndexOf('/'), source.lastIndexOf('\\'));
    const name = source.slice(separator + 1);
    const stem = /^(.*?)(?:ep(?:isode)?[ ._-]*|[ ._-]+)(\d{1,4})(?=[ ._\[-]|$)/i.exec(name);
    return { source, series: stem?.[1] && `${source.slice(0, separator + 1)}${stem[1].toLowerCase()}`, name };
  }).sort((a, b) => sourceOrder.compare(a.name, b.name));
  const episodeOrder = new Map(episodes.map(({ source, series }, order) => [source, { series, order }]));
  const unit = (value: number, low: number, high: number) => Math.max(0, Math.min(1, (value - low) / (high - low)));
  for (const shot of allShots) {
    if (shot.visual?.intensity != null) {
      const spread = Math.max(0.25, enrichedLoud - enrichedQuiet);
      const center = (enrichedLoud + enrichedQuiet) / 2;
      shot.intensity = unit(shot.visual.intensity, center - spread / 2, center + spread / 2);
    } else if (shot.visualChange !== undefined && visualLoud > visualQuiet) {
      shot.intensity = unit(shot.visualChange, visualQuiet, visualLoud);
    }
  }
  const accentRadius = projectFramesToSeconds(1, fps) <= 0.07 ? Math.floor(0.07 / projectFramesToSeconds(1, fps)) : 0;
  type Choice = { cut: MontageCut; shot: Shot; fresh: boolean; intensity: number; heldEnd: number; baseRank: number };
  type Slot = { start: number; frames: number; intensity: number; phrase: boolean; positive: string[]; negative: string[];
    rank: (shot: Shot, index: number, criteria: Criterion[], negatives: Criterion[]) => number;
    fixed?: Choice; accent?: number };
  const slots: Slot[] = [];
  const maxByExclusions = new Map<string, number>();
  let start = 0;
  let cursor = 0;
  let level = 0;
  let accent = 0;
  let fixedIndex = 0;
  let sectionIndex = 0;
  while (start < end) {
    if (slots.length % 8 === 0) {
      progress(0.2 * start / end);
      await checkpoint();
    }
    if (slots.length >= 2000) throw new Error('La proposition dépasse 2 000 plans.');
    const reserved = fixed[fixedIndex];
    if (reserved?.startFrame === start) {
      const shot = fixedShots.get(reserved.startFrame)!;
      const intensity = shot.intensity ?? 0.5;
      slots.push({ start, frames: reserved.frames, intensity, phrase: false, positive: [], negative: [], rank: () => 0,
        fixed: { cut: reserved, shot, fresh: true, intensity, baseRank: 0,
          heldEnd: reserved.sourceInUs + sourceWindowUs(reserved.frames, fps, reserved.playbackRate) } });
      start += reserved.frames;
      fixedIndex++;
      continue;
    }
    while ((passages[sectionIndex]?.end ?? Infinity) <= start) sectionIndex++;
    const section = passages[sectionIndex];
    const sectionEnd = Math.min(end, section?.end ?? end, reserved?.startFrame ?? end);
    const minimum = Math.min(min, sectionEnd - start);
    const seconds = projectFramesToSeconds(start, fps);
    while ((levels[level + 1]?.time_seconds ?? Infinity) <= seconds) level++;
    const rms = levels[level]?.rms ?? quiet;
    const energetic = loud > quiet && rms >= loud;
    const passage = options ? undefined : analysis.sections?.find((section) => seconds >= section.start_seconds && seconds < section.end_seconds);
    const kind = section?.kind === 'unknown' ? 'verse' : section?.kind ?? passage?.kind ?? 'verse';
    const naturallyFast = kind === 'drop' || kind === 'chorus' || energetic;
    const naturallySlow = kind === 'intro' || kind === 'outro' || kind === 'bridge' || (loud > quiet && rms <= quiet);
    const buildProgress = kind === 'build' ? section ? (start - section.start) / (section.end - section.start)
      : passage ? (seconds - passage.start_seconds) / (passage.end_seconds - passage.start_seconds) : 0 : 0;
    const automatic = kind === 'build' ? (buildProgress < 0.5 ? 4 : buildProgress < 0.8 ? 2 : 1)
      : naturallyFast ? 2 : naturallySlow ? 8 : 4;
    const direction = options ? resolveStudioIntent(options.direction, section?.id) : undefined;
    const localPace = options ? direction?.pace ?? 'auto' : pace;
    const count = typeof localPace === 'number' ? Math.max(1, Math.min(12, Math.round(automatic * 2 ** ((50 - localPace) / 50))))
      : localPace === 'calm' ? 8 : localPace === 'dynamic' ? 4 : localPace === 'fast' ? 2 : automatic;
    const { positive, negative } = options
      ? studioQueries(direction ?? {}, options.direction.globalAvoid, options.cutDescription)
      : { positive: [], negative: [] };
    if (!targetCut && section && !options?.cutDescription) {
      for (const { description } of storyEvents.filter((entry) => entry.section === section.id).slice(0, 2)) {
        if (!positive.includes(description)) positive.push(description);
      }
    }
    const exactTags = [...new Set(negative.flatMap((text) => exactWdExclusions(text, knownTags)))].sort();
    const excludedByTag = (shot: Shot) => exactTags.some((tag) => (shot.evidence.tags.get(tag) ?? 0) >= 0.75);
    let longestAllowed = max;
    if (exactTags.length) {
      const key = JSON.stringify(exactTags);
      longestAllowed = maxByExclusions.get(key) ?? shots.reduce((length, shot) => excludedByTag(shot)
        ? length : Math.max(length, maxFrames(shot)), 0);
      maxByExclusions.set(key, longestAllowed);
      if (!longestAllowed && !targetCut) throw new Error('allExcluded');
    }
    while ((markers[cursor] ?? Infinity) < start + minimum) cursor++;
    const latest = start + Math.min(longestAllowed, secondsToFrames(8, fps));
    let boundary = targetCut ? start + targetCut.frames : sectionEnd <= latest && (markers[cursor + count - 1] ?? sectionEnd) >= sectionEnd - minimum ? sectionEnd : undefined;
    if (boundary === undefined) {
      let phraseBoundary: number | undefined;
      for (let i = cursor; i < markers.length && i < cursor + count; i++) {
        const marker = markers[i]!;
        if (marker > latest || sectionEnd - marker < minimum) break;
        if (drops.has(marker)) { boundary = marker; break; }
        if (count >= 4 && i >= cursor + count - 2 && downbeats.has(marker)) phraseBoundary = marker;
        boundary = marker;
      }
      if (boundary !== undefined && !drops.has(boundary)) boundary = phraseBoundary ?? boundary;
    }
    if (boundary === undefined && options && sectionEnd <= latest) boundary = sectionEnd;
    if (boundary === undefined) throw new Error('Les plans ne couvrent pas les intervalles musicaux. Ajoutez des sources plus longues.');
    while ((accents[accent] ?? Infinity) < boundary - accentRadius) accent++;
    const impact = accents[accent];
    const accentFrame = !targetCut && (energetic || kind === 'drop') && boundary !== sectionEnd && !drops.has(boundary)
      && impact !== undefined && impact !== boundary && impact <= boundary + accentRadius
      && impact >= start + minimum && impact <= latest && sectionEnd - impact >= minimum ? impact : undefined;

    const frames = boundary - start;
    const musicalIntensity = loud > quiet ? unit(rms, quiet, loud)
      : kind === 'intro' || kind === 'outro' ? 0.25 : kind === 'drop' ? 0.75 : 0.5;
    const progression = direction?.progression;
    const localProgression = section && options?.direction.sections[section.id]?.mode === 'custom';
    const from = localProgression ? section.start : 0;
    const to = localProgression ? section.end : end;
    const position = (start + frames / 2 - from) / (to - from);
    const sweep = progression === 'fall' ? 1 - position : position;
    const desiredIntensity = direction?.intensity !== undefined
      ? Math.max(0, Math.min(1, direction.intensity / 100 + (progression ? (sweep - 0.5) * 0.5 : 0)))
      : progression ? sweep : musicalIntensity;
    const slotStart = start;
    slots.push({
      start, frames, intensity: desiredIntensity,
      phrase: start > 0 && (drops.has(start) || section?.start === start),
      accent: accentFrame,
      positive, negative,
      rank: (shot, index, criteria, negatives) => {
        if (excludedByTag(shot)) return Infinity;
        let fit = 0;
        let weakest = 1;
        for (const { wd, semantic } of criteria) {
          const similarity = semantic.get(shot.key) ?? (semantic.size ? 0.25 : 0.5);
          const confirmed = wd && shot.evidence.tags.has(wd);
          // A supported tag confirms the named subject or feature. SigLIP still
          // ranks the context within each evidence band.
          const value = wd ? confirmed ? 0.55 + 0.45 * similarity : 0.55 * similarity : similarity;
          fit += value;
          weakest = Math.min(weakest, value);
        }
        let avoid = 0;
        for (const { semantic } of negatives) {
          if (semantic.size) avoid = Math.max(avoid, semantic.get(shot.key) ?? 0.25);
        }
        const mismatch = criteria.length ? 0.75 * (1 - fit / criteria.length) + 0.25 * (1 - weakest) : 0;
        const motion = shot.visual?.intensity == null ? 0
          : (direction?.intensity === undefined ? 0.45 : 0.12) * (1 - motionFit(kind, shot.visual));
        const intensityFit = shot.intensity !== undefined && (shot.visual?.intensity != null || loud > quiet
          || direction?.intensity !== undefined || progression) ? Math.abs(shot.intensity - desiredIntensity) : 0.5;
        const energy = shot.visual?.intensity == null ? 1.25 * intensityFit
          : 1.5 * intensityFit + 2 * Math.max(0, intensityFit - 0.45);
        return mismatch * 5 + avoid * 4 + energy + motion
          - (leadTag && (kind === 'intro' || kind === 'outro') && shot.evidence.tags.has(leadTag) ? 0.55 : 0)
          + (shot.evidence.violent && desiredIntensity < 0.3 ? 0.8 : 0)
          + (options?.variant ? seededPreference(index, slotStart, options.variant) * 1.25 : 0);
      },
    });
    start = boundary;
  }

  const shotsByTime = new Map([...shotsBySource].map(([source, scenes]) => [source, scenes.sort((a, b) => a.start - b.start)]));
  for (const linked of shotsByTime.values()) {
    let first = 0;
    for (let index = 1; index < linked.length; index++) {
      const current = linked[index]!;
      const previous = linked[index - 1]!;
      if (current.content?.artifact || previous.content?.artifact || index - first >= 6
        || current.end - linked[first]!.start > 30_000_000 || !linksNarrativeEvent(previous, current)) {
        first = index;
      }
      current.narrativeStart = linked[first]!.start;
    }
  }
  const orderInSource = new Map([...shotsByTime.values()].flatMap((scenes) => scenes.map((shot, index) => [shot, index] as const)));
  const shotIndex = new Map(shots.map((shot, index) => [shot, index]));
  const goesBackward = (left: Choice, right: Choice) => {
    if (left.shot.source === right.shot.source) return right.cut.sourceInUs < left.cut.sourceInUs;
    const first = episodeOrder.get(left.shot.source);
    const next = episodeOrder.get(right.shot.source);
    return Boolean(first?.series && first.series === next?.series && next.order < first.order);
  };
  const join = (left: Choice, right: Choice, phrase: boolean) => {
    const gap = right.cut.sourceInUs - left.cut.sourceInUs - sourceWindowUs(left.cut.frames, fps, left.cut.playbackRate);
    let history = 0;
    if (left.shot === right.shot) {
      history = 1.15;
    } else if (left.shot.source === right.shot.source) {
      history = chronology === 'free' ? 0 : gap < 0 ? 2.25 : gap <= 15_000_000 ? -1.0 * (1 - gap / 20_000_000) : 0.3;
      if (left.shot.narrativeStart === right.shot.narrativeStart && Math.abs(gap) <= 7_000_000) history -= 0.85;
    } else {
      const first = episodeOrder.get(left.shot.source);
      const next = episodeOrder.get(right.shot.source);
      if (chronology !== 'free' && first?.series && first.series === next?.series) history = next.order < first.order ? 0.8 : -0.15;
    }
    return history * (phrase ? 0.6 : 1) + (chronology === 'source' && goesBackward(left, right) ? 20 : 0)
      + transitionCost(left.shot, right.shot, right.intensity - left.intensity, phrase);
  };

  const chosen: Choice[] = [];
  let previous: Choice | undefined;
  let reused = 0;
  let excludedByTags = false;
  const choose = (slot: Slot, required: number, shot: Shot, prior: Choice[], rankShot: (shot: Shot, index: number) => number) => {
    const index = shotIndex.get(shot);
    if (index === undefined || shot === targetScene) return;
    const rate = options ? fitShotRate(required, shot.end - shot.start, minimumRate) : (shot.end - shot.start >= required ? 1 : undefined);
    if (rate === undefined) return;
    const length = rate === 1 ? required : sourceWindowUs(slot.frames, fps, rate);
    const rank = rankShot(shot, index);
    if (!Number.isFinite(rank)) { excludedByTags = true; return; }
    let seen = 0;
    let next = shot.next;
    for (const entry of prior) {
      if (entry.shot !== shot) continue;
      seen++;
      next = Math.max(next, entry.heldEnd);
    }
    const available = availableStart(shot.source, next, length);
    const fresh = available + length <= shot.end;
    const sourceInUs = fresh ? available : availableStart(shot.source, shot.start, length);
    if (sourceInUs + length > shot.end || targetCut?.source === shot.source && targetCut.sourceInUs === sourceInUs) return;
    const cut = { source: shot.source, sourceInUs, startFrame: slot.start, frames: slot.frames,
      ...(rate !== 1 ? { playbackRate: rate } : {}) };
    const snapFrames = (slot.accent ?? 0) - slot.start;
    const snapLength = snapFrames > slot.frames ? sourceWindowUs(snapFrames, fps, rate) : length;
    const heldEnd = fresh && snapLength > length && sourceInUs + snapLength <= shot.end
      && availableStart(shot.source, sourceInUs, snapLength) === sourceInUs ? sourceInUs + snapLength : sourceInUs + length;
    const baseRank = rank + Math.abs(1 - rate) * 36;
    return { choice: { shot, cut, fresh, intensity: slot.intensity, heldEnd, baseRank },
      rank: baseRank + (shot.used + seen + Number(fixedScenes.has(shot))) * 4 + (fresh ? 0 : 1000)
        + (recentlyOffered.has(shot) ? 2 : 0) };
  };

  const reviewChoices = new Map<number, Choice[]>();
  // Keep the search bounded while comparing across musical phrase boundaries.
  for (let cursor = 0; cursor < slots.length;) {
    signal.throwIfAborted();
    const current = slots[cursor]!;
    if (current.fixed) {
      chosen.push(current.fixed);
      previous = current.fixed;
      cursor++;
      continue;
    }
    progress(0.2 + 0.8 * (current.start / end));
    let stop = cursor + 1;
    while (stop < Math.min(slots.length, cursor + 8) && !slots[stop]!.fixed) stop++;
    type Sequence = { choices: Choice[]; score: number };
    let beam: Sequence[] = [{ choices: [], score: 0 }];
    for (let position = cursor; position < stop; position++) {
      await checkpoint();
      const slot = slots[position]!;
      const required = sourceWindowUs(slot.frames, fps);
      const anchor = slots[position + 1]?.fixed;
      const positives: Criterion[] = [];
      const negatives: Criterion[] = [];
      for (const text of slot.positive) positives.push(await resolveQuery(text));
      for (const text of slot.negative) negatives.push(await resolveQuery(text));
      if (!positives.length && scores.size) positives.push({ semantic: scores, wd: undefined });
      const criteria = positives.filter(({ wd, semantic }) => wd || semantic.size > 0);
      const rankShot = (shot: Shot, index: number) => slot.rank(shot, index, criteria, negatives);
      type Ranked = NonNullable<ReturnType<typeof choose>>;
      const shortlist: { shot: Shot; rank: number; candidate: Ranked }[] = [];
      const bySource = new Map<string, { shot: Shot; rank: number }>();
      let ordered: { shot: Shot; rank: number } | undefined;
      excludedByTags = false;
      for (const [index, shot] of shots.entries()) {
        if (index > 0 && index % 4096 === 0) await checkpoint();
        const candidate = choose(slot, required, shot, [], rankShot);
        if (!candidate) continue;
        if (targetCut && candidate.rank < (bySource.get(shot.source)?.rank ?? Infinity)) {
          bySource.set(shot.source, { shot, rank: candidate.rank });
        }
        if (targetCut && chronology === 'source' && candidate.rank < (ordered?.rank ?? Infinity)
          && (!previous || !goesBackward(previous, candidate.choice)) && (!anchor || !goesBackward(candidate.choice, anchor))) {
          ordered = { shot, rank: candidate.rank };
        }
        if (shortlist.length >= 24 && candidate.rank >= shortlist[shortlist.length - 1]!.rank) continue;
        // Insert after equal scores to preserve deterministic source order.
        let at = shortlist.length;
        while (at && shortlist[at - 1]!.rank > candidate.rank) at--;
        shortlist.splice(at, 0, { shot, rank: candidate.rank, candidate });
        if (shortlist.length > 24) shortlist.pop();
      }
      const sourceChoices = [...bySource.values()].sort((a, b) => a.rank - b.rank).slice(0, 12);
      if (options && !targetCut) {
        reviewChoices.set(slot.start, shortlist.slice(0, 12).map(({ candidate }) => candidate.choice));
      }
      // Only a previous use of this exact shot changes its available window.
      // The score and the reserved regions are fixed for the duration of a slot.
      const ranked = new Map(shortlist.map(({ shot, candidate }) => [shot, candidate]));
      const recent = chosen.slice(-10);
      if (anchor) recent.push(anchor);
      const common = [...shortlist, ...sourceChoices].map(({ shot }) => shot);
      const weight = 0.86 ** (position - cursor);
      const continuations = beam.flatMap((sequence) => {
        const last = sequence.choices[sequence.choices.length - 1] ?? previous;
        const candidates = new Set(common);
        if (ordered) candidates.add(ordered.shot);
        for (const neighbor of [last, anchor]) {
          if (!neighbor) continue;
          const linked = shotsByTime.get(neighbor.shot.source)!;
          const order = orderInSource.get(neighbor.shot)!;
          for (const shot of linked.slice(Math.max(0, order - 3), order + 5)) candidates.add(shot);
        }
        return [...candidates].flatMap((shot) => {
          const cached = ranked.get(shot);
          const candidate = cached && !sequence.choices.some((entry) => entry.shot === shot)
            ? cached : choose(slot, required, shot, sequence.choices, rankShot);
          if (!candidate) return [];
          const { choice } = candidate;
          const joins = (last ? join(last, choice, slot.phrase) : 0) + (anchor ? join(choice, anchor, false) : 0);
          const matches = ({ shot: other }: Choice) => shot !== other && nearDuplicate(shot.fingerprints, other.fingerprints);
          const repeats = shot.fingerprints.length && (recent.some(matches) || sequence.choices.some(matches));
          return [{ choices: [...sequence.choices, choice], score: sequence.score + weight * (candidate.rank + joins + (repeats ? 6 : 0)) }];
        });
      }).sort((a, b) => a.score - b.score);
      if (!continuations.length) throw new Error(targetCut ? 'noAlternatives' : excludedByTags ? 'allExcluded' : 'Aucun plan ne couvre cet intervalle.');
      if (options?.alternatives && targetCut) {
        const offered: Choice[] = [];
        for (const { choices: [choice] } of continuations) {
          if (!choice || offered.some(({ shot }) => shot === choice.shot
            || nearDuplicate(shot.fingerprints, choice.shot.fingerprints))) continue;
          offered.push(choice);
        }
        const diverse = offered.filter(({ shot }, index) => offered.findIndex((entry) => entry.shot.source === shot.source) === index);
        const selected = [...diverse, ...offered.filter((choice) => !diverse.includes(choice))].slice(0, 8);
        options.alternatives(selected.map(({ cut: { source, sourceInUs, playbackRate } }) =>
          ({ source, sourceInUs, ...(playbackRate ? { playbackRate } : {}) })));
      }
      const distinctEnds = new Map<Shot, number>();
      beam = continuations.filter(({ choices }) => {
        const shot = choices[choices.length - 1]!.shot;
        const count = distinctEnds.get(shot) ?? 0;
        distinctEnds.set(shot, count + 1);
        return count < 2;
      }).slice(0, 8);
    }
    for (const choice of beam[0]!.choices) {
      const { shot, fresh, heldEnd } = choice;
      if (fresh) shot.next = heldEnd;
      else reused++;
      shot.used++;
      chosen.push(choice);
      previous = choice;
    }
    cursor = stop;
  }

  // Review both sides of each troublesome cut after the full order is known.
  // Keep a small correction budget and preserve the music grid and fixed cuts.
  if (reviewChoices.size) {
    const costAt = (index: number, entry: Choice) => {
      const before = chosen[index - 1];
      const after = chosen[index + 1];
      const repeated = chosen.slice(Math.max(0, index - 8), index + 9).some((other) =>
        other !== chosen[index] && (other.shot === entry.shot || nearDuplicate(entry.shot.fingerprints, other.shot.fingerprints)));
      return (before ? join(before, entry, slots[index]!.phrase) : 0)
        + (after ? join(entry, after, slots[index + 1]!.phrase) : 0) + (repeated ? 3 : 0);
    };
    const flagged = chosen.flatMap((choice, index) => {
      if (!reviewChoices.has(choice.cut.startFrame)) return [];
      const cost = costAt(index, choice);
      return cost >= 1.8 ? [{ index, cost }] : [];
    }).sort((a, b) => b.cost - a.cost).slice(0, 12);
    let corrections = 0;
    for (const { index } of flagged) {
      signal.throwIfAborted();
      const current = chosen[index]!;
      let best = current;
      let bestCost = costAt(index, current) + current.baseRank - 0.8;
      for (const candidate of reviewChoices.get(current.cut.startFrame) ?? []) {
        if (candidate.shot === current.shot || !candidate.fresh || candidate.baseRank > current.baseRank + 0.75
          || chosen.some((other) => other !== current && other.cut.source === candidate.cut.source
            && candidate.cut.sourceInUs < other.heldEnd && other.cut.sourceInUs < candidate.heldEnd)) continue;
        const cost = costAt(index, candidate) + candidate.baseRank;
        if (cost < bestCost) { best = candidate; bestCost = cost; }
      }
      if (best !== current) {
        chosen[index] = best;
        if (!current.fresh) reused--;
        if (++corrections >= 3) break;
      }
    }
  }

  // Snap accents once the running order is known. A snap may extend a source
  // window only if the extra frames fit without touching another excerpt.
  const usedBySource = new Map<string, Choice[]>();
  for (const choice of chosen) {
    const list = usedBySource.get(choice.cut.source) ?? [];
    list.push(choice);
    usedBySource.set(choice.cut.source, list);
  }
  for (let index = 0; index + 1 < chosen.length; index++) {
    const impact = slots[index]!.accent;
    if (impact === undefined || slots[index + 1]!.fixed) continue;
    const left = chosen[index]!;
    const right = chosen[index + 1]!;
    const delta = impact - right.cut.startFrame;
    const extend = delta > 0 ? left : right;
    const shorten = delta > 0 ? right : left;
    const shift = Math.abs(delta);
    if (!shift || shorten.cut.frames - shift < Math.min(min, slots[delta > 0 ? index + 1 : index]!.frames)) continue;
    const from = extend.cut.sourceInUs + sourceWindowUs(extend.cut.frames, fps, extend.cut.playbackRate);
    const to = extend.cut.sourceInUs + sourceWindowUs(extend.cut.frames + shift, fps, extend.cut.playbackRate);
    if (to > extend.shot.end || usedBySource.get(extend.cut.source)?.some((other) =>
      other !== extend && other.cut.sourceInUs < to && other.cut.sourceInUs + sourceWindowUs(other.cut.frames, fps, other.cut.playbackRate) > from)) continue;
    left.cut.frames += delta;
    right.cut.frames -= delta;
    right.cut.startFrame = impact;
  }
  const cuts = chosen.map(({ cut }) => cut);
  progress(1);
  const plan = { fps, music, frames: end, cuts, reused };
  return existing ? { ...plan, reused: studioReuseCount(plan), musicLabel: existing.musicLabel } : plan;
}
