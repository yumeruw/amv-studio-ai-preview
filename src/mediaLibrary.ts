import type { MediaReference, MediaType } from './projectApi';

export type MediaLibraryTypeFilter = 'all' | MediaType;
export type MediaLibraryUsageFilter = 'all' | 'used' | 'unused';

export interface MediaLibraryPreferences {
  view: 'grid' | 'list';
  typeFilter: MediaLibraryTypeFilter;
  usageFilter: MediaLibraryUsageFilter;
  thumbnailScale: number;
  virtualFolders: string[];
  folderByMediaId: Record<string, string>;
  collapsedFolders: string[];
}

export const DEFAULT_MEDIA_LIBRARY_PREFERENCES: MediaLibraryPreferences = {
  view: 'grid',
  typeFilter: 'all',
  usageFilter: 'all',
  thumbnailScale: 100,
  virtualFolders: [],
  folderByMediaId: {},
  collapsedFolders: [],
};

const validTypes = new Set<MediaLibraryTypeFilter>(['all', 'video', 'audio', 'image']);
const validUsage = new Set<MediaLibraryUsageFilter>(['all', 'used', 'unused']);

export function readMediaLibraryPreferences(projectId: string): MediaLibraryPreferences {
  try {
    const value = JSON.parse(localStorage.getItem(`amv-media-library:${projectId}`) ?? 'null') as Partial<MediaLibraryPreferences> | null;
    if (!value) return DEFAULT_MEDIA_LIBRARY_PREFERENCES;
    return {
      view: value.view === 'list' ? 'list' : 'grid',
      typeFilter: validTypes.has(value.typeFilter as MediaLibraryTypeFilter) ? value.typeFilter as MediaLibraryTypeFilter : 'all',
      usageFilter: validUsage.has(value.usageFilter as MediaLibraryUsageFilter) ? value.usageFilter as MediaLibraryUsageFilter : 'all',
      thumbnailScale: Number.isFinite(value.thumbnailScale) ? Math.min(150, Math.max(70, Math.round(value.thumbnailScale! / 10) * 10)) : 100,
      virtualFolders: Array.isArray(value.virtualFolders) ? [...new Set(value.virtualFolders.filter((name): name is string => typeof name === 'string' && Boolean(name.trim())).map((name) => name.trim()))] : [],
      folderByMediaId: value.folderByMediaId && typeof value.folderByMediaId === 'object'
        ? Object.fromEntries(Object.entries(value.folderByMediaId).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
        : {},
      collapsedFolders: Array.isArray(value.collapsedFolders) ? [...new Set(value.collapsedFolders.filter((name): name is string => typeof name === 'string'))] : [],
    };
  } catch {
    return DEFAULT_MEDIA_LIBRARY_PREFERENCES;
  }
}

export function writeMediaLibraryPreferences(projectId: string, preferences: MediaLibraryPreferences): void {
  try {
    localStorage.setItem(`amv-media-library:${projectId}`, JSON.stringify(preferences));
  } catch {
    // Private browsing or a full storage quota must not prevent editing.
  }
}

const naturalCollator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });

export function filterAndSortMedia(
  media: MediaReference[],
  options: {
    query: string;
    type: MediaLibraryTypeFilter;
    usage: MediaLibraryUsageFilter;
    usedMediaIds: ReadonlySet<string>;
  },
): MediaReference[] {
  const query = options.query.trim().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr');
  return media
    .filter((item) => options.type === 'all' || item.media_type === options.type)
    .filter((item) => options.usage === 'all'
      || (options.usedMediaIds.has(item.id) ? 'used' : 'unused') === options.usage)
    .filter((item) => !query || `${item.name} ${item.path}`.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr').includes(query))
    .sort((left, right) => naturalCollator.compare(left.name, right.name) || naturalCollator.compare(left.path, right.path));
}

export interface MediaLibraryFolderGroup {
  id: string;
  name: string;
  items: MediaReference[];
}

export function groupMediaByVirtualFolders(
  media: MediaReference[],
  folders: string[],
  folderByMediaId: Record<string, string>,
): MediaLibraryFolderGroup[] {
  const groups = new Map<string, MediaReference[]>();
  for (const folder of folders) groups.set(folder, []);
  for (const item of media) {
    const assignedFolder = folderByMediaId[item.id];
    const folder = assignedFolder && folders.includes(assignedFolder) ? assignedFolder : '';
    const items = groups.get(folder) ?? [];
    items.push(item);
    groups.set(folder, items);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left === '' ? -1 : right === '' ? 1 : naturalCollator.compare(left, right))
    .map(([folder, items]) => ({
      id: folder,
      name: folder || 'Médias du projet',
      items: items.sort((left, right) => naturalCollator.compare(left.name, right.name) || naturalCollator.compare(left.path, right.path)),
    }));
}
