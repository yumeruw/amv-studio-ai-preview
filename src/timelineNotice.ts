export type TimelineNoticeKind = 'error' | 'status';

export interface TimelineNotice {
  id: number;
  message: string;
  kind: TimelineNoticeKind;
}

export interface TimelineNoticeScheduler {
  schedule(callback: () => void, delayMs: number): number;
  cancel(handle: number): void;
}

export const TIMELINE_NOTICE_DURATION_MS = 4_500;

const browserScheduler: TimelineNoticeScheduler = {
  schedule: (callback, delayMs) => window.setTimeout(callback, delayMs),
  cancel: (handle) => window.clearTimeout(handle),
};

/** Owns only temporary timeline notices; project/save/load errors live elsewhere. */
export class TimelineNoticeController {
  private projectKey: string | null = null;
  private generation = 0;
  private timeout: number | null = null;

  constructor(
    private readonly publish: (notice: TimelineNotice | null) => void,
    private readonly scheduler: TimelineNoticeScheduler = browserScheduler,
  ) {}

  bindProject(projectKey: string): void {
    if (this.projectKey === projectKey) return;
    this.invalidate();
    this.projectKey = projectKey;
    this.publish(null);
  }

  show(
    projectKey: string,
    message: string,
    kind: TimelineNoticeKind = 'error',
    durationMs: number | null = TIMELINE_NOTICE_DURATION_MS,
  ): void {
    if (projectKey !== this.projectKey || !message) return;
    this.invalidate();
    const generation = this.generation;
    this.publish({ id: generation, message, kind });
    if (durationMs === null) return;

    this.timeout = this.scheduler.schedule(() => {
      if (this.generation !== generation || this.projectKey !== projectKey) return;
      this.timeout = null;
      this.generation += 1;
      this.publish(null);
    }, durationMs);
  }

  clear(projectKey: string): void {
    if (projectKey !== this.projectKey) return;
    this.invalidate();
    this.publish(null);
  }

  dispose(): void {
    this.invalidate();
    this.projectKey = null;
  }

  private invalidate(): void {
    this.generation += 1;
    if (this.timeout !== null) this.scheduler.cancel(this.timeout);
    this.timeout = null;
  }
}
