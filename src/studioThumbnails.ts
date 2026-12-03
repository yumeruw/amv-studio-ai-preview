import { queueTimelineThumbnailTask } from './timelineThumbnailQueue.js';
type ThumbnailReader = (source: string, instants: number[]) => Promise<(string | null)[]>;
const STUDIO_THUMBNAIL_BATCH_SIZE = 4;

export function createStudioThumbnailCache(read: ThumbnailReader) {
  const cache = new Map<string, Promise<string | null>>();
  const keyFor = (source: string, time: number) => JSON.stringify([source, time]);
  const pending = new Map<string, { time: number; finish: (path: string | null) => void }[]>();

  const flush = () => {
    const sources = [...pending];
    pending.clear();
    for (const [source, entries] of sources) {
      for (let offset = 0; offset < entries.length; offset += STUDIO_THUMBNAIL_BATCH_SIZE) {
        const batch = entries.slice(offset, offset + STUDIO_THUMBNAIL_BATCH_SIZE);
        void queueTimelineThumbnailTask(() => read(source, batch.map(({ time }) => time))).then(
          (paths) => batch.forEach(({ finish }, index) => finish(paths[index] ?? null)),
          () => batch.forEach(({ finish }) => finish(null)),
        );
      }
    }
  };
  return {
    get(source: string, time: number): Promise<string | null> {
      const key = keyFor(source, time);
      const existing = cache.get(key);
      if (existing) return existing;
      if (!pending.size) setTimeout(flush, 0);
      const entries = pending.get(source) ?? [];
      const request = new Promise<string | null>((finish) => entries.push({ time, finish }));
      pending.set(source, entries);
      cache.set(key, request);
      if (cache.size > 512) cache.delete(cache.keys().next().value!);
      void request.then((path) => { if (!path && cache.get(key) === request) cache.delete(key); });
      return request;
    },
    forget(source: string, time: number) { cache.delete(keyFor(source, time)); },
  };
}
