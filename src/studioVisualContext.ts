import type { ShotContent } from './projectApi';

export const visualWords = (text: string) => text.toLowerCase().normalize('NFD')
  .replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const aliases = new Map(Object.entries({
  combat: 'fighting', bagarre: 'fighting', fight: 'fighting',
  course: 'running', courir: 'running', run: 'running',
  sourire: 'smile', souriant: 'smile', smiling: 'smile',
  pleurs: 'crying', pleurer: 'crying', larmes: 'tears',
  colere: 'angry', anger: 'angry', tristesse: 'sad',
  epee: 'sword', sang: 'blood', violence: 'violence',
}));

const actionTags = new Set(['fighting', 'running', 'walking', 'jumping', 'hug', 'crying', 'dancing', 'sitting', 'sleeping',
  'holding sword', 'aiming', 'punching', 'kicking', 'chasing']);
const emotions = new Map([
  ['smile', 0.25], ['happy', 0.35], ['expressionless', 0.15], ['sad', 0.35], ['crying', 0.6],
  ['angry', 0.8], ['scared', 0.75], ['screaming', 1], ['surprised', 0.65],
]);
const violentTags = new Set(['fighting', 'gore', 'blood splatter', 'violence', 'decapitation']);

export function shotEvidence(content?: ShotContent) {
  const tags = new Map<string, number>();
  const subjects = new Set<string>();
  const names = new Set<string>();
  const actions = new Set<string>();
  let emotion: number | undefined;
  let emotionScore = 0;
  let violent = false;
  for (const tag of content?.tags ?? []) {
    if (tag.category === 9) continue;
    const name = visualWords(tag.name);
    // Keep an isolated but very confident character detection in a changing shot.
    const supported = tag.frames * 2 > content!.samples;
    if (tag.category === 4 ? !supported && tag.score < 0.94 : !supported || tag.score < 0.50) continue;
    tags.set(name, tag.score);
    if (tag.category === 4) {
      subjects.add(name);
      const shortName = visualWords(tag.name.split('(')[0]!);
      if (shortName.length >= 4) names.add(shortName);
      tags.set(shortName, tag.score);
    } else {
      if (actionTags.has(name)) actions.add(name);
      const tone = emotions.get(name);
      if (tone !== undefined && tag.score > emotionScore) { emotion = tone; emotionScore = tag.score; }
      if (violentTags.has(name) && tag.score >= 0.65) violent = true;
    }
  }
  return { tags, subjects, names, actions, emotion, violent };
}

export function wdCriterion(text: string, known: ReadonlySet<string>, names: readonly string[]) {
  const query = visualWords(text);
  const exact = aliases.get(query) ?? query;
  if (known.has(exact)) return exact;
  // A full character name can anchor a longer SigLIP prompt. Leave the rest of the prompt to SigLIP.
  return names.find((name) => ` ${query} `.includes(` ${name} `));
}

export function exactWdExclusions(text: string, known: ReadonlySet<string>) {
  return text.toLowerCase().split(/[,;\n]+|\b(?:ni|et|ou|and|or)\b/).flatMap((part) => {
    const words = visualWords(part).replace(/^(?:sans|eviter|pas de|exclure|without|avoid|exclude|no) /, '');
    const tag = aliases.get(words) ?? words;
    return known.has(tag) ? [tag] : [];
  });
}

export function shotFingerprints(content?: ShotContent): [number, number][] {
  return content?.fingerprints?.map((hash) => [parseInt(hash.slice(0, 8), 16), parseInt(hash.slice(8), 16)]) ?? [];
}

function bitCount(bits: number) {
  let count = 0;
  for (; bits !== 0; count++) bits &= bits - 1;
  return count;
}

export function nearDuplicate(first: ReturnType<typeof shotFingerprints>, second: ReturnType<typeof shotFingerprints>) {
  if (!first.length || !second.length) return false;
  const similar = ([high, low]: [number, number], [otherHigh, otherLow]: [number, number], limit: number) =>
    bitCount(high ^ otherHigh) + bitCount(low ^ otherLow) <= limit;
  if (first.length === 1 || second.length === 1) return first.some((hash) => second.some((other) => similar(hash, other, 2)));
  // Match two distinct image positions. A single shared fade, static subtitle
  // or background is common even when the underlying footage is different.
  return first.some((hash, index) => second.some((other, offset) => similar(hash, other, 6)
    && first.some((following, i) => i > index && second.some((next, j) => j > offset && similar(following, next, 6)))));
}

type TransitionShot = {
  intensity?: number;
  visual?: { brightness: number; contrast: number; intensity: number | null; palette?: [string, number, string][] };
  evidence: ReturnType<typeof shotEvidence>;
};

function shareEvidence(first: ReadonlySet<string>, second: ReadonlySet<string>) {
  return first.size > 0 && second.size > 0 ? [...first].some((value) => second.has(value)) : undefined;
}

function paletteOverlap(left: TransitionShot, right: TransitionShot) {
  const first = left.visual?.palette;
  const second = right.visual?.palette;
  if (!first?.length || !second?.length) return undefined;
  return first.slice(0, 3).some(([, share, tone]) =>
    share >= 0.12 && second.slice(0, 3).some(([, otherShare, bucket]) => tone === bucket && otherShare >= 0.12));
}

type NarrativeShot = TransitionShot & { start: number; end: number; previousSimilarity?: number };
export function linksNarrativeEvent(left: NarrativeShot, right: NarrativeShot) {
  const gap = right.start - left.end;
  if (gap < 0 || gap > 2_500_000) return false;
  const characters = shareEvidence(left.evidence.subjects, right.evidence.subjects);
  const actions = shareEvidence(left.evidence.actions, right.evidence.actions);
  const palette = paletteOverlap(left, right);
  const similarity = gap <= 250_000 ? right.previousSimilarity : undefined;
  const intensityBreak = left.intensity !== undefined && right.intensity !== undefined
    && Math.abs(left.intensity - right.intensity) > 0.65;
  // Two sides of a conversation or an action can have different characters
  // and lighting. Several agreeing cues can carry the event over that cut.
  const score = (gap <= 250_000 ? 1 : 0) + (characters === true ? 2 : 0) + (actions ? 1 : 0)
    + (palette === true ? 1 : 0) + (similarity === undefined ? 0 : similarity >= 0.6 ? 2 : similarity < 0.27 ? -1 : 0)
    - Number(intensityBreak);
  return score >= 2;
}

export function transitionCost(left: TransitionShot, right: TransitionShot, musicalChange: number, boundary: boolean) {
  const characters = shareEvidence(left.evidence.subjects, right.evidence.subjects);
  const actions = shareEvidence(left.evidence.actions, right.evidence.actions);
  const drift = left.visual?.intensity == null || right.visual?.intensity == null
    || left.intensity === undefined || right.intensity === undefined ? 0
    : Math.max(0, Math.abs(right.intensity - left.intensity - musicalChange) - 0.22);
  const previousEmotion = left.evidence.emotion;
  const currentEmotion = right.evidence.emotion;
  const emotion = previousEmotion !== undefined && currentEmotion !== undefined
    ? Math.max(0, Math.abs(currentEmotion - previousEmotion - musicalChange) - 0.25) : 0;
  const enteringViolence = right.evidence.violent && !left.evidence.violent && (left.intensity ?? 0.5) <= 0.5;
  const image = left.visual && right.visual
    ? Math.abs(left.visual.brightness - right.visual.brightness) + Math.abs(left.visual.contrast - right.visual.contrast) : 0;
  const palette = paletteOverlap(left, right);
  const continuity = (characters === true ? -0.75 : characters === false ? 0.65 : 0)
    + (actions ? -0.25 : 0) + image * 0.15 + (palette === false ? 0.25 : 0);
  if (boundary) return 0.4 * continuity + 0.55 * drift;
  return continuity + (3.4 * drift + emotion) + (enteringViolence && musicalChange < 0.35 ? 1.65 : 0);
}
