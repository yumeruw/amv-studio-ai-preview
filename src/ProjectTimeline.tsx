import { presentOperationError } from './operationErrorPresentation';
import { useInterfaceLocalizer, useLocale } from './LocaleProvider';
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Timeline } from '@xzdarcy/react-timeline-editor';
import type { TimelineState } from '@xzdarcy/react-timeline-editor';
import type { TimelineAction, TimelineEffect, TimelineRow } from '@xzdarcy/timeline-engine';
import '@xzdarcy/react-timeline-editor/dist/react-timeline-editor.css';
import { getAudioWaveform, getImageThumbnail, getVideoThumbnails } from './projectApi';
import type { MediaReference, ProjectDocument, TimelineClip, TrackAudioSettings } from './projectApi';
import { applyTimelineRows, canSetTimelineClipRange, commitTimelineDrop, planTimelineDrop, snapTimelineTrim, toTimelineRows } from './timelineEditorAdapter';
import { changesLockedTracks, setTimelineMarker, toggleTimelineTrackLock } from './timelineOperations';
import { nearestTimelineGuide } from './timelineGuides';
import { ProjectTimelineGuides, TimelineMarkerEditor, useTimelineRhythm } from './ProjectTimelineGuides';
import { ariaShortcut, editorShortcuts, getShortcuts, resolveEditorCommand, subscribeShortcuts, type EditorCommand } from './editorShortcuts';
import { canPasteTimelineClipsOnTrack, copyTimelineClips, duplicateTimelineClips, pasteTimelineClips, planTimelineClipSplit, planTimelineTrackRemoval, removeTimelineClip, removeTimelineClips, removeTimelineTrack, reorderTimelineTracks, splitTimelineClip, swapTimelineClipContents, timelineCutFrameAtPointer, timelineTrackDisplayName, timelineTracksForDisplay, updateTimelineClipAudio } from './timelineOperations';
import { clipAudioSettings, timelineDurationSeconds, trackAudioSettings, MIN_TRACK_GAIN_DB, MAX_TRACK_GAIN_DB } from './timelinePlayback';
import { projectFramesToSeconds, secondsToProjectFrames } from './frameRate.js';
import { waveformSourceCrop } from './timelineWaveform';
import { TimelineHistory } from './timelineHistory';
import { isMediaImportOnlyAppend } from './mediaImport';
import { resolveTimelineActionClick, shouldCommitClipExchange, shouldReturnToSelectionAfterSplit, shouldToggleTimelineSelection } from './timelineInteraction';
import { fitTimelineZoom, isTimelineDrag, timelineClipPixelGeometry, timelineFramePositionLabel, timelinePointerSeconds, timelineRulerStep, timelineSnapToleranceSeconds, timelineStartFromPointerDelta, TIMELINE_MAX_ZOOM, TIMELINE_MIN_MANUAL_ZOOM, zoomAtPointer } from './timelineDrag';
import { resolveTimelineClipDropHit, resolveTimelineDropHit } from './timelineDropHitTest';
import { positionTimelineContextMenu, timelineContextPasteSeconds } from './timelineContextMenu';
import { clampTimelineScrollLeft, scrollToRevealCut } from './timelineScroll';
import { timelineVideoThumbnailSamples } from './timelineVideoThumbnails';
import { createTimelineThumbnailRequests } from './timelineThumbnailQueue';
import { observePreviewVisibility } from './previewVisibility';
import { TimelineNoticeController } from './timelineNotice';
import type { TimelineNotice } from './timelineNotice';
import type { TimelineWorkspaceMode } from './timelineWorkspace';
import './ProjectTimeline.css';

const TIMELINE_SCALE_WIDTH = 100;
const TIMELINE_START_LEFT = 158;
const TIMELINE_ROW_HEIGHT = 68;
const TIMELINE_TRACK_INSERTION_GAP = 4;
const TIMELINE_RULER_HEIGHT = 32;

type TimelineContextMenuTarget =
  | { type: 'clip'; id: string }
  | { type: 'track'; id: string }
  | { type: 'empty'; trackId: string; seconds: number };
type TimelineContextMenuState = { x: number; y: number; target: TimelineContextMenuTarget };
type TimelineAudioTarget = { kind: 'track' | 'clip'; id: string };
type AudioVolumePanelState = { target: TimelineAudioTarget; left: number; top: number };
type AudioVolumeDraftState = { targetKey: string; value: number };

const audioTargetKey = (target: TimelineAudioTarget) => `${target.kind}:${target.id}`;

const timelineImageThumbnailRequests = new Map<string, Promise<string>>();
const timelineAudioWaveformRequests = new Map<string, Promise<string>>();
const timelineVideoThumbnailRequests = createTimelineThumbnailRequests<string[]>();

const requestTimelineImageThumbnail = (path: string, sessionId: string) => {
  const key = JSON.stringify([sessionId, path]);
  const pending = timelineImageThumbnailRequests.get(key);
  if (pending) return pending;
  const request = getImageThumbnail(path, sessionId);
  timelineImageThumbnailRequests.set(key, request);
  void request.then(
    () => { if (timelineImageThumbnailRequests.get(key) === request) timelineImageThumbnailRequests.delete(key); },
    () => { if (timelineImageThumbnailRequests.get(key) === request) timelineImageThumbnailRequests.delete(key); },
  );
  return request;
};

const requestTimelineVideoThumbnails = (path: string, times: number[], sessionId: string) => {
  const key = JSON.stringify([sessionId, path, times.map((time) => Math.round(time * 1000))]);
  return timelineVideoThumbnailRequests(key, () => getVideoThumbnails(path, times, sessionId));
};

const requestTimelineAudioWaveform = (path: string, sessionId: string) => {
  const key = JSON.stringify([sessionId, path]);
  const pending = timelineAudioWaveformRequests.get(key);
  if (pending) return pending;
  const request = getAudioWaveform(path, sessionId);
  timelineAudioWaveformRequests.set(key, request);
  void request.then(
    () => { if (timelineAudioWaveformRequests.get(key) === request) timelineAudioWaveformRequests.delete(key); },
    () => { if (timelineAudioWaveformRequests.get(key) === request) timelineAudioWaveformRequests.delete(key); },
  );
  return request;
};

interface TimelineActionContentProps {
  action: TimelineAction;
  clip?: TimelineClip;
  media?: MediaReference;
  selected: boolean;
  fps: number;
  sessionId: string;
  onSelect: () => void;
}

interface TimelineVideoThumbnailView {
  leftPercent: number;
  widthPercent: number;
  url: string;
}

const TimelineActionContent = ({ action, clip, media, selected, fps, sessionId, onSelect }: TimelineActionContentProps) => {
  const { t: ui, seconds } = useInterfaceLocalizer();
  const { locale } = useLocale();
  const elementRef = useRef<HTMLDivElement>(null);
  const [nearViewport, setNearViewport] = useState(false);
  const [thumbnailUrl, setThumbnailUrl] = useState<string | null>(null);
  const [videoThumbnails, setVideoThumbnails] = useState<TimelineVideoThumbnailView[]>([]);
  const [waveformUrl, setWaveformUrl] = useState<string | null>(null);
  const [waveformImage, setWaveformImage] = useState<HTMLImageElement | null>(null);
  const clipDuration = Math.max(0, action.end - action.start);
  const sourceIn = clip && clip.source_in.value * clip.source_in.timebase_num / clip.source_in.timebase_den;
  const sourceDuration = clipDuration * (clip?.playback_rate ?? 1);
  const hasPreview = Boolean(media && !media.missing);
  useEffect(() => {
    const element = elementRef.current;
    if (!hasPreview || !element) {
      setNearViewport(false);
      return;
    }
    return observePreviewVisibility(element, element.closest('.timeline-prototype-canvas'), setNearViewport);
  }, [hasPreview]);

  useEffect(() => {
    setThumbnailUrl(null);
  }, [media?.id, media?.path, media?.missing, sessionId]);
  useEffect(() => {
    if (!nearViewport || thumbnailUrl || media?.media_type !== 'image' || media.missing) return;
    let active = true;
    void requestTimelineImageThumbnail(media.path, sessionId)
      .then((url) => { if (active) setThumbnailUrl(url); })
      .catch(() => { /* Keep the lightweight image placeholder when unavailable. */ });
    return () => { active = false; };
  }, [nearViewport, thumbnailUrl, media?.id, media?.media_type, media?.missing, media?.path, sessionId]);

  useEffect(() => {
    if (!nearViewport || media?.media_type !== 'video' || media.missing || !elementRef.current || sourceIn === undefined) return;
    setVideoThumbnails([]);
    let active = true;
    let requestVersion = 0;
    let requestedCount = 0;
    let release: (() => void) | undefined;
    const element = elementRef.current;
    const load = () => {
      if (!active) return;
      const width = element.getBoundingClientRect().width;
      if (!Number.isFinite(width) || width <= 0 || sourceDuration <= 0) return;
      const samples = timelineVideoThumbnailSamples(sourceIn, sourceDuration, width);
      if (!samples.length || samples.length === requestedCount) return;
      requestedCount = samples.length;
      const version = ++requestVersion;
      release?.();
      const request = requestTimelineVideoThumbnails(media.path, samples.map((sample) => sample.timeSeconds), sessionId);
      release = request.release;
      void request.promise
        .then((urls) => {
          if (active && version === requestVersion) {
            setVideoThumbnails(samples.flatMap((sample, index) => urls[index]
              ? [{ leftPercent: sample.leftPercent, widthPercent: sample.widthPercent, url: urls[index] }]
              : []));
          }
        })
        .catch(() => { if (active && version === requestVersion) setVideoThumbnails([]); });
    };
    load();
    const observer = new ResizeObserver(load);
    observer.observe(element);
    return () => { active = false; observer.disconnect(); release?.(); };
  }, [nearViewport, sourceIn, sourceDuration, media?.id, media?.media_type, media?.missing, media?.path, sessionId]);

  useEffect(() => {
    setWaveformUrl(null);
  }, [media?.id, media?.path, media?.missing, sessionId]);
  useEffect(() => {
    if (!nearViewport || waveformUrl || media?.media_type !== 'audio' || media.missing
      || !Number.isFinite(media.metadata?.duration_seconds) || (media.metadata?.duration_seconds ?? 0) <= 0) return;
    let active = true;
    void requestTimelineAudioWaveform(media.path, sessionId)
      .then((url) => { if (active) setWaveformUrl(url); })
      .catch(() => { /* Keep the audio clip's lightweight fallback when analysis is unavailable. */ });
    return () => { active = false; };
  }, [nearViewport, waveformUrl, media?.id, media?.media_type, media?.missing, media?.path, media?.metadata?.duration_seconds, sessionId]);

  useEffect(() => {
    if (!nearViewport || !waveformUrl) {
      setWaveformImage(null);
      return;
    }
    let active = true;
    const image = new Image();
    image.onload = () => { if (active) setWaveformImage(image); };
    image.onerror = () => { if (active) setWaveformImage(null); };
    image.src = waveformUrl;
    return () => { active = false; image.onload = null; image.onerror = null; };
  }, [nearViewport, waveformUrl]);

  useEffect(() => {
    if (!nearViewport || media?.media_type !== 'audio' || !waveformImage || !elementRef.current) return;
    const canvas = elementRef.current.querySelector<HTMLCanvasElement>('canvas.prototype-action-waveform');
    if (!canvas) return;
    const draw = () => {
      const bounds = elementRef.current?.getBoundingClientRect();
      if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
      const pixelRatio = Math.max(1, window.devicePixelRatio || 1);
      const horizontalRatio = Math.min(pixelRatio, 8192 / bounds.width);
      const width = Math.max(1, Math.round(bounds.width * horizontalRatio));
      const height = Math.max(1, Math.round(bounds.height * pixelRatio));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const context = canvas.getContext('2d');
      context?.clearRect(0, 0, canvas.width, canvas.height);
      const mediaDuration = media.metadata?.duration_seconds;
      if (!context || !Number.isFinite(mediaDuration) || !mediaDuration || sourceIn === undefined) return;
      const crop = waveformSourceCrop(sourceIn, sourceDuration, mediaDuration, waveformImage.naturalWidth);
      if (!crop) return;
      const inset = Math.round(5 * pixelRatio);
      context.drawImage(
        waveformImage,
        crop.sourceX,
        0,
        crop.sourceWidth,
        waveformImage.naturalHeight,
        0,
        inset,
        canvas.width,
        Math.max(1, canvas.height - inset * 2),
      );
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(elementRef.current);
    return () => observer.disconnect();
  }, [nearViewport, sourceIn, sourceDuration, media?.media_type, media?.metadata?.duration_seconds, waveformImage]);

  const icon = media?.media_type === 'audio' ? '♫' : media?.media_type === 'image' ? '▧' : '▶';
  const durationFrames = Math.max(0, secondsToProjectFrames(action.end - action.start, fps));
  const durationText = seconds(projectFramesToSeconds(durationFrames, fps));
  const typeLabel = media?.media_type === 'audio' ? 'Audio' : media?.media_type === 'image' ? 'Image' : media?.media_type === 'video' ? ui('video') : ui('missingMedia');
  const title = ui('clipTitle', { value1: media?.name ?? ui('missingMedia'), value2: typeLabel, value3: timelineFramePositionLabel(action.start, fps, locale), value4: durationText });
  return <div
    ref={elementRef}
    data-prototype-action={action.id}
    className={`prototype-action ${action.effectId}${selected ? ' selected' : ''}`}
    role="button"
    tabIndex={0}
    aria-pressed={selected}
    aria-label={title}
    onKeyDown={(event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        onSelect();
      }
    }}
    title={title}
  >
    {nearViewport && hasPreview && media?.media_type === 'image' && thumbnailUrl && <img className="prototype-action-thumbnail" src={thumbnailUrl} alt="" draggable={false} />}
    {nearViewport && hasPreview && media?.media_type === 'video' && videoThumbnails.map((thumbnail, index) => <img
      key={`${clip?.id}-${index}`}
      className="prototype-action-thumbnail prototype-action-video-thumbnail"
      src={thumbnail.url}
      alt=""
      draggable={false}
      style={{ left: `${thumbnail.leftPercent}%`, width: `${thumbnail.widthPercent}%` }}
    />)}
    {nearViewport && hasPreview && media?.media_type === 'audio' && waveformImage && <canvas className="prototype-action-waveform" aria-hidden="true" />}
    <span className="prototype-action-icon" aria-hidden="true">{icon}</span>
    <span className="prototype-action-name">{media?.name ?? ui('missingMedia')}{media?.missing && ui('missingFileNotice')}</span>
    <small className="prototype-action-duration">{durationText}</small>
  </div>;
};

const timelineEffects = (ui: (key: 'video' | 'missingMedia') => string): Record<string, TimelineEffect> => Object.fromEntries([
  ['video', ui('video')], ['image', 'Image'], ['audio', 'Audio'], ['missing', ui('missingMedia')],
].map(([id, name]) => [id, { id, name }]));

export interface TimelineMediaTarget {
  trackId?: string;
  kind: 'video' | 'audio';
  seconds: number;
  insertTrackIndex?: number;
}

export interface ProjectTimelineHandle {
  commitExternalChange: (project: ProjectDocument) => boolean;
  commitMediaImport: (project: ProjectDocument) => boolean;
  hasActivePointerInteraction: () => boolean;
  setPlayhead: (seconds: number, updateReadout?: boolean) => void;
  revealClip: (id: string, seconds: number, focusTimeline?: boolean) => void;
  undo: () => void;
  redo: () => void;
  cut: () => void;
  copy: () => void;
  paste: () => void;
  duplicate: () => void;
  remove: () => void;
  selectAll: () => void;
  splitAtPlayhead: () => void;
  toggleExchange: () => void;
  setTool: (tool: 'select' | 'blade') => void;
  toggleMagnet: () => void;
  marker: () => void;
  ripple: () => void;
  toggleTrackLock: () => void;
  toggleBeats: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  fit: () => void;
  setWorkspaceMode: (mode: TimelineWorkspaceMode) => void;
  getSelectedMedia: () => MediaReference | null;
  revealSelectedMedia: () => boolean;
  getCommandState: () => TimelineCommandState;
  mediaTargetAt: (x: number, y: number, kind?: 'video' | 'audio') => TimelineMediaTarget | null;
  showMediaTarget: (x: number, y: number, range: { start: number; duration: number } | null, kind?: 'video' | 'audio') => void;
  clearMediaTarget: () => void;
}

export interface TimelineCommandState {
  clipCount: number;
  hasSelection: boolean;
  selectionCount: number;
  canUndo: boolean;
  canRedo: boolean;
  hasClipboard: boolean;
  exchangeMode: boolean;
  activeTool: 'select' | 'blade';
  magnetEnabled: boolean;
  fitMode: boolean;
  workspaceMode: TimelineWorkspaceMode;
  canSplitAtPlayhead: boolean;
  canLockTrack: boolean;
  canRipple: boolean;
  canBeats: boolean;
}

interface ProjectTimelineProps {
  project: ProjectDocument;
  sessionId: string;
  onProjectChanged: (project: ProjectDocument) => void;
  onSelectMedia?: (media: MediaReference, revealInLibrary?: boolean) => void;
  onSelectClip?: (clip: TimelineClip | null) => void;
  onAddTrack?: (kind: 'video' | 'audio') => ProjectDocument | undefined;
  canEdit?: () => boolean;
  disabled?: boolean;
  shortcutsEnabled: boolean;
  controlsRef?: React.Ref<ProjectTimelineHandle>;
  workspaceMode?: TimelineWorkspaceMode;
  onWorkspaceModeChange?: (mode: TimelineWorkspaceMode) => void;
  onPlayheadChange?: (seconds: number) => void;
  onScrubbingChange?: (scrubbing: boolean) => void;
  transportPlaying?: boolean;
}

export default memo(ProjectTimeline);

function ProjectTimeline({ project, sessionId, onProjectChanged, onSelectMedia, onSelectClip, onAddTrack, canEdit = () => true, disabled, shortcutsEnabled, controlsRef, workspaceMode = 'normal', onWorkspaceModeChange, onPlayheadChange, onScrubbingChange, transportPlaying = false }: ProjectTimelineProps) {
  const { t: ui, count, percent, seconds } = useInterfaceLocalizer();
  const effects = useMemo(() => timelineEffects(ui), [ui]);
  const { locale } = useLocale();
  const bindings = useSyncExternalStore(subscribeShortcuts, getShortcuts);
  const hints = useMemo(() => new Map(editorShortcuts(locale, bindings).map((entry) => [entry.id, entry])), [locale, bindings]);
  const hint = (id: EditorCommand, text?: string) => (text ?? hints.get(id)!.command) + ' (' + hints.get(id)!.keys + ')';
  const playhead = useRef(0);
  const [, refreshSplitMenu] = useState(0);
  const [manualZoom, setManualZoom] = useState(1);
  const [magnetEnabled, setMagnetEnabled] = useState(true);
  const [fitMode, setFitMode] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(0);
  const endSeconds = useMemo(() => timelineDurationSeconds(project), [project]);
  const fittedZoom = fitTimelineZoom(endSeconds, viewportWidth, TIMELINE_START_LEFT, TIMELINE_SCALE_WIDTH);
  const zoom = fitMode ? fittedZoom : manualZoom;
  const pixelsPerSecond = TIMELINE_SCALE_WIDTH * zoom;
  const rulerStep = timelineRulerStep(pixelsPerSecond);
  const minimumZoom = Math.min(TIMELINE_MIN_MANUAL_ZOOM, fittedZoom, zoom);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [exchangeMode, setExchangeMode] = useState(false);
  const [activeTool, setActiveTool] = useState<'select' | 'blade'>('select');
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [audioVolumePanel, setAudioVolumePanel] = useState<AudioVolumePanelState | null>(null);
  const [audioVolumeDraft, setAudioVolumeDraft] = useState<AudioVolumeDraftState | null>(null);
  const [trackMenuOpen, setTrackMenuOpen] = useState(false);
  const [pendingTrackRemoval, setPendingTrackRemoval] = useState<ReturnType<typeof planTimelineTrackRemoval> | null>(null);
  const [timelineNotice, setTimelineNotice] = useState<TimelineNotice | null>(null);
  const noticeControllerRef = useRef<TimelineNoticeController | null>(null);
  if (!noticeControllerRef.current) noticeControllerRef.current = new TimelineNoticeController(setTimelineNotice);
  const noticeProjectKey = `${project.id}\u0000${sessionId ?? ''}`;
  const setError = useCallback((message: string | null) => {
    const controller = noticeControllerRef.current;
    if (!controller) return;
    if (message === null) controller.clear(noticeProjectKey);
    else controller.show(noticeProjectKey, presentOperationError(message, ui('editRejected'), locale).summary, 'error');
  }, [locale, noticeProjectKey, ui]);
  const setStatus = (message: string) => noticeControllerRef.current?.show(noticeProjectKey, message, 'status');
  useLayoutEffect(() => {
    noticeControllerRef.current?.bindProject(noticeProjectKey);
  }, [noticeProjectKey]);
  useEffect(() => () => noticeControllerRef.current?.dispose(), []);
  const clipById = useMemo(() => new Map(project.timeline.tracks.flatMap((track) => track.clips.map((clip) => [clip.id, clip] as const))), [project.timeline.tracks]);
  const mediaByClip = useMemo(() => {
    const library = new Map(project.media.map((item) => [item.id.toLowerCase(), item]));
    return new Map(project.timeline.tracks.flatMap((track) => track.clips.map((clip) => [clip.id, library.get(clip.media_id.toLowerCase())] as const)));
  }, [project.media, project.timeline.tracks]);
  const selected = [...selectedIds].reverse().find((id) => clipById.has(id)) ?? null;
  const selectedTrack = project.timeline.tracks.find((track) => track.id === selectedTrackId);
  const lockedIds = useMemo(() => new Set(project.timeline.tracks.flatMap((track) =>
    track.locked ? track.clips.map((clip) => clip.id) : [])), [project.timeline.tracks]);
  const canRipple = Boolean(selected && !selectedIds.some((id) => lockedIds.has(id)));
  const [editMarkerId, setEditMarkerId] = useState<string | null>(null);
  const editingMarker = editMarkerId && project.timeline.markers?.find((marker) => marker.id === editMarkerId);
  const scrollGuidesRef = useRef<((position: number) => void) | null>(null);
  const rhythm = useTimelineRhythm(project, sessionId, selected, selectedTrackId, setStatus, setError);
  const guides = rhythm.guides;
  const snapGuide = useCallback((time: number) =>
    nearestTimelineGuide(guides, time, timelineSnapToleranceSeconds(zoom, magnetEnabled)) ?? time, [guides, zoom, magnetEnabled]);
  const clearSelection = () => {
    setSelectedIds([]);
    setError(null);
    onSelectClip?.(null);
  };
  const tracks = useMemo(() => timelineTracksForDisplay(project.timeline.tracks), [project.timeline.tracks]);
  const [rowsRevision, setRowsRevision] = useState(0);
  const historyRef = useRef<TimelineHistory | null>(null);
  if (!historyRef.current) historyRef.current = new TimelineHistory(project);
  const [, setHistoryRevision] = useState(0);
  const timelineRef = useRef<TimelineState>(null);
  const scrollLeftRef = useRef(0);
  const scrollTopRef = useRef(0);
  const trackHeadersContentRef = useRef<HTMLDivElement>(null);
  const zoomScrollFrame = useRef(0);
  const canvasRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef<HTMLElement | null>(null);
  // Library setTime renders every clip in each visible track. Keep its own
  // cursor (including scroll and drag support) and move it by the difference
  // from its last native position during transport and frame stepping.
  const positionCursor = useCallback((seconds: number) => {
    const timeline = timelineRef.current;
    if (!timeline) return;
    if (!cursorRef.current?.isConnected) {
      cursorRef.current = canvasRef.current?.querySelector<HTMLElement>('.timeline-editor-cursor') ?? null;
    }
    const cursor = cursorRef.current;
    if (!cursor) {
      timeline.setTime(seconds);
      return;
    }
    const offset = (seconds - timeline.getTime()) * pixelsPerSecond;
    cursor.style.translate = offset ? `${offset}px` : '';
  }, [pixelsPerSecond]);
  const readHorizontalScrollMetrics = useCallback(() => {
    const grid = canvasRef.current?.querySelector<HTMLElement>('.timeline-editor-edit-area .ReactVirtualized__Grid');
    return grid ? { scrollLeft: grid.scrollLeft, scrollWidth: grid.scrollWidth, clientWidth: grid.clientWidth } : null;
  }, []);
  const setTimelineScrollLeft = useCallback((requested: number) => {
    const metrics = readHorizontalScrollMetrics();
    const next = metrics ? clampTimelineScrollLeft(requested, metrics) : Math.max(0, requested);
    timelineRef.current?.setScrollLeft(next);
    scrollLeftRef.current = next;
    scrollGuidesRef.current?.(next);
    return next;
  }, [readHorizontalScrollMetrics]);
  const exchangePreviewRef = useRef<HTMLDivElement>(null);
  const clipContextMenuRef = useRef<HTMLDivElement>(null);
  const clipContextMenuOpenRef = useRef(false);
  const bladeMarkerRef = useRef<HTMLDivElement>(null);
  const bladePointerRef = useRef<{ x: number; y: number } | null>(null);
  const history = historyRef.current;
  const copiedClipsRef = useRef<ReturnType<typeof copyTimelineClips>>([]);
  const [clipContextMenu, setClipContextMenu] = useState<TimelineContextMenuState | null>(null);
  const menuTarget = clipContextMenu?.target;
  // Only the open split menu needs a React refresh as the playhead moves.
  const setTime = (seconds: number, updateReadout = true) => {
    playhead.current = seconds;
    if (updateReadout && menuTarget?.type === 'clip') refreshSplitMenu((version) => version + 1);
  };
  const clipMenuClip = menuTarget?.type === 'clip'
    ? project.timeline.tracks.flatMap((track) => track.clips).find((clip) => clip.id === menuTarget.id)
    : undefined;
  const clipMenuMedia = clipMenuClip
    ? project.media.find((media) => media.id.toLowerCase() === clipMenuClip.media_id.toLowerCase())
    : undefined;
  const [clipContextMenuPosition, setClipContextMenuPosition] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  useEffect(() => {
    setSelectedIds((ids) => ids.every((id) => clipById.has(id)) ? ids : ids.filter((id) => clipById.has(id)));
  }, [clipById]);
  useEffect(() => {
    setClipContextMenu(null);
    setEditMarkerId(null);
    setSelectedTrackId(null);
    setAudioVolumePanel(null);
    setAudioVolumeDraft(null);
  }, [project.id]);
  useEffect(() => {
    if (clipContextMenu) requestAnimationFrame(() => clipContextMenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus());
  }, [clipContextMenu]);
  useEffect(() => { clipContextMenuOpenRef.current = Boolean(clipContextMenu); }, [clipContextMenu]);
  useEffect(() => {
    if (!clipContextMenu) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('.timeline-clip-context-menu')) setClipContextMenu(null);
    };
    window.addEventListener('pointerdown', dismiss, true);
    return () => window.removeEventListener('pointerdown', dismiss, true);
  }, [clipContextMenu]);
  useLayoutEffect(() => {
    if (!clipContextMenu) return;
    const menu = clipContextMenuRef.current;
    if (!menu) return;
    const updatePosition = () => {
      const bounds = menu.getBoundingClientRect();
      const next = positionTimelineContextMenu({
        anchorX: clipContextMenu.x,
        anchorY: clipContextMenu.y,
        menuWidth: bounds.width,
        menuHeight: bounds.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      });
      setClipContextMenuPosition((current) => current && current.left === next.left && current.top === next.top && current.maxHeight === next.maxHeight ? current : next);
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [clipContextMenu]);
  useEffect(() => {
    if (history.sync(project)) setHistoryRevision((revision) => revision + 1);
  }, [history, project]);
  const commitTimelineChange = (next: ProjectDocument) => {
    history.record(project, next);
    onProjectChanged(next);
    setHistoryRevision((revision) => revision + 1);
  };
  const marker = () => {
    if (disabled || !canEdit() || activeGestureRef.current || activeTrackDragRef.current) return;
    const frame = secondsToProjectFrames(playhead.current, project.fps);
    const existing = project.timeline.markers?.find((item) => item.frame === frame);
    if (existing) { setEditMarkerId(existing.id); return; }
    const label = ui('timelineMarker', { value: (project.timeline.markers?.length ?? 0) + 1 });
    commitTimelineChange(setTimelineMarker(project, frame, label));
    setStatus(label + ' · ' + timelineFramePositionLabel(playhead.current, project.fps, locale));
  };
  const toggleTrackLock = (id = selectedTrackId) => {
    if (!id || disabled || !canEdit() || activeGestureRef.current || activeTrackDragRef.current) return;
    commitTimelineChange(toggleTimelineTrackLock(project, id));
    setSelectedTrackId(id);
    setAudioVolumePanel(null);
    setClipContextMenu(null);
    setError(null);
  };
  const toggleBeats = () => {
    if (disabled || !canEdit() || activeGestureRef.current || activeTrackDragRef.current) return;
    if (!rhythm.busy && !rhythm.enabled && rhythm.available && !magnetEnabled) toggleMagnet();
    void rhythm.toggle();
  };
  const updateTrackAudio = (trackId: string, patch: Partial<TrackAudioSettings>) => {
    if (disabled || !canEdit()) return;
    const target = project.timeline.tracks.find((track) => track.id === trackId);
    if (!target) return;
    if (target.locked) { setError(ui('timelineTrackLocked')); return; }
    const current = trackAudioSettings(target);
    const nextAudio = { ...current, ...patch };
    if (nextAudio.muted === current.muted && nextAudio.solo === current.solo && nextAudio.volume_db === current.volume_db) return;
    commitTimelineChange({
      ...project,
      timeline: {
        ...project.timeline,
        tracks: project.timeline.tracks.map((track) => track.id === trackId ? { ...track, audio: nextAudio } : track),
      },
    });
  };
  const updateClipAudio = (clipId: string, patch: { muted?: boolean; volume_db?: number }) => {
    if (disabled || !canEdit()) return;
    try {
      const next = updateTimelineClipAudio(project, clipId, patch);
      if (next !== project) commitTimelineChange(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : ui('clipAudioFailed'));
    }
  };
  const commitAudioVolume = (target: TimelineAudioTarget, value: number) => {
    const bounded = Math.min(MAX_TRACK_GAIN_DB, Math.max(MIN_TRACK_GAIN_DB, Number.isFinite(value) ? value : 0));
    if (target.kind === 'track') updateTrackAudio(target.id, { volume_db: bounded });
    else updateClipAudio(target.id, { volume_db: bounded });
    setAudioVolumeDraft(null);
  };
  useEffect(() => {
    if (!audioVolumePanel) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('.timeline-track-volume-popover, .timeline-track-audio-controls')) setAudioVolumePanel(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAudioVolumeDraft(null);
        setAudioVolumePanel(null);
      }
    };
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('keydown', escape);
    };
  }, [audioVolumePanel]);
  const commitExternalChange = (next: ProjectDocument) => {
    if (disabled || !canEdit() || activeGestureRef.current !== null || activeTrackDragRef.current) return false;
    if (changesLockedTracks(project, next)) { setError(ui('timelineTrackLocked')); return false; }
    commitTimelineChange(next);
    return true;
  };
  const commitMediaImport = (next: ProjectDocument) => {
    if (activeGestureRef.current !== null || activeTrackDragRef.current
      || !isMediaImportOnlyAppend(project, next)) return false;
    commitTimelineChange(next);
    return true;
  };
  // The new clips are not in this render's lookup maps yet. The timeline, inspector
  // and media viewer must all target the last selected clip in the updated edit.
  const selectAfterEdit = (next: ProjectDocument, ids: string[]) => {
    const activeId = ids[ids.length - 1] ?? null;
    const track = activeId ? next.timeline.tracks.find(item => item.clips.some(clip => clip.id === activeId)) : undefined;
    const clip = track?.clips.find(item => item.id === activeId);
    const media = clip && next.media.find(item => item.id.toLowerCase() === clip.media_id.toLowerCase());
    setSelectedIds(ids);
    setSelectedTrackId(track?.id ?? null);
    if (media) onSelectMedia?.(media);
    // Notifying the editor also moves the playhead. Keep it still on an unrelated undo.
    if (activeId !== selected) onSelectClip?.(clip ?? null);
  };
  const applySplit = (clipId: string, requestedSeconds: number): boolean => {
    try {
      if (disabled || !canEdit()) return false;
      const plan = planTimelineClipSplit(project, clipId, requestedSeconds);
      const newRightId = crypto.randomUUID();
      const next = splitTimelineClip(project, plan, newRightId);
      commitTimelineChange(next);
      selectAfterEdit(next, [newRightId]);
      setError(null);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : ui('splitFailed'));
      return false;
    }
  };
  const applySplitFromCurrentTool = (clipId: string, requestedSeconds: number) => {
    const didSplit = applySplit(clipId, requestedSeconds);
    if (shouldReturnToSelectionAfterSplit(activeTool, didSplit)) setTool('select');
  };
  const splitSelectedAtPlayhead = () => {
    if (!selected) {
      setError(ui('selectClipToSplit'));
      return;
    }
    applySplitFromCurrentTool(selected, playhead.current);
  };
  const applyHistoryChange = (direction: 'undo' | 'redo') => {
    if (disabled || !canEdit()) return;
    const next = history[direction](project);
    if (!next) return;
    onProjectChanged(next);
    if (selectedIds.length) {
      const available = new Set(next.timeline.tracks.flatMap(track => track.clips.map(clip => clip.id)));
      selectAfterEdit(next, selectedIds.filter(id => available.has(id)));
    }
    setHistoryRevision((revision) => revision + 1);
    setError(null);
  };
  const undoTimelineChange = () => applyHistoryChange('undo');
  const redoTimelineChange = () => applyHistoryChange('redo');
  const setTool = useCallback((next: 'select' | 'blade') => {
    if (activeGestureRef.current || activeTrackDragRef.current) return;
    setActiveTool(next);
    setExchangeMode(false);
    if (next === 'select' && bladeMarkerRef.current) bladeMarkerRef.current.style.display = 'none';
    setError(null);
  }, [setError]);
  const updateBladeMarker = useCallback((clientX: number, clientY: number) => {
    bladePointerRef.current = { x: clientX, y: clientY };
    const marker = bladeMarkerRef.current;
    const canvas = canvasRef.current;
    if (!marker || !canvas || activeTool !== 'blade' || disabled || !canEdit()) {
      if (marker) marker.style.display = 'none';
      return;
    }
    const pointerTarget = document.elementFromPoint(clientX, clientY);
    const element = pointerTarget?.closest<HTMLElement>('[data-prototype-action]')
      ?? pointerTarget?.closest<HTMLElement>('.timeline-editor-action')?.querySelector<HTMLElement>('[data-prototype-action]');
    if (!element || !canvas.contains(element)) { marker.style.display = 'none'; return; }
    const clipId = element.dataset.prototypeAction;
    const clip = clipId ? clipById.get(clipId) : undefined;
    const row = element.closest<HTMLElement>('.timeline-editor-edit-row');
    const canvasBounds = canvas.getBoundingClientRect();
    const rowBounds = row?.getBoundingClientRect();
    const scaleLeft = canvas.querySelector<HTMLElement>('.timeline-editor-edit-area')?.getBoundingClientRect().left;
    if (!clipId || !clip || !rowBounds || scaleLeft === undefined) { marker.style.display = 'none'; return; }
    const cutFrame = timelineCutFrameAtPointer(clientX, scaleLeft, scrollLeftRef.current, TIMELINE_START_LEFT, pixelsPerSecond, project.fps);
    const requested = projectFramesToSeconds(cutFrame, project.fps);
    const snappedSeconds = snapGuide(requested);
    let valid = false;
    try { planTimelineClipSplit(project, clipId, snappedSeconds); valid = true; } catch { /* Keep the red marker visible for invalid boundaries. */ }
    marker.style.display = 'block';
    marker.style.left = `${TIMELINE_START_LEFT + snappedSeconds * pixelsPerSecond - scrollLeftRef.current}px`;
    marker.style.top = `${rowBounds.top - canvasBounds.top}px`;
    marker.style.height = `${rowBounds.height}px`;
    marker.classList.toggle('invalid', !valid);
    marker.setAttribute('aria-label', valid ? ui('cutPossibleAtTime', { time: seconds(snappedSeconds) }) : ui('cutImpossibleHere'));
  }, [activeTool, disabled, canEdit, clipById, pixelsPerSecond, project, snapGuide, ui, seconds]);
  useEffect(() => {
    const pointer = bladePointerRef.current;
    if (pointer) updateBladeMarker(pointer.x, pointer.y);
    else if (bladeMarkerRef.current) bladeMarkerRef.current.style.display = 'none';
  }, [updateBladeMarker]);
  const initialDuration = useRef(endSeconds);
  const measuredOnce = useRef(false);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => {
      const width = canvas.clientWidth;
      if (!width) return;
      setViewportWidth(width);
      // Frame a short edit once on opening. Never chase additions or change
      // the user's zoom while a panel is resized or a workspace is hidden.
      if (!measuredOnce.current) {
        measuredOnce.current = true;
        const fit = fitTimelineZoom(initialDuration.current, width, TIMELINE_START_LEFT, TIMELINE_SCALE_WIDTH);
        setManualZoom(Math.min(1, Math.max(TIMELINE_MIN_MANUAL_ZOOM, fit)));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);
  const resetScroll = useCallback(() => {
    cancelAnimationFrame(zoomScrollFrame.current);
    setTimelineScrollLeft(0);
  }, [setTimelineScrollLeft]);
  useEffect(() => {
    if (fitMode) resetScroll();
  }, [fitMode, zoom, resetScroll]);
  useEffect(() => () => cancelAnimationFrame(zoomScrollFrame.current), []);
  const activeActionRef = useRef<string | null>(null);
  const sourceTrackIdRef = useRef<string | null>(null);
  const activeGestureRef = useRef<'move' | 'resize' | null>(null);
  const trimRef = useRef<{ id: string; dir: 'left' | 'right' } | null>(null);
  const activeTrackDragRef = useRef(false);
  const cancelTrackDragRef = useRef(false);
  const cancelledActionRef = useRef(false);
  const hoveredTrackRef = useRef<string | null>(null);
  const hoveredClipRef = useRef<string | null>(null);
  const pointerRatioRef = useRef<number | null>(null);
  const fallbackStartRef = useRef(0);
  const grabOffsetSecondsRef = useRef(0);
  const dragStartPointerXRef = useRef<number | null>(null);
  const currentPointerXRef = useRef<number | null>(null);
  const dragStartPointerYRef = useRef<number | null>(null);
  const currentPointerYRef = useRef<number | null>(null);
  const libraryRecognizedDragRef = useRef(false);
  const dragStartScrollLeftRef = useRef(0);
  const dragOriginStartSecondsRef = useRef<number | null>(null);
  const pointerInsideTimelineRef = useRef(false);
  const insertTrackIndexRef = useRef<number | null>(null);
  const magnetEnabledRef = useRef(true);
  const targetElementRef = useRef<HTMLElement | null>(null);
  const swapTargetElementRef = useRef<HTMLElement | null>(null);
  const previewElementRef = useRef<HTMLDivElement>(null);
  const trackGhostRef = useRef<HTMLDivElement>(null);
  const createCurrentDropPlan = useCallback((fallbackStartSeconds: number) => {
    const clipId = activeActionRef.current;
    if (!clipId || !pointerInsideTimelineRef.current) return null;
    const dragStartX = dragStartPointerXRef.current;
    const pointerX = currentPointerXRef.current;
    const dragOrigin = dragOriginStartSecondsRef.current;
    const preciseStart = dragStartX !== null && pointerX !== null && dragOrigin !== null
      ? timelineStartFromPointerDelta(
        dragOrigin,
        pointerX - dragStartX,
        scrollLeftRef.current - dragStartScrollLeftRef.current,
        pixelsPerSecond,
      )
      : fallbackStartSeconds;
    return planTimelineDrop(
      project,
      clipId,
      hoveredTrackRef.current,
      hoveredClipRef.current,
      pointerRatioRef.current,
      preciseStart,
      preciseStart + grabOffsetSecondsRef.current,
      timelineSnapToleranceSeconds(zoom, magnetEnabledRef.current),
      insertTrackIndexRef.current ?? undefined,
      { playhead: playhead.current, end: endSeconds, guides },
    );
  }, [project, zoom, pixelsPerSecond, endSeconds, guides]);
  const autoScrollForDrop = (clientY: number) => {
    const canvas = canvasRef.current;
    const editArea = canvas?.querySelector<HTMLElement>('.timeline-editor-edit-area');
    if (!canvas || !editArea) return;
    const bounds = canvas.getBoundingClientRect();
    const zone = 28;
    const top = Math.max(bounds.top + TIMELINE_RULER_HEIGHT, editArea.getBoundingClientRect().top);
    const bottom = bounds.bottom;
    if (clientY < top + zone) {
      const delta = -Math.min(18, Math.max(3, (top + zone - clientY) * 0.4));
      timelineRef.current?.setScrollTop(scrollTopRef.current + delta);
    } else if (clientY > bottom - zone) {
      const delta = Math.min(18, Math.max(3, (clientY - (bottom - zone)) * 0.4));
      timelineRef.current?.setScrollTop(scrollTopRef.current + delta);
    }
  };
  const updateDropPreview = useCallback((plan: ReturnType<typeof planTimelineDrop>) => {
    if (exchangePreviewRef.current) exchangePreviewRef.current.style.display = 'none';
    swapTargetElementRef.current?.classList.remove('prototype-swap-target');
    swapTargetElementRef.current = null;
    targetElementRef.current?.classList.remove('prototype-row-drop-target');
    targetElementRef.current = null;
    const preview = previewElementRef.current;
    const canvas = canvasRef.current;
    const ghost = trackGhostRef.current;
    const destinationElement = plan?.targetTrackId
      ? Array.from(canvasRef.current?.querySelectorAll<HTMLElement>('.timeline-editor-edit-row') ?? []).find((row) => row.classList.contains(`prototype-track-${plan.targetTrackId}`)) ?? null
      : null;
    targetElementRef.current = destinationElement;
    destinationElement?.classList.add('prototype-row-drop-target');
    if (!preview || !plan || !canvas) {
      if (preview) preview.style.display = 'none';
      if (ghost) ghost.style.display = 'none';
      return;
    }
    let bounds: DOMRect;
    let contentLeft: number;
    if (plan.insertTrackIndex !== undefined) {
      const rows = Array.from(canvas.querySelectorAll<HTMLElement>('.timeline-editor-edit-row'));
      const editArea = canvas.querySelector<HTMLElement>('.timeline-editor-edit-area');
      const sourceIndex = project.timeline.tracks.findIndex((track) => track.clips.some((clip) => clip.id === plan.clipId));
      const insertionIndex = Math.max(0, Math.min(rows.length, plan.insertTrackIndex - (sourceIndex >= 0 && sourceIndex < plan.insertTrackIndex ? 1 : 0)));
      const insertionRow = rows[insertionIndex];
      const insertionBounds = insertionRow?.getBoundingClientRect();
      const lastBounds = rows[rows.length - 1]?.getBoundingClientRect();
      const top = insertionBounds?.top ?? lastBounds?.bottom ?? editArea?.getBoundingClientRect().top ?? canvas.getBoundingClientRect().top + TIMELINE_RULER_HEIGHT;
      const rowLeft = insertionBounds?.left ?? lastBounds?.left ?? editArea?.getBoundingClientRect().left ?? canvas.getBoundingClientRect().left;
      bounds = new DOMRect(rowLeft, top, insertionBounds?.width ?? lastBounds?.width ?? editArea?.clientWidth ?? canvas.clientWidth, TIMELINE_ROW_HEIGHT);
      contentLeft = rowLeft + TIMELINE_START_LEFT;
      if (ghost) {
        ghost.className = `timeline-track-ghost timeline-track-ghost-${plan.targetTrackKind}${plan.valid ? '' : ' invalid'}`;
        ghost.style.display = 'block';
        ghost.style.left = `${canvas.getBoundingClientRect().left}px`;
        ghost.style.top = `${top}px`;
        ghost.style.width = `${canvas.clientWidth}px`;
        ghost.style.height = `${TIMELINE_ROW_HEIGHT}px`;
      }
    } else if (destinationElement) {
      bounds = destinationElement.getBoundingClientRect();
      contentLeft = bounds.left + TIMELINE_START_LEFT;
      if (ghost) ghost.style.display = 'none';
    } else {
      if (preview) preview.style.display = 'none';
      if (ghost) ghost.style.display = 'none';
      return;
    }
    const geometry = timelineClipPixelGeometry(plan.startSeconds, plan.durationSeconds, pixelsPerSecond);
    if (!geometry) {
      preview.style.display = 'none';
      if (ghost) ghost.style.display = 'none';
      return;
    }
    preview.style.display = 'block';
    preview.style.left = `${contentLeft + geometry.left}px`;
    preview.style.top = `${bounds.top + 2}px`;
    preview.style.width = `${geometry.width}px`;
    preview.dataset.positionLabel = `${timelineFramePositionLabel(plan.startSeconds, project.fps, locale)} · ${timelineFramePositionLabel(plan.startSeconds + plan.durationSeconds, project.fps, locale)}`;
    preview.title = preview.dataset.positionLabel;
    preview.classList.toggle('invalid', !plan.valid);
    preview.dataset.snappedEdge = plan.snappedEdge ?? '';
  }, [pixelsPerSecond, project.fps, project.timeline.tracks, locale]);
  const updateSwapPreview = useCallback(() => {
    targetElementRef.current?.classList.remove('prototype-row-drop-target');
    targetElementRef.current = null;
    const overlay = exchangePreviewRef.current;
    const canvas = canvasRef.current;
    const sourceId = activeActionRef.current;
    const targetId = hoveredClipRef.current;
    if (!overlay || !canvas || !sourceId || !targetId || sourceId === targetId) {
      if (overlay) overlay.style.display = 'none';
      swapTargetElementRef.current?.classList.remove('prototype-swap-target');
      swapTargetElementRef.current = null;
      return false;
    }
    const targetElement = Array.from(canvas.querySelectorAll<HTMLElement>('[data-prototype-action]'))
      .find((element) => element.dataset.prototypeAction === targetId);
    if (!targetElement) { overlay.style.display = 'none'; return false; }
    swapTargetElementRef.current?.classList.remove('prototype-swap-target');
    swapTargetElementRef.current = targetElement;
    targetElement.classList.add('prototype-swap-target');
    const bounds = targetElement.getBoundingClientRect();
    const sourceName = mediaByClip.get(sourceId)?.name;
    const targetName = mediaByClip.get(targetId)?.name;
    let validationMessage = '';
    try { swapTimelineClipContents(project, sourceId, targetId); }
    catch (cause) { validationMessage = cause instanceof Error ? cause.message : ui('swapUnavailable'); }
    overlay.textContent = validationMessage
      ? ui('swapRejectedDetails', { value: presentOperationError(validationMessage, ui('swapUnavailable'), locale).summary })
      : ui('swapClips', { value1: sourceName ?? 'Clip', value2: targetName ?? 'Clip' });
    overlay.title = overlay.textContent;
    const canvasBounds = canvas.getBoundingClientRect();
    const labelWidth = Math.min(360, Math.max(180, canvasBounds.width - 16));
    const labelLeft = Math.max(canvasBounds.left + 8, Math.min(bounds.left, canvasBounds.right - labelWidth - 8));
    const labelTop = bounds.top > canvasBounds.top + 38 ? bounds.top - 34 : Math.min(canvasBounds.bottom - 30, bounds.bottom + 4);
    overlay.style.left = `${labelLeft}px`;
    overlay.style.top = `${labelTop}px`;
    overlay.style.width = `${labelWidth}px`;
    overlay.style.height = '28px';
    overlay.style.display = 'flex';
    overlay.classList.toggle('invalid', Boolean(validationMessage));
    return !validationMessage;
  }, [project, mediaByClip, ui, locale]);
  const removeClips = (ids: string[], ripple = false) => {
    if (!ids.length || disabled || !canEdit() || activeGestureRef.current) return;
    if (ids.some((id) => lockedIds.has(id))) { setError(ui('timelineTrackLocked')); return; }
    commitTimelineChange(removeTimelineClips(project, ids, ripple));
    clearSelection();
    setError(null);
  };
  const removeSelected = () => removeClips(selectedIds);
  const copyClips = (ids: string[]) => {
    try {
      copiedClipsRef.current = copyTimelineClips(project, ids);
      setStatus(count('clipsCopiedOne', 'clipsCopiedOther', ids.length));
      setClipContextMenu(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : ui('copyFailed'));
    }
  };
  const cutClips = (ids: string[]) => {
    if (!ids.length || disabled || !canEdit() || activeGestureRef.current) return;
    try {
      const copied = copyTimelineClips(project, ids);
      const next = ids.length === 1
        ? removeTimelineClip(project, ids[0]!)
        : removeTimelineClips(project, ids);
      copiedClipsRef.current = copied;
      commitTimelineChange(next);
      clearSelection();
      setError(null);
      setClipContextMenu(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : ui('cutFailed'));
    }
  };
  const cutSelected = () => cutClips(selectedIds);
  const selectAllClips = () => {
    if (disabled || !canEdit() || activeGestureRef.current) return;
    setError(null);
    const clips = project.timeline.tracks.flatMap((track) => track.locked ? [] : track.clips.map((clip) => ({ track, clip })));
    const ids = clips.map(({ clip }) => clip.id);
    setSelectedIds(ids);
    const last = clips[clips.length - 1];
    setSelectedTrackId(last?.track.id ?? null);
    onSelectClip?.(last?.clip ?? null);
    const media = last && mediaByClip.get(last.clip.id);
    if (media) onSelectMedia?.(media);
  };
  const duplicateClips = (ids: string[]) => {
    if (!ids.length || disabled || !canEdit() || activeGestureRef.current) return;
    try {
      const outcome = duplicateTimelineClips(project, ids);
      commitTimelineChange(outcome.project);
      selectAfterEdit(outcome.project, outcome.clipIds);
      setClipContextMenu(null);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : ui('duplicateFailed'));
    }
  };
  const pasteClipsAtPosition = (requestedSeconds: number, targetTrackId?: string) => {
    if (!copiedClipsRef.current.length || disabled || !canEdit() || activeGestureRef.current) return;
    try {
      const outcome = pasteTimelineClips(project, copiedClipsRef.current, requestedSeconds, undefined, targetTrackId);
      commitTimelineChange(outcome.project);
      selectAfterEdit(outcome.project, outcome.clipIds);
      setClipContextMenu(null);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : ui('pasteFailed'));
    }
  };
  const pasteClipsAtPlayhead = () => pasteClipsAtPosition(playhead.current);
  const placePlayheadAt = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    setTime(seconds);
    positionCursor(seconds);
    onPlayheadChange?.(seconds);
    clearSelection();
    setClipContextMenu(null);
    setError(null);
  };
  const removeTrack = (trackId: string, confirmedWithClips = false) => {
    if (disabled || !canEdit()) return false;
    try {
      commitTimelineChange(removeTimelineTrack(project, trackId, confirmedWithClips));
      setPendingTrackRemoval(null);
      setSelectedTrackId(null);
      setError(null);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : ui('deleteTrackFailed'));
      return false;
    }
  };
  const requestTrackRemoval = (trackId: string) => {
    if (disabled || !canEdit()) return;
    try {
      const plan = planTimelineTrackRemoval(project, trackId);
      if (plan.clipCount > 0) {
        setPendingTrackRemoval(plan);
        return;
      }
      removeTrack(trackId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : ui('deleteTrackFailed'));
    }
  };
  useLayoutEffect(() => {
    // The hidden timeline still accepts explicit Shot review and Studio
    // inserts. Its global shortcuts belong only to the visible montage.
    if (!shortcutsEnabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof Element) {
        if (target.closest('input, textarea, select, a, [contenteditable], dialog, [role="dialog"], [role="menu"], [aria-modal=true]')) return;
        // A click on a timeline tool or transport leaves focus on the button.
        // Keep editing keys active here, but let Space activate the button.
        if (target.closest('button') && (event.key === ' ' || !target.closest('.project-timeline, .editor-preview'))) return;
      }
      if (event.defaultPrevented) return;
      if (activeGestureRef.current || disabled || !canEdit()) return;
      const shortcut = resolveEditorCommand(event);
      if (shortcut === 'marker' || shortcut === 'lock-track' || shortcut === 'beats' || shortcut === 'ripple') {
        event.preventDefault();
        if (event.repeat) return;
        if (shortcut === 'marker') marker();
        else if (shortcut === 'lock-track') toggleTrackLock();
        else if (shortcut === 'beats') toggleBeats();
        else removeClips(selectedIds, true);
        return;
      }
      if (shortcut === 'exchange') {
        if (event.repeat) { event.preventDefault(); return; }
        event.preventDefault();
        toggleExchangeMode();
        return;
      }
      if (shortcut === 'split') { event.preventDefault(); splitSelectedAtPlayhead(); return; }
      if (shortcut === 'undo') { event.preventDefault(); undoTimelineChange(); return; }
      if (shortcut === 'redo') { event.preventDefault(); redoTimelineChange(); return; }
      if (shortcut === 'cut') { event.preventDefault(); if (selectedIds.length) cutSelected(); return; }
      if (shortcut === 'copy') { event.preventDefault(); if (selectedIds.length) copyClips(selectedIds); return; }
      if (shortcut === 'paste') { event.preventDefault(); if (copiedClipsRef.current.length) pasteClipsAtPlayhead(); return; }
      if (shortcut === 'duplicate') { event.preventDefault(); if (selectedIds.length) duplicateClips(selectedIds); return; }
      if (shortcut === 'select-all') { event.preventDefault(); selectAllClips(); return; }
      if (shortcut === 'blade') { event.preventDefault(); setTool('blade'); return; }
      if (shortcut === 'select') { event.preventDefault(); setTool('select'); return; }
      if (shortcut === 'delete' && selectedIds.length) {
        event.preventDefault();
        removeSelected();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });
  useEffect(() => {
    const updatePreview = () => {
      if (!activeActionRef.current) return null;
      if (exchangeMode) {
        updateDropPreview(null);
        updateSwapPreview();
        return null;
      }
      const plan = createCurrentDropPlan(fallbackStartRef.current);
      updateDropPreview(plan);
      return plan;
    };
    const trackAtPointer = (event: PointerEvent | MouseEvent) => {
      currentPointerXRef.current = event.clientX;
      currentPointerYRef.current = event.clientY;
      if (!activeActionRef.current) return;
      autoScrollForDrop(event.clientY);
      const pointerTarget = document.elementFromPoint(event.clientX, event.clientY);
      const editArea = canvasRef.current?.querySelector<HTMLElement>('.timeline-editor-edit-area');
      const editBounds = editArea?.getBoundingClientRect();
      const insideCanvas = Boolean(canvasRef.current?.contains(pointerTarget ?? null)
        && editBounds && event.clientY >= editBounds.top && event.clientY <= canvasRef.current!.getBoundingClientRect().bottom);
      pointerInsideTimelineRef.current = insideCanvas;
      const headers = Array.from(canvasRef.current?.querySelectorAll<HTMLElement>('.timeline-track-header') ?? []);
      const rowBounds = headers.flatMap((item) => {
          const trackId = item.dataset.timelineTrackId;
          const bounds = item.getBoundingClientRect();
          return trackId ? [{ trackId, top: bounds.top, bottom: bounds.bottom }] : [];
        });
      const sourceTrackId = sourceTrackIdRef.current;
      const trackHit = insideCanvas && sourceTrackId
        ? resolveTimelineClipDropHit(rowBounds, event.clientY, sourceTrackId, event.altKey)
        : insideCanvas
          ? resolveTimelineDropHit(rowBounds, event.clientY)
          : null;
      hoveredTrackRef.current = trackHit?.type === 'track' ? trackHit.trackId : null;
      insertTrackIndexRef.current = trackHit?.type === 'insert' ? trackHit.insertTrackIndex : null;
      const action = pointerTarget?.closest<HTMLElement>('[data-prototype-action]');
      const actionBounds = action?.getBoundingClientRect();
      hoveredClipRef.current = action?.dataset.prototypeAction ?? null;
      pointerRatioRef.current = actionBounds && actionBounds.width > 0
        ? Math.max(0, Math.min(1, (event.clientX - actionBounds.left) / actionBounds.width))
        : null;
      updatePreview();
    };
    const cancelGesture = () => {
      const hadActiveGesture = activeGestureRef.current !== null;
      if (hadActiveGesture) cancelledActionRef.current = true;
      updateDropPreview(null);
      pointerInsideTimelineRef.current = false;
      insertTrackIndexRef.current = null;
      hoveredTrackRef.current = null; hoveredClipRef.current = null; pointerRatioRef.current = null;
      activeActionRef.current = null;
      sourceTrackIdRef.current = null;
      activeGestureRef.current = null;
      trimRef.current = null;
      dragOriginStartSecondsRef.current = null;
      dragStartPointerXRef.current = null;
      currentPointerXRef.current = null;
      dragStartPointerYRef.current = null;
      currentPointerYRef.current = null;
      libraryRecognizedDragRef.current = false;
      if (hadActiveGesture) setRowsRevision((revision) => revision + 1);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (clipContextMenuOpenRef.current) { event.preventDefault(); setClipContextMenu(null); return; }
      if (activeTrackDragRef.current) {
        event.preventDefault();
        cancelTrackDragRef.current = true;
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        return;
      }
      if (activeGestureRef.current) { event.preventDefault(); cancelGesture(); }
      else if (activeTool === 'blade') {
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (target?.isContentEditable || target?.closest('input, textarea, select, [role="dialog"]')) return;
        event.preventDefault();
        setTool('select');
      } else if (exchangeMode) {
        event.preventDefault();
        setExchangeMode(false);
        updateDropPreview(null);
      }
    };
    const captureGrabOffset = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const actionElement = target?.closest<HTMLElement>('[data-prototype-action]');
      if (!actionElement || !canvasRef.current?.contains(actionElement)) return;
      const actionId = actionElement?.dataset.prototypeAction;
      const bounds = actionElement?.getBoundingClientRect();
      const clip = actionId ? clipById.get(actionId) : undefined;
      if (!bounds || bounds.width <= 0 || !clip) return;
      const ratio = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
      grabOffsetSecondsRef.current = ratio * (clip.duration.value * clip.duration.timebase_num / clip.duration.timebase_den);
      dragStartPointerXRef.current = event.clientX;
      currentPointerXRef.current = event.clientX;
      dragStartPointerYRef.current = event.clientY;
      currentPointerYRef.current = event.clientY;
      dragStartScrollLeftRef.current = scrollLeftRef.current;
    };
    window.addEventListener('pointerdown', captureGrabOffset, true);
    window.addEventListener('pointermove', trackAtPointer, true);
    window.addEventListener('mousemove', trackAtPointer, true);
    window.addEventListener('pointerup', trackAtPointer, true);
    window.addEventListener('mouseup', trackAtPointer, true);
    window.addEventListener('pointercancel', cancelGesture, true);
    const onBlur = () => {
      cancelGesture();
      if (activeTrackDragRef.current) {
        cancelTrackDragRef.current = true;
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      }
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', escape, true);
    return () => { cancelGesture(); if (activeTrackDragRef.current) cancelTrackDragRef.current = true; window.removeEventListener('pointerdown', captureGrabOffset, true); window.removeEventListener('pointermove', trackAtPointer, true); window.removeEventListener('mousemove', trackAtPointer, true); window.removeEventListener('pointerup', trackAtPointer, true); window.removeEventListener('mouseup', trackAtPointer, true); window.removeEventListener('pointercancel', cancelGesture, true); window.removeEventListener('blur', onBlur); window.removeEventListener('keydown', escape, true); };
  }, [activeTool, clipById, exchangeMode, project, tracks, updateDropPreview, updateSwapPreview, zoom, createCurrentDropPlan, setTool]);
  const snappedTrim = (id: string, dir: 'left' | 'right', start: number, end: number) => snapTimelineTrim(
    project, id, dir, start, end, timelineSnapToleranceSeconds(zoom, magnetEnabledRef.current), playhead.current, guides,
  );
  const onChange = (nextRows: TimelineRow[]) => {
    // RowDnd is locked to the horizontal axis. Commit the final row once at drop.
    if (activeActionRef.current || cancelledActionRef.current) return false;
    if (disabled || !canEdit()) { setRowsRevision((revision) => revision + 1); return false; }
    try {
      const projectRows = nextRows.filter((row) => project.timeline.tracks.some((track) => track.id === row.id));
      const trimId = trimRef.current?.id;
      const action = trimId ? projectRows.find((row) => row.actions.some((item) => item.id === trimId))?.actions.find((item) => item.id === trimId) : undefined;
      if (action && trimRef.current) {
        const snapped = snappedTrim(action.id, trimRef.current.dir, action.start, action.end);
        if (snapped) Object.assign(action, snapped);
      }
      const candidate = applyTimelineRows(project, projectRows);
      commitTimelineChange(candidate); setError(null);
    } catch (cause) {
      setRowsRevision((revision) => revision + 1);
      setError(cause instanceof Error ? cause.message : ui('editRejected'));
      return false;
    }
    return true;
  };

  // The library mutates editorData while dragging. On a rejected gesture
  // restore fresh rows and align the cursor with the unchanged playhead.
  const grid = useMemo(() => ({
    revision: rowsRevision,
    rows: toTimelineRows({ ...project, timeline: { tracks } }).map((row, index) => ({
      ...row,
      classNames: [`prototype-track-${row.id}`, `prototype-track-kind-${tracks[index]?.kind ?? 'video'}`,
        ...(tracks[index]?.locked ? ['timeline-locked-row'] : [])],
    })),
  }), [project, tracks, rowsRevision]);
  useLayoutEffect(() => positionCursor(playhead.current), [positionCursor, grid.revision]);
  const minScaleCount = Math.max(1, Math.ceil(20 / rulerStep), Math.ceil(viewportWidth / (pixelsPerSecond * rulerStep)));
  const maxScaleCount = Math.max(minScaleCount, Math.ceil(Math.max(500, endSeconds + 20) / rulerStep));
  const mediaMarkerRef = useRef<HTMLDivElement>(null);
  const hitMediaRow = (x: number, y: number, preferredKind: 'video' | 'audio' = 'video') => {
    autoScrollForDrop(y);
    const canvas = canvasRef.current;
    const canvasBounds = canvas?.getBoundingClientRect();
    const editArea = canvas?.querySelector<HTMLElement>('.timeline-editor-edit-area');
    const editBounds = editArea?.getBoundingClientRect();
    if (!canvas || !canvasBounds || !editBounds || x < canvasBounds.left || x > canvasBounds.right || y < editBounds.top || y > canvasBounds.bottom) return null;

    const headers = Array.from(canvas.querySelectorAll<HTMLElement>('.timeline-track-header'));
    const trackHit = resolveTimelineDropHit(headers.flatMap((item) => {
      const trackId = item.dataset.timelineTrackId;
      const bounds = item.getBoundingClientRect();
      return trackId ? [{ trackId, top: bounds.top, bottom: bounds.bottom }] : [];
    }), y);
    const track = trackHit?.type === 'track'
      ? tracks.find((candidate) => candidate.id === trackHit.trackId) ?? null
      : null;
    const insertTrackIndex = trackHit?.type === 'insert' ? trackHit.insertTrackIndex : undefined;
    const trackIndex = track ? tracks.findIndex((candidate) => candidate.id === track.id) : -1;
    const row = track ? Array.from(canvas.querySelectorAll<HTMLElement>('.timeline-editor-edit-row'))
      .find((candidate) => candidate.classList.contains(`prototype-track-${track.id}`)) : null;
    const insertionY = insertTrackIndex === undefined
      ? editBounds.top
      : (headers[insertTrackIndex]?.getBoundingClientRect().top ?? headers[headers.length - 1]?.getBoundingClientRect().bottom ?? editBounds.top);
    const bounds = row?.getBoundingClientRect() ?? (track ? headers[trackIndex]?.getBoundingClientRect() : undefined) ?? new DOMRect(canvasBounds.left, insertionY, canvasBounds.width, TIMELINE_ROW_HEIGHT);
    const left = canvasBounds.left + TIMELINE_START_LEFT - scrollLeftRef.current;
    const kind = track?.kind === 'audio' ? 'audio' : track?.kind === 'video' ? 'video' : preferredKind;
    return { bounds, left, target: {
      ...(track ? { trackId: track.id } : {}),
      ...(insertTrackIndex === undefined ? {} : { insertTrackIndex }),
      kind,
      seconds: snapGuide(timelinePointerSeconds(x, left, TIMELINE_SCALE_WIDTH * zoom)),
    } };
  };
  const selectClip = (id: string, toggle = false, revealMedia = true) => {
    setError(null);
    const nextIds = toggle
      ? selectedIds.includes(id) ? selectedIds.filter((selectedId) => selectedId !== id) : [...selectedIds, id]
      : [id];
    setSelectedIds(nextIds);
    const activeId = nextIds[nextIds.length - 1];
    const clipLocation = activeId ? project.timeline.tracks.map((track) => ({ track, clip: track.clips.find((clip) => clip.id === activeId) })).find((item) => item.clip) : undefined;
    setSelectedTrackId(clipLocation?.track.id ?? null);
    const clip = clipLocation?.clip;
    const media = clip ? mediaByClip.get(clip.id) : undefined;
    if (media && revealMedia) {
      if (!transportPlaying) {
        const mediaElement = Array.from(document.querySelectorAll<HTMLElement>('[data-media-id]'))
          .find((element) => element.dataset.mediaId === media.id);
        mediaElement?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
      onSelectMedia?.(media);
    }
    onSelectClip?.(clip ?? null);
  };
  const setZoom = (next: number) => {
    if (activeGestureRef.current) return;
    setFitMode(false);
    setManualZoom(next);
  };
  const toggleExchangeMode = () => {
    if (activeGestureRef.current || activeTrackDragRef.current || disabled || !canEdit()) return;
    setActiveTool('select');
    setExchangeMode((value) => !value);
    updateDropPreview(null);
    setError(null);
  };
  const toggleMagnet = () => {
    const next = !magnetEnabledRef.current;
    magnetEnabledRef.current = next;
    setMagnetEnabled(next);
    if (activeActionRef.current) updateDropPreview(createCurrentDropPlan(fallbackStartRef.current));
  };
  const fitTimeline = () => { if (!activeGestureRef.current) { setFitMode(true); resetScroll(); } };
  const zoomTimelineIn = () => setZoom(Math.min(TIMELINE_MAX_ZOOM, zoom * 1.25));
  const zoomTimelineOut = () => setZoom(Math.max(minimumZoom, zoom / 1.25));
  const revealMedia = (id: string | null) => {
    const media = id && mediaByClip.get(id);
    if (!media) return false;
    onSelectMedia?.(media, true);
    return true;
  };
  useImperativeHandle(controlsRef, () => ({
    commitExternalChange,
    commitMediaImport,
    hasActivePointerInteraction: () => activeGestureRef.current !== null || activeTrackDragRef.current,
    setPlayhead: (seconds, updateReadout = true) => {
      if (!Number.isFinite(seconds)) return;
      positionCursor(Math.max(0, seconds));
      setTime(Math.max(0, seconds), updateReadout);
    },
    revealClip: (id, seconds, focusTimeline) => {
      const row = tracks.findIndex((track) => track.clips.some((clip) => clip.id === id));
      if (row < 0 || !Number.isFinite(seconds)) return;
      selectClip(id, false, false);
      if (focusTimeline) canvasRef.current?.focus({ preventScroll: true });
      const x = TIMELINE_START_LEFT + Math.max(0, seconds) * pixelsPerSecond;
      const metrics = readHorizontalScrollMetrics();
      const next = metrics && scrollToRevealCut(x, TIMELINE_START_LEFT, metrics);
      if (next != null) setTimelineScrollLeft(next);
      const grid = canvasRef.current?.querySelector<HTMLElement>('.timeline-editor-edit-area .ReactVirtualized__Grid');
      const y = row * TIMELINE_ROW_HEIGHT;
      if (grid && (y < grid.scrollTop || y + TIMELINE_ROW_HEIGHT > grid.scrollTop + grid.clientHeight)) {
        timelineRef.current?.setScrollTop(y);
      }
    },
    undo: undoTimelineChange,
    redo: redoTimelineChange,
    cut: cutSelected,
    copy: () => { if (selectedIds.length) copyClips(selectedIds); },
    paste: pasteClipsAtPlayhead,
    duplicate: () => duplicateClips(selectedIds),
    remove: removeSelected,
    selectAll: selectAllClips,
    splitAtPlayhead: splitSelectedAtPlayhead,
    toggleExchange: toggleExchangeMode,
    setTool,
    toggleMagnet,
    marker,
    ripple: () => removeClips(selectedIds, true),
    toggleTrackLock,
    toggleBeats,
    zoomIn: zoomTimelineIn,
    zoomOut: zoomTimelineOut,
    fit: fitTimeline,
    setWorkspaceMode: (mode) => onWorkspaceModeChange?.(mode),
    getSelectedMedia: () => selected ? mediaByClip.get(selected) ?? null : null,
    revealSelectedMedia: () => revealMedia(selected),
    getCommandState: () => ({
      clipCount: project.timeline.tracks.reduce((count, track) => count + track.clips.length, 0),
      hasSelection: selected !== null,
      selectionCount: selectedIds.filter((id) => clipById.has(id)).length,
      canUndo: history.canUndo(),
      canRedo: history.canRedo(),
      hasClipboard: copiedClipsRef.current.length > 0,
      canLockTrack: Boolean(selectedTrack),
      canRipple,
      canBeats: rhythm.available,
      exchangeMode,
      activeTool,
      magnetEnabled,
      fitMode,
      workspaceMode,
      canSplitAtPlayhead: (() => {
        if (!selected) return false;
        try { planTimelineClipSplit(project, selected, playhead.current); return true; }
        catch { return false; }
      })(),
    }),
    mediaTargetAt: (x, y, kind) => hitMediaRow(x, y, kind)?.target ?? null,
    showMediaTarget: (x, y, range, kind) => {
      const marker = mediaMarkerRef.current;
      const ghost = trackGhostRef.current;
      const canvas = canvasRef.current;
      if (!marker || !canvas) return;
      const hit = hitMediaRow(x, y, kind);
      marker.style.display = 'none';
      if (ghost) ghost.style.display = 'none';
      if (!hit) return;
      const viewport = canvas.getBoundingClientRect();
      const start = range ? hit.left + range.start * pixelsPerSecond : Math.max(hit.left, x);
      const left = Math.max(viewport.left, start);
      const previewWidth = range
        ? timelineClipPixelGeometry(range.start, range.duration, pixelsPerSecond)?.width ?? 0
        : 2;
      const right = Math.min(viewport.right, start + previewWidth);
      const top = Math.max(viewport.top, hit.bounds.top);
      const bottom = Math.min(viewport.bottom, hit.bounds.bottom);
      if (hit.target.insertTrackIndex !== undefined && ghost) {
        ghost.className = `timeline-track-ghost timeline-track-ghost-${hit.target.kind}${range ? '' : ' invalid'}`;
        ghost.style.left = `${viewport.left}px`;
        ghost.style.top = `${top}px`;
        ghost.style.width = `${viewport.width}px`;
        ghost.style.height = `${TIMELINE_ROW_HEIGHT}px`;
        ghost.style.display = 'block';
      }
      if (right <= left || bottom <= top) return;
      marker.style.left = left + 'px';
      marker.style.top = top + 2 + 'px';
      marker.style.width = right - left + 'px';
      marker.style.height = Math.max(0, bottom - top - 4) + 'px';
      marker.classList.toggle('invalid', !range);
      marker.style.display = 'block';
    },
    clearMediaTarget: () => { if (mediaMarkerRef.current) mediaMarkerRef.current.style.display = 'none'; if (trackGhostRef.current) trackGhostRef.current.style.display = 'none'; },
  }));
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0) return;
      event.preventDefault();
      if (activeGestureRef.current) return;
      const bounds = canvas.getBoundingClientRect();
      const pointerX = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
      const currentScrollLeft = readHorizontalScrollMetrics()?.scrollLeft ?? scrollLeftRef.current;
      const next = zoomAtPointer({ zoom, deltaY: event.deltaY, pointerX, scrollLeft: currentScrollLeft, startLeft: TIMELINE_START_LEFT, scaleWidth: pixelsPerSecond, minimumZoom });
      if (next.zoom === zoom) return;
      setFitMode(false);
      setManualZoom(next.zoom);
      cancelAnimationFrame(zoomScrollFrame.current);
      zoomScrollFrame.current = requestAnimationFrame(() => {
        setTimelineScrollLeft(next.scrollLeft);
      });
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [zoom, pixelsPerSecond, minimumZoom, readHorizontalScrollMetrics, setTimelineScrollLeft]);

  return <div className="project-timeline">
    <div className="timeline-heading">
      <div className="timeline-heading-left">
        <h2>Timeline</h2>
        {onAddTrack && <div className="timeline-track-add-menu" onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTrackMenuOpen(false);
        }}>
          <button type="button" className="timeline-track-add-button" title={ui('addTrack')} aria-label={ui('addTrack')} aria-expanded={trackMenuOpen} disabled={disabled} onClick={() => setTrackMenuOpen((open) => !open)}>+</button>
          {trackMenuOpen && <div className="timeline-track-add-popover" role="menu">
            <button type="button" role="menuitem" onClick={() => { const next = onAddTrack('video'); if (next) commitTimelineChange(next); setTrackMenuOpen(false); }}>{ui('newVideoTrack')}</button>
            <button type="button" role="menuitem" onClick={() => { const next = onAddTrack('audio'); if (next) commitTimelineChange(next); setTrackMenuOpen(false); }}>{ui('newAudioTrack')}</button>
          </div>}
        </div>}
      </div>
      <div className="timeline-toolbar">
        <div className="timeline-toolbar-group timeline-toolbar-tools" aria-label={ui('editingTools')}>
          <button type="button" aria-label={hint('select')} title={hint('select')} aria-keyshortcuts={ariaShortcut('select')} aria-pressed={activeTool === 'select' && !exchangeMode} onClick={() => setTool('select')}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 3l16 9-7 1-3 7Z" /></svg>
            <span>{ui('selectToolLabel')}</span>
          </button>
          <button type="button" aria-label={hint('blade')} title={hint('blade')} aria-keyshortcuts={ariaShortcut('blade')} aria-pressed={activeTool === 'blade'} disabled={disabled || !canEdit()} onClick={() => setTool('blade')}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="6" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="m8 8 12 12M8 16 20 4" /></svg>
            <span>{ui('bladeToolLabel')}</span>
          </button>
          <button type="button" aria-label={hint('exchange')} title={hint('exchange')} aria-keyshortcuts={ariaShortcut('exchange')} aria-pressed={exchangeMode} disabled={disabled || !canEdit() || activeGestureRef.current !== null} onClick={toggleExchangeMode}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 8h17l-4-4M21 16H4l4 4" /></svg>
            <span>{ui('swap')}</span>
          </button>
          <button type="button" className="timeline-magnet-toggle" aria-label={magnetEnabled ? ui('snappingOn') : ui('snappingOff')} title={magnetEnabled ? ui('turnSnappingOff') : ui('turnSnappingOn')} aria-pressed={magnetEnabled} onClick={toggleMagnet}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 4h5v9a3 3 0 0 0 6 0V4h5v9a8 8 0 0 1-16 0ZM4 9h5m6 0h5" /></svg>
            <span>{ui('snapToolLabel')}</span>
          </button>
          <button type="button" className="timeline-beat-toggle" aria-label={hint('beats', rhythm.hint)} title={hint('beats', rhythm.hint)}
            aria-keyshortcuts={ariaShortcut('beats')} aria-busy={rhythm.busy} aria-pressed={rhythm.enabled}
            disabled={disabled || !canEdit() || !rhythm.available} onClick={toggleBeats}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 9v6M7 5v14M11 8v8M15 3v18M19 7v10M23 10v4" /></svg>
            <span>{rhythm.busy ? ui('cancel') : ui('timelineBeatLabel')}</span>
          </button>
          <button type="button" className="timeline-marker-add" aria-label={hint('marker')} title={hint('marker')}
            aria-keyshortcuts={ariaShortcut('marker')} disabled={disabled || !canEdit()} onClick={marker}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 3h14v11l-7 7-7-7ZM9 9h6m-3-3v6" /></svg>
          </button>
          <button type="button" className="timeline-ripple" aria-label={hint('ripple')} title={hint('ripple') + ' · ' + ui('timelineRippleHint')}
            aria-keyshortcuts={ariaShortcut('ripple')} disabled={disabled || !canEdit() || !canRipple} onClick={() => removeClips(selectedIds, true)}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 4v16M2 12h7l-4-4m4 4-4 4M22 12h-7l4-4m-4 4 4 4" /></svg>
          </button>
          <span className="timeline-toolbar-divider" aria-hidden="true" />
          <button type="button" aria-label={hint('undo')} title={hint('undo')} aria-keyshortcuts={ariaShortcut('undo')} onClick={undoTimelineChange} disabled={disabled || !canEdit() || !history.canUndo()}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 5 4 10l5 5M4 10h10a6 6 0 0 1 6 6v3"/></svg>
          </button>
          <button type="button" aria-label={hint('redo')} title={hint('redo')} aria-keyshortcuts={ariaShortcut('redo')} onClick={redoTimelineChange} disabled={disabled || !canEdit() || !history.canRedo()}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m15 5 5 5-5 5m5-5H10a6 6 0 0 0-6 6v3"/></svg>
          </button>
        </div>
        <div className="timeline-toolbar-group timeline-toolbar-layout" role="group" aria-label={ui('editorLayout')}>
          <button type="button" aria-label={ui('normalLayout')} title={ui('normalLayout')} aria-pressed={workspaceMode === 'normal'} onClick={() => onWorkspaceModeChange?.('normal')}>{ui('layoutNormal')}</button>
          <button type="button" aria-label={ui('largerTimeline')} title={ui('largerTimeline')} aria-pressed={workspaceMode === 'montage'} onClick={() => onWorkspaceModeChange?.('montage')}>{ui('layoutTimelinePlus')}</button>
          <button type="button" aria-label={workspaceMode === 'maximized' ? ui('restoreTimeline') : ui('maximizeTimeline')} title={workspaceMode === 'maximized' ? ui('restoreTimeline') : ui('maximizeTimeline')} aria-pressed={workspaceMode === 'maximized'} onClick={() => onWorkspaceModeChange?.(workspaceMode === 'maximized' ? 'normal' : 'maximized')}>{ui(workspaceMode === 'maximized' ? 'restoreLayout' : 'maximize')}</button>
        </div>
        <div className="timeline-toolbar-group timeline-toolbar-view" aria-label={ui('timelineZoom')}>
          <button type="button" aria-label={ui('timelineZoomOut')} title={ui('zoomOut')} onClick={zoomTimelineOut}>−</button>
          <output aria-label={ui('zoomLevel')}>{percent(zoom)}</output>
          <button type="button" aria-label={ui('timelineZoomIn')} title={ui('zoomIn')} onClick={zoomTimelineIn}>+</button>
          <button type="button" aria-label={ui('fitWholeTimeline')} title={ui('fitTimeline')} aria-pressed={fitMode} onClick={fitTimeline}>{ui('fit')}</button>
        </div>
      </div>
    </div>
    {timelineNotice && <div
      className={`project-timeline-notice project-timeline-notice-${timelineNotice.kind}`}
      role={timelineNotice.kind === 'error' ? 'alert' : 'status'}
      aria-live={timelineNotice.kind === 'error' ? 'assertive' : 'polite'}
      aria-atomic="true"
    >{timelineNotice.message}</div>}
    <div className={`timeline-prototype-canvas${activeTool === 'blade' ? ' blade-tool-active' : ''}`} ref={canvasRef}
      tabIndex={-1}
      onPointerDownCapture={(event) => {
        // Sync the native drag origin before the library handles mousedown.
        const cursor = cursorRef.current;
        if (!cursor?.style.translate || !cursor.contains(event.target as Node)) return;
        timelineRef.current?.setTime(playhead.current);
        cursor.style.translate = '';
      }}
      onContextMenu={(event) => {
        setError(null);
        const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-prototype-action]') : null;
        const clipId = target?.dataset.prototypeAction;
        const row = event.target instanceof Element ? event.target.closest<HTMLElement>('.timeline-editor-edit-row') : null;
        const rows = canvasRef.current?.querySelectorAll<HTMLElement>('.timeline-editor-edit-row');
        const rowIndex = row && rows ? Array.from(rows).indexOf(row) : -1;
        const track = rowIndex >= 0 ? tracks[rowIndex] : undefined;
        if (!clipId && !track) return;
        event.preventDefault();
        if (clipId) {
          if (!selectedIds.includes(clipId)) selectClip(clipId);
        } else if (track) {
          clearSelection();
          setSelectedTrackId(track.id);
        }
        setClipContextMenuPosition(null);
        if (clipId) {
          setClipContextMenu({ x: event.clientX, y: event.clientY, target: { type: 'clip', id: clipId } });
          return;
        }
        const editArea = canvasRef.current?.querySelector<HTMLElement>('.timeline-editor-edit-area');
        const editBounds = editArea?.getBoundingClientRect();
        if (!track || !editBounds) return;
        const scrollLeft = readHorizontalScrollMetrics()?.scrollLeft ?? scrollLeftRef.current;
        const seconds = timelineContextPasteSeconds({
          clientX: event.clientX,
          editAreaLeft: editBounds.left,
          scrollLeft,
          startLeft: TIMELINE_START_LEFT,
          pixelsPerSecond,
          fps: project.fps,
        });
        setClipContextMenu({ x: event.clientX, y: event.clientY, target: { type: 'empty', trackId: track.id, seconds } });
      }}
      onMouseMove={(event) => updateBladeMarker(event.clientX, event.clientY)}
      onMouseLeave={() => { bladePointerRef.current = null; if (bladeMarkerRef.current) bladeMarkerRef.current.style.display = 'none'; }}>
      {tracks.length === 0 && <div className="timeline-empty-state" aria-hidden="true">
        <strong>{ui('emptyTimeline')}</strong>
        <span>{ui('dropMediaHere')}</span>
      </div>}
      <Timeline
        ref={timelineRef}
        style={{ height: '100%', width: '100%' }}
        editorData={grid.rows}
        effects={effects}
        scale={rulerStep}
        scaleWidth={pixelsPerSecond * rulerStep}
        startLeft={TIMELINE_START_LEFT}
        scaleSplitCount={10}
        minScaleCount={minScaleCount}
        maxScaleCount={maxScaleCount}
        disableDrag={disabled || activeTool === 'blade'}
        rowHeight={TIMELINE_ROW_HEIGHT}
        // Keep the library at one-pixel increments; project-frame quantization
        // is applied by planTimelineDrop. The ruler-derived grid was too coarse
        // for short clips and frame-level edits.
        gridSnap={false}
        dragLine={false}
        autoScroll
        enableRowDrag={!disabled && canEdit()}
        onRowDragStart={() => { activeTrackDragRef.current = true; cancelTrackDragRef.current = false; setError(null); }}
        onRowDragEnd={({ editorData }) => {
          activeTrackDragRef.current = false;
          if (cancelTrackDragRef.current || disabled || !canEdit()) {
            cancelTrackDragRef.current = false;
            setRowsRevision((revision) => revision + 1);
            if (!disabled && canEdit()) setError(ui('reorderCancelled'));
            return;
          }
          try {
            const candidate = reorderTimelineTracks(project, editorData.map((row) => row.id));
            commitTimelineChange(candidate);
            setError(null);
          } catch (cause) {
            setRowsRevision((revision) => revision + 1);
            setError(cause instanceof Error ? cause.message : ui('reorderFailed'));
          }
        }}
        onScroll={({ scrollLeft, scrollTop }) => {
          scrollLeftRef.current = readHorizontalScrollMetrics()?.scrollLeft ?? scrollLeft;
          scrollGuidesRef.current?.(scrollLeftRef.current);
          scrollTopRef.current = scrollTop;
          if (trackHeadersContentRef.current) trackHeadersContentRef.current.style.transform = `translateY(${-scrollTop}px)`;
          const pointer = bladePointerRef.current;
          if (pointer) updateBladeMarker(pointer.x, pointer.y);
        }}
        onChange={onChange}
        onCursorDragStart={() => { setError(null); onScrubbingChange?.(true); }}
        onCursorDrag={(seconds) => { const time = snapGuide(seconds); setTime(time); onPlayheadChange?.(time); }}
        onCursorDragEnd={(seconds) => {
          const time = Math.min(endSeconds, snapGuide(seconds));
          setTime(time);
          positionCursor(time);
          onPlayheadChange?.(time);
          onScrubbingChange?.(false);
        }}
        onClickTimeArea={(seconds) => {
          if (activeTool === 'blade') return false;
          placePlayheadAt(Math.min(snapGuide(seconds), endSeconds));
          setSelectedTrackId(null);
          // The library would otherwise overwrite the clamped seek with
          // the raw ruler position past the last frame.
          return false;
        }}
        onClickRow={(event, { row }) => {
          if (activeTool !== 'blade' && (!(event.target instanceof Element) || !event.target.closest('[data-prototype-action]'))) {
            clearSelection();
            setSelectedTrackId(row.id);
          }
        }}
        onClickActionOnly={(event, { action, time: clickedTime }) => {
          const intent = resolveTimelineActionClick(activeTool, action.id, clickedTime);
          if (intent.type === 'split') applySplitFromCurrentTool(intent.clipId, snapGuide(intent.time));
          else selectClip(intent.clipId, shouldToggleTimelineSelection(event));
        }}
        onActionMoveStart={({ action, row }) => {
          setError(null);
          cancelledActionRef.current = false;
          libraryRecognizedDragRef.current = false;
          activeGestureRef.current = 'move';
          activeActionRef.current = action.id;
          sourceTrackIdRef.current = row.id;
          fallbackStartRef.current = action.start;
          dragOriginStartSecondsRef.current = action.start;
          dragStartScrollLeftRef.current = scrollLeftRef.current;
          updateDropPreview(null);
          hoveredTrackRef.current = row.id;
          insertTrackIndexRef.current = null;
          hoveredClipRef.current = action.id;
          pointerRatioRef.current = null;
          pointerInsideTimelineRef.current = true;
        }}
        onActionMoveEnd={({ action, start }) => {
          const cancelled = cancelledActionRef.current || disabled || !canEdit();
          const swapTargetId = hoveredClipRef.current;
          const dragRecognized = libraryRecognizedDragRef.current
            && dragStartPointerXRef.current !== null && dragStartPointerYRef.current !== null
            && currentPointerXRef.current !== null && currentPointerYRef.current !== null
            && isTimelineDrag(dragStartPointerXRef.current, dragStartPointerYRef.current, currentPointerXRef.current, currentPointerYRef.current);
          // Re-resolve from the actual release point and final time reported by the library.
          // This avoids committing a stale preview after a fast pointer movement.
          const plan = exchangeMode ? null : createCurrentDropPlan(start);
          activeActionRef.current = null;
          sourceTrackIdRef.current = null;
          activeGestureRef.current = null;
          dragOriginStartSecondsRef.current = null;
          dragStartPointerXRef.current = null;
          currentPointerXRef.current = null;
          dragStartPointerYRef.current = null;
          currentPointerYRef.current = null;
          libraryRecognizedDragRef.current = false;
          cancelledActionRef.current = false;
          updateDropPreview(null);
          pointerInsideTimelineRef.current = false;
          hoveredTrackRef.current = null; hoveredClipRef.current = null; pointerRatioRef.current = null;
          if (cancelled) { setRowsRevision((revision) => revision + 1); setError(ui('moveCancelled')); return; }
          if (exchangeMode) {
            if (!swapTargetId || !shouldCommitClipExchange(exchangeMode, dragRecognized, action.id, swapTargetId)) {
              setRowsRevision((revision) => revision + 1);
              if (dragRecognized) setError(ui('swapCancelled'));
              return;
            }
            try {
              const next = swapTimelineClipContents(project, action.id, swapTargetId);
              commitTimelineChange(next);
              selectAfterEdit(next, [action.id]);
              setError(null);
            } catch (cause) {
              setRowsRevision((revision) => revision + 1);
              setError(cause instanceof Error ? cause.message : ui('swapFailed'));
            }
            return;
          }
          if (!plan) { setRowsRevision((revision) => revision + 1); setError(ui('dropCancelled')); return; }
          const outcome = commitTimelineDrop(project, action.id, plan);
          if (outcome.error) { setRowsRevision((revision) => revision + 1); setError(outcome.error); return; }
          commitTimelineChange(outcome.project); setError(null);
        }}
        onActionMoving={({ start }) => {
          fallbackStartRef.current = start;
          libraryRecognizedDragRef.current = true;
          if (exchangeMode) { updateSwapPreview(); return false; }
          const plan = createCurrentDropPlan(start);
          updateDropPreview(plan);
          // A false return cancels the library's drag transform. Always allow horizontal movement;
          // compatibility and collisions affect only the preview and the final release decision.
          return true;
        }}
        onActionResizeStart={({ action, dir }) => {
          setError(null);
          cancelledActionRef.current = false;
          activeGestureRef.current = 'resize';
          trimRef.current = { id: action.id, dir };
        }}
        onActionResizing={({ action, row, start, end, dir }) => {
          if (disabled || !canEdit() || cancelledActionRef.current) return false;
          const snapped = snappedTrim(action.id, dir, start, end);
          updateDropPreview(snapped === null ? null : {
            clipId: action.id, targetTrackId: row.id, targetTrackKind: action.effectId === 'audio' ? 'audio' : 'video',
            startSeconds: snapped.start, durationSeconds: snapped.end - snapped.start,
            snappedEdge: dir === 'right' ? 'end' : 'start', valid: true, error: null,
          });
          return snapped !== null || canSetTimelineClipRange(project, action.id, start, end).valid;
        }}
        onActionResizeEnd={() => {
          activeGestureRef.current = null;
          trimRef.current = null;
          cancelledActionRef.current = false;
          updateDropPreview(null);
        }}
        getActionRender={(action) => <TimelineActionContent
          action={action}
          clip={clipById.get(action.id)}
          media={mediaByClip.get(action.id)}
          selected={selectedIds.includes(action.id)}
          fps={project.fps}
          sessionId={sessionId}
          onSelect={() => selectClip(action.id)}
        />}
      />
      {guides.length > 0 && <ProjectTimelineGuides guides={guides} scrollRef={scrollGuidesRef}
        positionRef={scrollLeftRef} width={viewportWidth} scale={pixelsPerSecond} left={TIMELINE_START_LEFT} fps={project.fps}
        onSeek={(time) => placePlayheadAt(Math.min(endSeconds, time))}
        onEdit={(item) => { if (!disabled && canEdit()) setEditMarkerId(item.id); }} />}
      {editingMarker && shortcutsEnabled && <TimelineMarkerEditor key={editingMarker.id} marker={editingMarker}
        onClose={() => setEditMarkerId(null)} onSave={(name) => {
          if (disabled || !canEdit()) return;
          commitTimelineChange(setTimelineMarker(project, editingMarker.frame, name));
          setEditMarkerId(null);
        }} />}
      <div ref={exchangePreviewRef} className="timeline-exchange-preview" aria-hidden="true" />
      {clipContextMenu && menuTarget && createPortal(<div ref={clipContextMenuRef} className="timeline-clip-context-menu" role="menu" style={{ left: clipContextMenuPosition?.left ?? clipContextMenu.x, top: clipContextMenuPosition?.top ?? clipContextMenu.y, maxHeight: clipContextMenuPosition?.maxHeight ?? 'calc(100vh - 16px)', visibility: clipContextMenuPosition ? 'visible' : 'hidden' }} onPointerDown={(event) => event.stopPropagation()} onKeyDown={(event) => {
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'ArrowDown' ? (index + 1) % buttons.length
          : event.key === 'ArrowUp' ? (index - 1 + buttons.length) % buttons.length
            : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : -1;
        if (next >= 0 && buttons.length) { event.preventDefault(); buttons[next]?.focus(); }
      }}>
        {menuTarget.type === 'clip' ? <>
          {clipMenuClip && (clipMenuMedia?.media_type === 'video' || clipMenuMedia?.media_type === 'audio') && (() => {
            const audio = clipAudioSettings(clipMenuClip);
            return <>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={audio.muted}
                disabled={disabled || !canEdit()}
                onClick={() => { updateClipAudio(clipMenuClip.id, { muted: !audio.muted }); setClipContextMenu(null); }}
              >{audio.muted ? ui('unmuteClip') : ui('muteClip')}</button>
              <button
                type="button"
                role="menuitem"
                disabled={disabled || !canEdit()}
                onClick={(event) => {
                  const bounds = event.currentTarget.getBoundingClientRect();
                  setAudioVolumePanel({ target: { kind: 'clip', id: clipMenuClip.id }, left: Math.max(8, Math.min(window.innerWidth - 240, bounds.right + 6)), top: Math.max(8, Math.min(window.innerHeight - 120, bounds.top - 4)) });
                  setAudioVolumeDraft(null);
                  setClipContextMenu(null);
                }}
              >{ui('trackVolumeShort', { level: audio.volume_db })}</button>
            </>;
          })()}
          <button type="button" role="menuitem" disabled={disabled || !canEdit()} onClick={() => copyClips(selectedIds.includes(menuTarget.id) ? selectedIds : [menuTarget.id])}>{ui('copy')}</button>
          <button type="button" role="menuitem" disabled={disabled || !canEdit() || lockedIds.has(menuTarget.id)} onClick={() => cutClips(selectedIds.includes(menuTarget.id) ? selectedIds : [menuTarget.id])}>{ui('cut')}</button>
          <button type="button" role="menuitem" disabled={disabled || !canEdit() || !copiedClipsRef.current.length} onClick={pasteClipsAtPlayhead}>{ui('pasteAtPlayhead')}</button>
          <button type="button" role="menuitem" disabled={disabled || !canEdit() || lockedIds.has(menuTarget.id)} onClick={() => duplicateClips(selectedIds.includes(menuTarget.id) ? selectedIds : [menuTarget.id])}>{ui('duplicate')}</button>
          <button type="button" role="menuitem" disabled={disabled || !canEdit() || (() => { try { planTimelineClipSplit(project, menuTarget.id, playhead.current); return false; } catch { return true; } })()} onClick={() => applySplit(menuTarget.id, playhead.current)}>{ui('splitAtPlayhead')}</button>
          <button type="button" role="menuitem" disabled={disabled || !canEdit() || lockedIds.has(menuTarget.id)} onClick={() => { removeClips(selectedIds.includes(menuTarget.id) ? selectedIds : [menuTarget.id]); setClipContextMenu(null); }}>{ui('delete')}</button>
          <button type="button" role="menuitem" disabled={disabled || !canEdit() || !canRipple} title={ui('timelineRippleHint')}
            onClick={() => { removeClips(selectedIds.includes(menuTarget.id) ? selectedIds : [menuTarget.id], true); setClipContextMenu(null); }}>{ui('timelineRipple')}</button>
          <button type="button" role="menuitem" onClick={() => { revealMedia(menuTarget.id); setClipContextMenu(null); }}>{ui('findInLibrary')}</button>
        </> : menuTarget.type === 'empty' ? <>
          <button
            type="button"
            role="menuitem"
            title={ui('pasteAt', { value: timelineFramePositionLabel(menuTarget.seconds, project.fps, locale) })}
            disabled={disabled || !canEdit() || activeGestureRef.current !== null || !canPasteTimelineClipsOnTrack(project, copiedClipsRef.current, menuTarget.trackId)}
            onClick={() => pasteClipsAtPosition(menuTarget.seconds, menuTarget.trackId)}
          >{ui('pasteHere')}</button>
          <button
            type="button"
            role="menuitem"
            disabled={disabled || activeGestureRef.current !== null}
            onClick={() => placePlayheadAt(menuTarget.seconds)}
          >{ui('playheadHere')}</button>
        </> : <>
          <button type="button" role="menuitem" disabled={disabled || !canEdit()} onClick={() => { const next = onAddTrack?.('video'); if (next) commitTimelineChange(next); setClipContextMenu(null); }}>{ui('newVideoTrack')}</button>
          <button type="button" role="menuitem" disabled={disabled || !canEdit()} onClick={() => { const next = onAddTrack?.('audio'); if (next) commitTimelineChange(next); setClipContextMenu(null); }}>{ui('newAudioTrack')}</button>
          <button type="button" role="menuitem" disabled={disabled || !canEdit() || !selectedTrack} onClick={() => toggleTrackLock(menuTarget.id)}>
            {ui(selectedTrack?.locked ? 'timelineUnlock' : 'timelineLock', { value: selectedTrack?.name ?? '' })}</button>
          <button type="button" role="menuitem" disabled={disabled || !canEdit() || !selectedTrack || selectedTrack.locked} onClick={() => { requestTrackRemoval(menuTarget.id); setClipContextMenu(null); }}>{ui('deleteTrack')}</button>
        </>}
      </div>, document.body)}
      <div ref={bladeMarkerRef} className="timeline-blade-marker" aria-hidden="true" />
      <div
        className="timeline-track-header-layer"
        style={{ top: `${TIMELINE_RULER_HEIGHT}px` }}
        onWheel={(event) => {
          if (event.ctrlKey) return;
          event.preventDefault();
          if (event.shiftKey) {
            setTimelineScrollLeft((readHorizontalScrollMetrics()?.scrollLeft ?? scrollLeftRef.current) + event.deltaY);
          } else {
            const horizontalDelta = event.deltaX;
            if (horizontalDelta !== 0) setTimelineScrollLeft((readHorizontalScrollMetrics()?.scrollLeft ?? scrollLeftRef.current) + horizontalDelta);
            if (event.deltaY !== 0) timelineRef.current?.setScrollTop(scrollTopRef.current + event.deltaY);
          }
        }}
      >
        <div
          className="timeline-track-header-content"
          ref={trackHeadersContentRef}
          style={{ height: `${tracks.length * TIMELINE_ROW_HEIGHT}px` }}
        >{tracks.map((track, index) => {
          const isProjectTrack = project.timeline.tracks.some((candidate) => candidate.id === track.id);
          const label = timelineTrackDisplayName(track, tracks);
          const audioTrack = project.timeline.tracks.find((candidate) => candidate.id === track.id);
          const audio = trackAudioSettings(audioTrack ?? track);
          return <div
            key={track.id}
            data-timeline-track-id={track.id}
            data-locked={Boolean(track.locked)}
            className={`timeline-track-header timeline-track-header-${track.kind}${selectedTrackId === track.id ? ' selected' : ''}`}
            style={{ top: `${index * TIMELINE_ROW_HEIGHT}px`, height: `${TIMELINE_ROW_HEIGHT - TIMELINE_TRACK_INSERTION_GAP}px` }}
            title={`${label} · ${track.kind === 'audio' ? ui('audioTrack') : ui('videoTrack')}`}
            onContextMenu={(event) => {
              event.preventDefault();
              clearSelection();
              setSelectedTrackId(track.id);
              setClipContextMenuPosition(null);
              setClipContextMenu({ x: event.clientX, y: event.clientY, target: { type: 'track', id: track.id } });
            }}
          >
            <button
              type="button"
              className="timeline-track-select"
              aria-label={ui('selectItem', { value: label })}
              aria-pressed={selectedTrackId === track.id}
              onClick={() => { clearSelection(); setSelectedTrackId(track.id); }}
            >
              <span className="timeline-track-kind-icon" aria-hidden="true">{track.kind === 'audio' ? '♫' : '▧'}</span>
              <strong>{label}</strong>
            </button>
            {isProjectTrack && <div className="timeline-track-audio-controls" role="group" aria-label={ui('audioFor', { value: label })} onPointerDown={(event) => event.stopPropagation()}>
              <button type="button" className="timeline-track-lock" aria-label={ui(track.locked ? 'timelineUnlock' : 'timelineLock', { value: label })}
                aria-keyshortcuts={selectedTrackId === track.id ? ariaShortcut('lock-track') : undefined}
                title={hint('lock-track', ui(track.locked ? 'timelineUnlock' : 'timelineLock', { value: label }))}
                aria-pressed={Boolean(track.locked)} disabled={disabled || !canEdit()} onClick={() => toggleTrackLock(track.id)}>
                <svg aria-hidden="true" viewBox="0 0 16 16"><rect x="3" y="7" width="10" height="7" rx="1.5" />
                  <path d={track.locked ? 'M5 7V5a3 3 0 0 1 6 0v2' : 'M5 7V5a3 3 0 0 1 6 0'} /></svg>
              </button>
              <button type="button" className="timeline-track-audio-toggle" aria-label={ui(audio.muted ? 'unmuteTrack' : 'muteTrack', { name: label })} title={ui(audio.muted ? 'unmuteTrack' : 'muteTrack', { name: label })} aria-pressed={audio.muted} disabled={disabled || !canEdit() || track.locked} onClick={() => updateTrackAudio(track.id, { muted: !audio.muted })}>M</button>
              <button type="button" className="timeline-track-audio-toggle" aria-label={ui(audio.solo ? 'unsoloTrack' : 'soloTrack', { name: label })} title={ui(audio.solo ? 'unsoloTrack' : 'soloTrack', { name: label })} aria-pressed={audio.solo} disabled={disabled || !canEdit() || track.locked} onClick={() => updateTrackAudio(track.id, { solo: !audio.solo })}>S</button>
              <button
                type="button"
                className="timeline-track-audio-volume-button"
                aria-label={ui('volumeInDb', { value1: label, value2: audio.volume_db })}
                title={ui('volumeInDb', { value1: label, value2: audio.volume_db })}
                aria-expanded={audioVolumePanel?.target.kind === 'track' && audioVolumePanel.target.id === track.id}
                disabled={disabled || !canEdit() || track.locked}
                onClick={(event) => {
                  event.stopPropagation();
                  if (audioVolumePanel?.target.kind === 'track' && audioVolumePanel.target.id === track.id) {
                    setAudioVolumePanel(null);
                    return;
                  }
                  const bounds = event.currentTarget.getBoundingClientRect();
                  setAudioVolumePanel({ target: { kind: 'track', id: track.id }, left: Math.max(8, Math.min(window.innerWidth - 240, Math.max(8, bounds.right + 6))), top: Math.max(8, Math.min(window.innerHeight - 120, Math.max(8, bounds.top - 4))) });
                  setAudioVolumeDraft(null);
                }}
              >♫</button>
            </div>}
            {isProjectTrack && <button
              type="button"
              className="timeline-track-remove"
              title={ui('deleteNamedTrack', { name: label })}
              aria-label={ui('deleteNamedTrack', { name: label })}
              disabled={disabled || track.locked}
              onClick={(event) => { event.stopPropagation(); requestTrackRemoval(track.id); }}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>}
          </div>;
        })}</div>
      </div>
    </div>
    <div ref={trackGhostRef} aria-hidden="true" className="timeline-track-ghost" />
    <div ref={previewElementRef} aria-hidden="true" className="prototype-drop-preview" data-testid="prototype-drop-preview" />
    <div ref={mediaMarkerRef} aria-hidden="true" className="timeline-media-marker" />
    {pendingTrackRemoval && <div className="timeline-track-removal-backdrop">
      <section
        className="timeline-track-removal-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="timeline-track-removal-title"
        onKeyDown={(event) => { if (event.key === 'Escape') setPendingTrackRemoval(null); }}
      >
        <h3 id="timeline-track-removal-title">{ui('confirmDeleteNamedTrack', { name: pendingTrackRemoval.trackName })}</h3>
        <p>
          {count('removeTrackClipOne', 'removeTrackClipOther', pendingTrackRemoval.clipCount)}
        </p>
        <div className="timeline-track-removal-actions">
          <button type="button" onClick={() => setPendingTrackRemoval(null)}>{ui('cancel')}</button>
          <button type="button" className="danger" onClick={() => removeTrack(pendingTrackRemoval.trackId, true)}>
            {ui('deleteTrackAndClips')}
          </button>
        </div>
      </section>
    </div>}
    {audioVolumePanel && (() => {
      const target = audioVolumePanel.target;
      const key = audioTargetKey(target);
      const track = target.kind === 'track' ? project.timeline.tracks.find((candidate) => candidate.id === target.id) : undefined;
      const clip = target.kind === 'clip' ? project.timeline.tracks.flatMap((candidate) => candidate.clips).find((item) => item.id === target.id) : undefined;
      if ((target.kind === 'track' && !track) || (target.kind === 'clip' && !clip)) return null;
      const settings = track ? trackAudioSettings(track) : clipAudioSettings(clip!);
      const clipMedia = clip ? project.media.find((media) => media.id.toLowerCase() === clip.media_id.toLowerCase()) : undefined;
      const label = track ? ui('trackTarget', { value: timelineTrackDisplayName(track, tracks) }) : ui('clipTarget', { value: clipMedia?.name ?? clip?.id.slice(0, 8) ?? '' });
      const value = audioVolumeDraft?.targetKey === key ? audioVolumeDraft.value : settings.volume_db;
      const finish = (raw: string) => commitAudioVolume(target, Number(raw));
      return createPortal(<div
        className="timeline-track-volume-popover"
        role="group"
        aria-label={ui('volumeFor', { value: label })}
        style={{ left: `${audioVolumePanel.left}px`, top: `${audioVolumePanel.top}px` }}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <label htmlFor={`audio-volume-${target.kind}-${target.id}`}>{ui('volume')}{' '}<output>{value} dB</output></label>
        <input
          id={`audio-volume-${target.kind}-${target.id}`}
          type="range"
          min={MIN_TRACK_GAIN_DB}
          max={MAX_TRACK_GAIN_DB}
          step="1"
          value={value}
          aria-label={ui('volumeDecibelsLabel', { value: label })}
          onChange={(event) => setAudioVolumeDraft({ targetKey: key, value: Number(event.currentTarget.value) })}
          onPointerDown={(event) => setAudioVolumeDraft({ targetKey: key, value: Number(event.currentTarget.value) })}
          onPointerUp={(event) => finish(event.currentTarget.value)}
          onKeyDown={(event) => { if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') setAudioVolumeDraft({ targetKey: key, value: Number(event.currentTarget.value) }); }}
          onKeyUp={(event) => finish(event.currentTarget.value)}
          onBlur={(event) => { if (audioVolumeDraft?.targetKey === key) finish(event.currentTarget.value); }}
        />
        <div className="timeline-audio-volume-footer">
          <small>{ui('volumeScale')}</small>
          <button type="button" onClick={() => finish('0')} aria-label={ui('restoreVolume', { value: label })}>{ui('reset')}</button>
        </div>
      </div>, document.body);
    })()}
  </div>;
}
