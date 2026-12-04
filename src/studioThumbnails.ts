import { queueTimelineThumbnailTask } from './timelineThumbnailQueue.js';

type ThumbnailReader = (source: string, instants: number[], onFrame: (index: number, path: string | null) => void,
  signal: AbortSignal) => Promise<(string | null)[]>;
type Request = {
  key: string;
  time: number;
  priority: number;
  consumers: number;
  promise: Promise<string | null>;
  resolve: (path: string | null) => void;
  batch?: { entries: Request[]; controller: AbortController };
};
const STUDIO_THUMBNAIL_BATCH_SIZE = 4;
const STUDIO_THUMBNAIL_CACHE_SIZE = 512;

export function createStudioThumbnailCache(read: ThumbnailReader) {
  const cached = new Map<string, Promise<string>>();
  const requests = new Map<string, Request>();
  const pending = new Map<string, Request[]>();
  const keyFor = (source: string, time: number) => JSON.stringify([source, time]);

  const finish = (entry: Request, path: string | null) => {
    if (requests.get(entry.key) === entry) {
      requests.delete(entry.key);
      if (path) {
        cached.set(entry.key, Promise.resolve(path));
        if (cached.size > STUDIO_THUMBNAIL_CACHE_SIZE) cached.delete(cached.keys().next().value!);
      }
    }
    entry.resolve(path);
  };

  const flush = () => {
    const sources = [...pending].map(([source, entries]) => ({
      source,
      live: entries.filter((entry) => entry.consumers).sort((a, b) => b.priority - a.priority),
    })).sort((a, b) => (b.live[0]?.priority ?? -1) - (a.live[0]?.priority ?? -1));
    pending.clear();
    for (const { source, live } of sources) {
      for (let offset = 0; offset < live.length;) {
        const size = live[offset]?.priority === 2 ? 1 : STUDIO_THUMBNAIL_BATCH_SIZE;
        const batch = { entries: live.slice(offset, offset + size), controller: new AbortController() };
        offset += size;
        for (const entry of batch.entries) entry.batch = batch;
        const priority = () => Math.max(...batch.entries.map((entry) => entry.consumers ? entry.priority : -Infinity));
        void queueTimelineThumbnailTask(async () => {
          const current = batch.entries.filter((entry) => entry.consumers).sort((a, b) => b.priority - a.priority);
          if (!current.length) return;
          const onFrame = (index: number, path: string | null) => {
            const entry = current[index];
            if (entry) finish(entry, path);
          };
          try {
            const paths = await read(source, current.map(({ time }) => time), onFrame, batch.controller.signal);
            current.forEach((entry, index) => finish(entry, paths[index] ?? null));
          } catch {
            current.forEach((entry) => finish(entry, null));
          }
        }, priority, batch.controller.signal).catch(() => undefined);
      }
    }
  };

  return {
    get(source: string, time: number, signal?: AbortSignal, priority = 0): Promise<string | null> {
      if (signal?.aborted) return Promise.resolve(null);
      const key = keyFor(source, time);
      const hit = cached.get(key);
      if (hit) {
        cached.delete(key);
        cached.set(key, hit);
        return hit;
      }
      let entry = requests.get(key);
      if (!entry) {
        let resolve!: Request['resolve'];
        const promise = new Promise<string | null>((finish) => { resolve = finish; });
        entry = { key, time, priority, consumers: 0, promise, resolve };
        requests.set(key, entry);
        if (!pending.size) setTimeout(flush, 0);
        const entries = pending.get(source) ?? [];
        entries.push(entry);
        pending.set(source, entries);
      }
      const request = entry;
      request.consumers += 1;
      request.priority = Math.max(request.priority, priority);
      if (signal) {
        const abort = () => {
          request.consumers -= 1;
          if (!request.consumers) {
            if (requests.get(key) === request) finish(request, null);
            if (request.batch?.entries.every((item) => !item.consumers || requests.get(item.key) !== item)) {
              request.batch.controller.abort();
            }
          }
        };
        signal.addEventListener('abort', abort, { once: true });
        void request.promise.then(() => signal.removeEventListener('abort', abort));
      }
      return request.promise;
    },
    prioritize(source: string, time: number, priority: number) {
      const request = requests.get(keyFor(source, time));
      if (request) request.priority = Math.max(request.priority, priority);
    },
    forget(source: string, time: number) { cached.delete(keyFor(source, time)); },
  };
}
