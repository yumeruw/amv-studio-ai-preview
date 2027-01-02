interface QueueEntry<T> {
  task: () => Promise<T>;
  priority: () => number;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  detachAbort?: () => void;
}

export const TIMELINE_THUMBNAIL_CONCURRENCY = 2;
const queue: QueueEntry<unknown>[] = [];
let activeTasks = 0;

function drainQueue() {
  while (activeTasks < TIMELINE_THUMBNAIL_CONCURRENCY && queue.length) {
    let first = 0;
    let priority = -Infinity;
    for (const [index, queued] of queue.entries()) {
      const current = queued.priority();
      if (current > priority) {
        first = index;
        priority = current;
      }
    }
    const [entry] = queue.splice(first, 1);
    if (!entry) return;
    entry.detachAbort?.();
    activeTasks += 1;
    void Promise.resolve().then(entry.task).then(entry.resolve, entry.reject).finally(() => {
      activeTasks -= 1;
      drainQueue();
    });
  }
}

export function queueTimelineThumbnailTask<T>(
  task: () => Promise<T>, priority: () => number = () => 0, signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const entry = { task, priority, resolve, reject } as QueueEntry<unknown>;
    if (signal) {
      const cancel = () => {
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
        reject(signal.reason);
      };
      signal.addEventListener('abort', cancel, { once: true });
      entry.detachAbort = () => signal.removeEventListener('abort', cancel);
    }
    queue.push(entry);
    drainQueue();
  });
}

// Several clips can show the same frames. Drop a queued batch only when
// the last clip releases it. A decode already running can still be reused.
export function createTimelineThumbnailRequests<T>() {
  const pending = new Map<string, { promise: Promise<T>; users: number; cancelQueued: () => void }>();
  return (key: string, task: () => Promise<T>) => {
    let request = pending.get(key);
    if (!request) {
      const controller = new AbortController();
      let started = false;
      const promise = queueTimelineThumbnailTask(() => {
        // A slot can be assigned just before a zoom replaces this request.
        if (controller.signal.aborted) throw controller.signal.reason;
        started = true;
        return task();
      }, undefined, controller.signal);
      const clear = () => {
        if (pending.get(key)?.promise === promise) pending.delete(key);
      };
      request = { promise, users: 0, cancelQueued: () => {
        if (started) return;
        clear();
        controller.abort();
      } };
      pending.set(key, request);
      void promise.then(clear, clear);
    }
    request.users++;
    let released = false;
    return {
      promise: request.promise,
      release: () => {
        if (released) return;
        released = true;
        if (--request.users === 0) request.cancelQueued();
      },
    };
  };
}
