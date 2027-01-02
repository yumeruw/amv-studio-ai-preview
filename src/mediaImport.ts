import type { MediaReference, ProjectDocument } from './projectApi';

// Display only. Never feed this form back into permissions or file access.
export const readablePath = (path: string) => path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');

export interface MediaImportUpdate {
  document: ProjectDocument;
  importedCount: number;
  duplicateCount: number;
}

export function planMediaImport(
  current: ProjectDocument,
  incoming: MediaReference[],
): MediaImportUpdate {
  const knownPaths = new Set(current.media.map((media) => normalizeMediaPath(media.path)));
  const appended = incoming.filter((media) => {
    const key = normalizeMediaPath(media.path);
    if (knownPaths.has(key)) return false;
    knownPaths.add(key);
    return true;
  });
  return {
    document: appended.length ? { ...current, media: [...current.media, ...appended] } : current,
    importedCount: appended.length,
    duplicateCount: incoming.length - appended.length,
  };
}

export function isMediaImportOnlyAppend(current: ProjectDocument, next: ProjectDocument): boolean {
  return current.id === next.id
    && current.name === next.name
    && current.resolution === next.resolution
    && current.fps === next.fps
    && current.created_at === next.created_at
    && current.modified_at === next.modified_at
    && current.schema_version === next.schema_version
    && current.timeline === next.timeline
    && next.media.length > current.media.length
    && current.media.every((media, index) => next.media[index] === media);
}

export const normalizeMediaPath = (path: string) => {
  // Imported paths are absolute. Windows file paths are case-insensitive, but
  // POSIX paths are not: folding case here would merge distinct Linux files.
  const isWindowsPath = /^(?:[a-z]:[\\/]|\\\\)/i.test(path);
  if (!isWindowsPath) return path;
  const normalized = path.replace(/\//g, '\\').toLowerCase();
  if (normalized.startsWith('\\\\?\\unc\\')) return '\\\\' + normalized.slice(8);
  if (/^\\\\\?\\[a-z]:\\/.test(normalized)) return normalized.slice(4);
  return normalized;
};
