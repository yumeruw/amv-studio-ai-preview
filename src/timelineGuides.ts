import type { MusicAnalysis, ProjectDocument, TimelineMarker } from './projectApi';
import { projectFramesToSeconds, secondsToProjectFrames } from './frameRate.js';
import { frameTimeToSeconds } from './timelineOperations.js';

export interface TimelineGuide {
  seconds: number;
  clipId?: string;
  marker?: TimelineMarker;
  strong?: boolean;
}

export type TimelineRhythm = Pick<MusicAnalysis, 'beats_seconds' | 'downbeats_seconds'> & {
  mediaId: string;
  path: string;
};

/** Prefer the selected clip or audio track, otherwise use the longest audio clip. */
export function timelineMusicSource(project: ProjectDocument, clipId: string | null, trackId: string | null) {
  const sources = new Map(project.media.filter((item) => item.media_type === 'audio' && !item.missing)
    .map((item) => [item.id.toLowerCase(), item]));
  let best: ProjectDocument['media'][number] | undefined;
  let priority = -1;
  let longest = 0;
  for (const track of project.timeline.tracks) {
    if (track.kind !== 'audio') continue;
    for (const clip of track.clips) {
      const media = sources.get(clip.media_id.toLowerCase());
      if (!media) continue;
      const rank = clip.id === clipId ? 2 : track.id === trackId ? 1 : 0;
      const duration = frameTimeToSeconds(clip.duration);
      if (rank > priority || (rank === priority && duration > longest)) {
        best = media;
        priority = rank;
        longest = duration;
      }
    }
  }
  return best;
}

function lowerBound<T>(ordered: readonly T[], seconds: number, time: (entry: T) => number) {
  let lo = 0;
  let hi = ordered.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (time(ordered[mid]!) < seconds) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Beat times are in source seconds. Each placement uses a half-open source
 * interval, so a split keeps the beat at the cut exactly once. */
export function timelineGuides(project: ProjectDocument, rhythm: TimelineRhythm | null): TimelineGuide[] {
  const { fps, timeline } = project;
  const guides: TimelineGuide[] = (timeline.markers ?? []).map((marker) => ({
    marker, seconds: projectFramesToSeconds(marker.frame, fps),
  }));
  if (rhythm && project.media.some((media) => media.id === rhythm.mediaId && media.path === rhythm.path && !media.missing)) {
    const times = [...new Set([...rhythm.beats_seconds, ...rhythm.downbeats_seconds])]
      .filter((time) => Number.isFinite(time) && time >= 0).sort((a, b) => a - b);
    const accents = new Set(rhythm.downbeats_seconds);
    for (const track of timeline.tracks) {
      if (track.kind !== 'audio') continue;
      for (const clip of track.clips) {
        if (clip.media_id.toLowerCase() !== rhythm.mediaId.toLowerCase()) continue;
        const start = frameTimeToSeconds(clip.start);
        const offset = frameTimeToSeconds(clip.source_in);
        const rate = clip.playback_rate ?? 1;
        const until = offset + frameTimeToSeconds(clip.duration) * rate;
        for (let i = lowerBound(times, offset - 1e-8, (t) => t); i < times.length; i++) {
          const time = times[i]!;
          if (time >= until - 1e-8) break;
          const frame = secondsToProjectFrames(start + (time - offset) / rate, fps);
          guides.push({ seconds: projectFramesToSeconds(frame, fps), clipId: clip.id, strong: accents.has(time) });
        }
      }
    }
  }
  return guides.sort((a, b) => a.seconds - b.seconds);
}

export function timelineGuidesBetween(guides: readonly TimelineGuide[], from: number, until: number) {
  const start = lowerBound(guides, from, (guide) => guide.seconds);
  const end = lowerBound(guides, until + 1e-9, (guide) => guide.seconds);
  return guides.slice(start, end);
}

/** Don't attach an audio clip to its own beat grid as it moves. */
export function nearestTimelineGuide(guides: readonly TimelineGuide[], time: number, radius: number, excludedClipId?: string) {
  if (!guides.length || !(radius > 0) || !Number.isFinite(time)) return null;
  let target: number | null = null;
  let distance = Infinity;
  for (const guide of timelineGuidesBetween(guides, time - radius, time + radius)) {
    if (excludedClipId && guide.clipId === excludedClipId) continue;
    const delta = Math.abs(time - guide.seconds);
    if (delta < distance) {
      distance = delta;
      target = guide.seconds;
    }
  }
  return target;
}
