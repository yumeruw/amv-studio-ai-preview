interface QueueEntry<T> {
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

export const TIMELINE_THUMBNAIL_CONCURRENCY = 2;
const queue: QueueEntry<unknown>[] = [];
let activeTasks = 0;

function drainQueue() {
  while (activeTasks < TIMELINE_THUMBNAIL_CONCURRENCY && queue.length) {
    const entry = queue.shift();
    if (!entry) return;
    activeTasks += 1;
    void entry.task().then(entry.resolve, entry.reject).finally(() => {
      activeTasks -= 1;
      drainQueue();
    });
  }
}

export function queueTimelineThumbnailTask<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    queue.push({ task, resolve, reject } as QueueEntry<unknown>);
    drainQueue();
  });
}
