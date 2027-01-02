import { projectFrameRate, projectFrameTime } from './frameRate.js';
import type { ClipTransform, FrameTime, ProjectDocument, TimelineClip } from './projectApi';
import { validateTimelineDocument } from './timelineEditorAdapter.js';

export const neutralTransform: ClipTransform = { x: 0, y: 0, zoom: 100, rotation: 0, opacity: 100 };
export const transformBounds = {
  x: [-100, 100], y: [-100, 100], zoom: [10, 400], rotation: [-180, 180], opacity: [0, 100],
} as const;
const fields = Object.keys(neutralTransform) as (keyof ClipTransform)[];
const seconds = (t: FrameTime) => t.value * t.timebase_num / t.timebase_den;
export const clipStart = (clip: TimelineClip) => seconds(clip.start);
export const clipContains = (clip: TimelineClip, time: number) =>
  time >= seconds(clip.start) && time < seconds(clip.start) + seconds(clip.duration);

export function transformStyle(view: ClipTransform | undefined, hidden: boolean) {
  return {
    transform: view ? `translate(${view.x}%, ${view.y}%) rotate(${view.rotation}deg) scale(${view.zoom / 100})` : undefined,
    opacity: hidden ? 0 : view ? view.opacity / 100 : undefined,
  };
}

export function fillZoom(sourceRatio: number, canvasRatio: number) {
  return Math.min(400, Math.ceil(100 * Math.max(sourceRatio / canvasRatio, canvasRatio / sourceRatio) - 1e-8));
}

export function inspectClip(project: ProjectDocument, id: string) {
  for (const track of project.timeline.tracks) {
    if (track.kind !== 'video') continue;
    const clip = track.clips.find(item => item.id === id);
    if (!clip) continue;
    const media = project.media.find(item => item.id.toLowerCase() === clip.media_id.toLowerCase());
    if (media) return { clip, track, media };
  }
  return undefined;
}

type Change = { transform: ClipTransform } | { speed: number };
type Result = { project: ProjectDocument } | { error: 'locked' | 'overlap' | 'tooShort' | 'invalid' };

export function editClip(project: ProjectDocument, id: string, change: Change): Result {
  const found = inspectClip(project, id);
  if (!found) return { error: 'invalid' };
  const { track, clip, media } = found;
  if (track.locked) return { error: 'locked' };
  const updated = { ...clip };
  if ('transform' in change) {
    const { transform } = change;
    if (!fields.every(key => transform[key] >= transformBounds[key][0] && transform[key] <= transformBounds[key][1])) {
      return { error: 'invalid' };
    }
    if (fields.every(key => transform[key] === (clip.transform ?? neutralTransform)[key])) return { project };
    if (fields.every(key => transform[key] === neutralTransform[key])) delete updated.transform;
    else updated.transform = transform;
  } else {
    const rate = change.speed;
    if (media.media_type !== 'video' || !(rate >= 0.25 && rate <= 4)) return { error: 'invalid' };
    if (rate === (clip.playback_rate ?? 1)) return { project };
    const length = seconds(clip.duration) * (clip.playback_rate ?? 1) / rate;
    const { numerator, denominator } = projectFrameRate(project.fps);
    const frames = length * numerator / denominator;
    if (frames < 1 - 1e-8) return { error: 'tooShort' };
    const start = seconds(clip.start);
    if (track.clips.some(other => other !== clip && seconds(other.start) > start && seconds(other.start) < start + length - 1e-9)) {
      return { error: 'overlap' };
    }
    // Keep source in/out across speed changes, even for an end between project frames.
    updated.duration = Math.abs(frames - Math.round(frames)) < 1e-8
      ? projectFrameTime(Math.round(frames), project.fps)
      : { value: Math.floor(length * 1e9), timebase_num: 1, timebase_den: 1e9 };
    if (rate === 1) delete updated.playback_rate;
    else updated.playback_rate = rate;
  }
  const tracks = project.timeline.tracks.map(item => item === track
    ? { ...track, clips: track.clips.map(c => c === clip ? updated : c) } : item);
  const next = { ...project, timeline: { ...project.timeline, tracks } };
  return validateTimelineDocument(next, project).valid ? { project: next } : { error: 'invalid' };
}

// Drag feedback stays local to the monitor. Publish one history entry on release.
export function createTransformPreview() {
  let value: { clip: TimelineClip; transform: ClipTransform } | undefined;
  const listeners = new Set<() => void>();
  return {
    read: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    write: (next?: typeof value) => {
      value = next;
      listeners.forEach(listener => listener());
    },
  };
}

export type TransformPreview = ReturnType<typeof createTransformPreview>;
