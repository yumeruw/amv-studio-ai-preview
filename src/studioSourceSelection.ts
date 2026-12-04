import { normalizeMediaPath } from './mediaImport.js';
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

/** Update the selected source list without duplicates, including whole-library groups. */
export function toggleStudioSources(current: string[], sources: readonly string[], checked: boolean): string[] {
  if (checked) {
    const next = new Set(current);
    for (const source of sources) next.add(source);
    return next.size === current.length ? current : [...next];
  }

  const group = new Set(sources);
  const next = current.filter((source) => !group.has(source));
  return next.length === current.length ? current : next;
}
