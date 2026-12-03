import type { ProjectDocument } from './projectApi';

const MAX_TIMELINE_HISTORY = 100;

/**
 * Bounded undo/redo for montage edits. Timeline and media-library snapshots
 * are kept together so removing a source can be undone without dangling clips.
 */
export class TimelineHistory {
  private undoEntries: Pick<ProjectDocument, 'timeline' | 'media'>[] = [];
  private redoEntries: Pick<ProjectDocument, 'timeline' | 'media'>[] = [];
  private currentKey: string;
  private projectId: string;

  constructor(initialProject: ProjectDocument) {
    this.currentKey = this.snapshotKey(initialProject);
    this.projectId = initialProject.id;
  }

  private snapshotKey(project: ProjectDocument) {
    return JSON.stringify({ timeline: project.timeline, media: project.media });
  }

  sync(project: ProjectDocument) {
    const key = this.snapshotKey(project);
    if (project.id !== this.projectId || key !== this.currentKey) {
      this.undoEntries = [];
      this.redoEntries = [];
      this.projectId = project.id;
      this.currentKey = key;
      return true;
    }
    return false;
  }

  record(previous: ProjectDocument, next: ProjectDocument) {
    this.sync(previous);
    if (previous.id !== next.id) {
      this.projectId = next.id;
      this.currentKey = this.snapshotKey(next);
      this.undoEntries = [];
      this.redoEntries = [];
      return;
    }
    if (this.snapshotKey(previous) === this.snapshotKey(next)) return;
    this.undoEntries.push({ timeline: previous.timeline, media: previous.media });
    if (this.undoEntries.length > MAX_TIMELINE_HISTORY) this.undoEntries.shift();
    this.redoEntries = [];
    this.currentKey = this.snapshotKey(next);
  }

  canUndo() {
    return this.undoEntries.length > 0;
  }

  canRedo() {
    return this.redoEntries.length > 0;
  }

  undo(project: ProjectDocument): ProjectDocument | null {
    this.sync(project);
    const timeline = this.undoEntries.pop();
    if (!timeline) return null;
    this.redoEntries.push({ timeline: project.timeline, media: project.media });
    this.currentKey = this.snapshotKey({ ...project, ...timeline });
    return { ...project, ...timeline };
  }

  redo(project: ProjectDocument): ProjectDocument | null {
    this.sync(project);
    const snapshot = this.redoEntries.pop();
    if (!snapshot) return null;
    this.undoEntries.push({ timeline: project.timeline, media: project.media });
    this.currentKey = this.snapshotKey({ ...project, ...snapshot });
    return { ...project, ...snapshot };
  }
}
