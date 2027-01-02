import type { ProjectDocument } from './projectApi';
import { withMedia } from './mediaRelink.js';

const MAX_TIMELINE_HISTORY = 100;

/**
 * Bounded undo/redo for montage edits. Timeline and media-library snapshots
 * are kept together so removing a source can be undone without dangling clips.
 */
export class TimelineHistory {
  private undoEntries: Pick<ProjectDocument, 'timeline' | 'media'>[] = [];
  private redoEntries: Pick<ProjectDocument, 'timeline' | 'media'>[] = [];
  private currentKey: string;
  private lastSnapshot?: Pick<ProjectDocument, 'timeline' | 'media'> & { key: string };
  private projectId: string;

  constructor(initialProject: ProjectDocument) {
    this.currentKey = this.snapshotKey(initialProject);
    this.projectId = initialProject.id;
  }

  private snapshotKey({ timeline, media }: ProjectDocument) {
    // The editor treats these arrays as immutable. Record and the following
    // React sync see the same objects. Keep just the latest serialized key.
    const last = this.lastSnapshot;
    if (last && last.timeline === timeline && last.media === media) return last.key;
    const key = JSON.stringify({ timeline, media: media.map(({ missing: _, ...m }) => m) });
    this.lastSnapshot = { timeline, media, key };
    return key;
  }

  private restore(project: ProjectDocument, snapshot: Pick<ProjectDocument, 'timeline' | 'media'>) {
    // A drive reconnecting is not an edit. Keep its current status for unchanged paths.
    if (snapshot.media === project.media) {
      const next = { ...project, timeline: snapshot.timeline };
      this.currentKey = this.snapshotKey(next);
      return next;
    }
    const live = new Map(project.media.map(m => [m.id, m]));
    const media = snapshot.media.map(item => {
      const current = live.get(item.id);
      return current && item.path === current.path && item.missing !== current.missing
        ? { ...item, missing: current.missing } : item;
    });
    const next = withMedia({ ...project, timeline: snapshot.timeline }, media);
    this.currentKey = this.snapshotKey(next);
    return next;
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
    const nextKey = this.snapshotKey(next);
    if (this.currentKey === nextKey) return;
    this.undoEntries.push({ timeline: previous.timeline, media: previous.media });
    if (this.undoEntries.length > MAX_TIMELINE_HISTORY) this.undoEntries.shift();
    this.redoEntries = [];
    this.currentKey = nextKey;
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
    return this.restore(project, timeline);
  }

  redo(project: ProjectDocument): ProjectDocument | null {
    this.sync(project);
    const snapshot = this.redoEntries.pop();
    if (!snapshot) return null;
    this.undoEntries.push({ timeline: project.timeline, media: project.media });
    return this.restore(project, snapshot);
  }
}
