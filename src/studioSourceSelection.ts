import { normalizeMediaPath } from './mediaImport.js';
import { shotSourceKey } from './shotIndexProgress.js';
import type { IndexedVideoSource, MediaReference } from './projectApi';

export const agentSourceFolder = (source: string) => normalizeMediaPath(source).replace(/[^/\\]*$/, '');

export function indexedAgentSources(selection: readonly string[], media: MediaReference[], library: IndexedVideoSource[],
  surface: 'montage' | 'studio') {
  const allowed = surface === 'montage'
    ? [...selection, ...media.filter(({ media_type, missing }) => media_type === 'video' && !missing).map(({ path }) => path)]
    : selection;
  const files = new Set(allowed.map(normalizeMediaPath));
  const folders = new Set(surface === 'montage' ? allowed.map(agentSourceFolder).filter(Boolean) : []);
  return library.filter(({ source, status }) => status === 'ready'
    && (files.has(normalizeMediaPath(source)) || folders.has(agentSourceFolder(source))));
}

export function catalogueSourcesRequiringConsent(paths: readonly string[], library: IndexedVideoSource[]): string[] {
  const selected = new Set(paths.map(shotSourceKey));
  return library.filter((entry) => !entry.authorized && !entry.retired && entry.status !== 'missing'
    && selected.has(shotSourceKey(entry.source))).map(({ source }) => source);
}

/** Update the selected source list without duplicates, including whole-library groups. */
export function toggleStudioSources(current: string[], sources: readonly string[], checked: boolean): string[] {
  const keys = new Set((checked ? current : sources).map(shotSourceKey));
  const next = checked ? [...current] : current.filter((source) => !keys.has(shotSourceKey(source)));
  if (checked) for (const source of sources) {
    const key = shotSourceKey(source);
    if (keys.has(key)) continue;
    keys.add(key);
    next.push(source);
  }
  return next.length === current.length ? current : next;
}
