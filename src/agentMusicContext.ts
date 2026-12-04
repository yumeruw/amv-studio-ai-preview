import { projectFramesToSeconds } from './frameRate.js';
import type { MusicAnalysis } from './projectApi.js';
import type { StudioSection } from './studioDirection.js';

export function agentMusicMarkers(music: MusicAnalysis) {
  return [
    ...(music.beats_seconds ?? []).map((time) => ({ time, kind: 'beat' })),
    ...(music.downbeats_seconds ?? []).map((time) => ({ time, kind: 'downbeat' })),
    ...(music.drops_seconds ?? []).map((time) => ({ time, kind: 'drop' })),
    ...(music.onsets ?? []).filter(({ accent }) => accent).map(({ time_seconds, strength }) =>
      ({ time: time_seconds, kind: 'accent', strength })),
  ].filter(({ time }) => Number.isFinite(time)).sort((a, b) => a.time - b.time);
}

export type AgentMusicMarkers = ReturnType<typeof agentMusicMarkers>;

export function nearMusicMarkers(markers: AgentMusicMarkers, time: number) {
  let low = 0;
  let high = markers.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (markers[mid]!.time < time) low = mid + 1;
    else high = mid;
  }
  return markers.slice(Math.max(0, low - 3), low + 3).map((mark) => ({
    ...mark, delta_seconds: Number((mark.time - time).toFixed(3)),
  }));
}

export function agentMusicWindow(music: MusicAnalysis, markers: AgentMusicMarkers, fps: number, sections: StudioSection[],
  selection: { section?: StudioSection; start?: number; end?: number; sectionOffset: number; markerOffset: number }) {
  const { section, sectionOffset, markerOffset } = selection;
  const start = section ? projectFramesToSeconds(section.start, fps) : selection.start ?? 0;
  const end = section ? projectFramesToSeconds(section.end, fps) : selection.end ?? (selection.start !== undefined ? start + 8 : music.duration_seconds);
  const hits = markers.filter(({ time }) => time >= start && time <= end);
  const listed = section ? [section] : sections.filter((item) =>
    projectFramesToSeconds(item.end, fps) > start && projectFramesToSeconds(item.start, fps) <= end);
  return { bpm: music.bpm, duration: music.duration_seconds, fps, engine: music.rhythm_engine, window_seconds: [start, end],
    counts: { beats: music.beats_seconds?.length ?? 0, downbeats: music.downbeats_seconds?.length ?? 0,
      accents: markers.filter(({ kind }) => kind === 'accent').length, drops: music.drops_seconds?.length ?? 0 },
    next_offset: sectionOffset + 8 < listed.length ? sectionOffset + 8 : undefined,
    next_marker_offset: markerOffset + 12 < hits.length ? markerOffset + 12 : undefined,
    markers: hits.slice(markerOffset, markerOffset + 12),
    sections: listed.slice(sectionOffset, sectionOffset + 8).map((item) => ({
      id: item.id, kind: item.kind, start_seconds: projectFramesToSeconds(item.start, fps), end_seconds: projectFramesToSeconds(item.end, fps),
    })) };
}
