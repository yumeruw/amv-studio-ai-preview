import { useEffect, useMemo, useRef, useState } from 'react';
import { projectFrameRate } from './frameRate.js';
import { refreshProjectMedia, type FrameTime, type MediaReference, type ProjectDocument } from './projectApi';
import { trackAudioIsAudible } from './timelinePlayback';

export type ExportPosition = { time: number; clipId: string };
const seconds = (t: FrameTime) => t.value * t.timebase_num / t.timebase_den;

/** Match the renderer's first_frame_at and ExportScope, including stills on video tracks. */
export function reviewExport(project: ProjectDocument, fps: number, duration: number, audio: boolean, trim: boolean, editable = false) {
  const { numerator, denominator } = projectFrameRate(fps);
  const firstFrame = (t: number) => Math.ceil(t * numerator / denominator - 1e-8);
  const frameTime = (n: number) => n * denominator / numerator;
  const { tracks } = project.timeline;
  const stills = new Set(project.media.filter(item => item.media_type === 'image').map(item => item.id.toLowerCase()));
  const visible = new Set<string>();
  const pictures: { start: number; end: number; until: number; clipId: string }[] = [];
  for (const track of tracks) {
    if (track.kind !== 'video') continue;
    for (const clip of track.clips) {
      if (clip.transform?.opacity === 0) continue;
      const time = seconds(clip.start);
      const until = time + seconds(clip.duration);
      const start = firstFrame(time);
      const end = firstFrame(until);
      if (end > start) {
        visible.add(clip.id);
        pictures.push({ start, end, until, clipId: clip.id });
      }
    }
  }
  pictures.sort((a, b) => a.start - b.start);
  let firstGap: (ExportPosition & { end: number }) | undefined;
  let gaps = 0;
  let lastFrame = 0;
  let lastPicture: ExportPosition | undefined;
  for (const picture of pictures) {
    if (picture.start > lastFrame) {
      gaps++;
      firstGap ??= { time: frameTime(lastFrame), end: frameTime(picture.start), clipId: picture.clipId };
    }
    lastFrame = Math.max(lastFrame, picture.end);
    if (!lastPicture || picture.until > lastPicture.time) lastPicture = { time: picture.until, clipId: picture.clipId };
  }
  const tail = firstFrame(duration) > lastFrame ? lastPicture : undefined;
  const stopAtLastPicture = Boolean(tail && trim);
  const firstUse = new Map<string, ExportPosition>();
  for (const track of tracks) {
    const audible = audio && trackAudioIsAudible(track, tracks);
    for (const clip of track.clips) {
      const time = seconds(clip.start);
      if (tail && trim && time >= tail.time - 1e-9) continue;
      const key = clip.media_id.toLowerCase();
      // Transparent footage may still supply sound, while stills never can.
      // An editable handoff must retain disabled clips so they can be enabled again.
      if (!editable && !visible.has(clip.id) && (!audible || clip.audio?.muted || stills.has(key))) continue;
      const previous = firstUse.get(key);
      if (!previous || previous.time > time) firstUse.set(key, { time, clipId: clip.id });
    }
  }
  const media = project.media.filter(item => firstUse.has(item.id.toLowerCase()));
  return {
    firstGap, gaps, tail, stopAtLastPicture, noPicture: !lastPicture && duration > 0,
    duration: tail && trim ? tail.time : duration, firstUse, media,
  };
}

function sameMedia(a: MediaReference[], b: MediaReference[]) {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

export function useExportReview(project: ProjectDocument | null, sessionId: string | undefined, fps: number | undefined,
  duration: number, audio: boolean, trim: boolean, editable = false) {
  const review = useMemo(() => project && fps ? reviewExport(project, fps, duration, audio, trim, editable) : null,
    [project, fps, duration, audio, trim, editable]);
  const request = useRef<{ inputs: MediaReference[]; sessionId: string; result: Promise<MediaReference[]> } | null>(null);
  const [checked, setChecked] = useState<{ inputs: MediaReference[]; sessionId: string; media: MediaReference[] }>();
  useEffect(() => {
    if (!review || !sessionId || !review.media.length) {
      request.current = null;
      setChecked(undefined);
      return;
    }
    // Keep just the current selection while the dialog is open. Editing output
    // options may change the review without changing a single input file.
    const inputs = review.media;
    if (request.current?.sessionId === sessionId && sameMedia(request.current.inputs, inputs)) return;
    const result = refreshProjectMedia(sessionId, inputs);
    request.current = { inputs, sessionId, result };
    void result.then(media => {
      if (request.current?.result === result) setChecked({ inputs, sessionId, media });
    }).catch(() => {
      if (request.current?.result === result) request.current = null;
    });
  }, [review, sessionId]);
  useEffect(() => () => { request.current = null; }, []);
  const missing = useMemo(() => {
    if (!review) return;
    const media = checked && checked.sessionId === sessionId && sameMedia(checked.inputs, review.media)
      ? checked.media : review.media;
    let first: (ExportPosition & { name: string }) | undefined;
    for (const file of media) {
      if (!file.missing) continue;
      const position = review.firstUse.get(file.id.toLowerCase());
      if (position && (!first || position.time < first.time)) first = { ...position, name: file.name };
    }
    return first;
  }, [review, checked, sessionId]);
  return { review, missing };
}
