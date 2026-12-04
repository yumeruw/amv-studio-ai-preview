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
