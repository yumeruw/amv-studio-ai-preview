import type { MediaReference, ProjectDocument, ShotAnalysis } from './projectApi';
import { normalizeMediaPath } from './mediaImport.js';
import { frameTimeToProjectFrames, projectFrameTime, secondsToProjectFrames } from './frameRate.js';
import { createTimelineTrack, planMediaInsertion } from './timelineOperations.js';

export type ShotRange = ShotAnalysis['scenes'][number];
export type ShotSelection = { source: string; scene: ShotRange };
export type InsertShots = (path: string, scene: ShotRange, following?: ShotSelection[]) => Promise<void>;

const micros = (value: number) => ({ value, timebase_num: 1, timebase_den: 1_000_000 });

// Validate the whole sequence first. Place it in one free interval or append
// it as a block. Never insert half a selection on either side of an old clip.
export function insertShotSequence(project: ProjectDocument, shots: ShotSelection[], at: number, unavailable: string) {
  const sources = new Map(project.media.map(item => [normalizeMediaPath(item.path), item]));
  const empty = { ...project, timeline: { ...project.timeline, tracks: [] } };
  const fps = project.fps;
  let length = 0;
  let track: ProjectDocument['timeline']['tracks'][number] | undefined;
  const prepared = shots.map(({ source, scene }, index) => {
    const media: MediaReference | undefined = sources.get(normalizeMediaPath(source));
    if (!media || media.media_type !== 'video' || media.missing) throw new Error(unavailable);
    const range = { start: micros(scene.start_us), end: micros(scene.end_us) };
    const placement = planMediaInsertion(index ? empty : project, media, at, true, 'video', undefined, undefined, range);
    if (!index) track = placement.track;
    const offset = length;
    length += placement.durationFrames;
    return { source_in: range.start, offset, duration: projectFrameTime(placement.durationFrames, fps), media_id: media.id };
  });
  if (!prepared.length) throw new Error(unavailable);
  const target = track ? project : createTimelineTrack(project, 'video');
  const destination = track ?? target.timeline.tracks[0]!;
  const requested = secondsToProjectFrames(at, fps);
  let tail = 0;
  let overlap = false;
  for (const clip of destination.clips) {
    const start = frameTimeToProjectFrames(clip.start, fps);
    const end = start + frameTimeToProjectFrames(clip.duration, fps);
    tail = Math.max(tail, end);
    if (start < requested + length && end > requested) overlap = true;
  }
  const clips = prepared.map(({ offset, ...clip }) => ({
    ...clip, id: crypto.randomUUID(), start: projectFrameTime((overlap ? tail : requested) + offset, fps),
  }));
  return { ...target, timeline: { ...target.timeline, tracks: target.timeline.tracks.map(item =>
    item === destination ? { ...item, clips: [...item.clips, ...clips] } : item) } };
}
