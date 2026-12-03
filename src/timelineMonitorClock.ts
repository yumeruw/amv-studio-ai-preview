export interface TimelineMonitorClock {
  getSnapshot: () => number;
  subscribe: (listener: () => void) => () => void;
  setTime: (seconds: number) => void;
}

/** Keeps per-frame monitor updates out of the editor and timeline component state. */
export const createTimelineMonitorClock = (initialTime = 0): TimelineMonitorClock => {
  let time = Number.isFinite(initialTime) ? Math.max(0, initialTime) : 0;
  const listeners = new Set<() => void>();

  return {
    getSnapshot: () => time,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setTime: (seconds) => {
      if (!Number.isFinite(seconds)) return;
      const next = Math.max(0, seconds);
      if (Object.is(next, time)) return;
      time = next;
      for (const listener of listeners) listener();
    },
  };
};
