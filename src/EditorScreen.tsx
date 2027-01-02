import OperationErrorContent from './OperationErrorContent';
import { presentOperationError } from './operationErrorPresentation';
import { FREE_SESSION_NAME } from './homeMessages';
import type { InterfaceText } from './interfaceMessages';

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CommandPalette, ShortcutEditor, type Command } from './EditorTools';
import ActivityCenter, { ActivityTrigger } from './ActivityCenter';
import { recordNotice } from './analysisTaskStatus';
import { useProgramDisplay } from './useProgramDisplay';
import type { CSSProperties } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { listen } from '@tauri-apps/api/event';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { getCurrentWindow } from '@tauri-apps/api/window';
import './EditorScreen.css';
import ProjectCreation, { createProjectInFolder, projectNameError, ProjectDialog } from './ProjectCreation';
import { projectExportDimensions, type ProjectFormat } from './projectFormat';
import { MediaDependencyControls, type MediaDependencyState } from './DependencySetup';
import { playableMediaUrl } from './playableMedia';
import AnalysisTaskIndicator from './AnalysisTaskIndicator';
import type { AnalysisMode } from './AnalysisWorkspace';
import { insertShotSequence, type InsertShots } from './derushInsertion';
import { queueTimelineThumbnailTask } from './timelineThumbnailQueue';
import { observePreviewVisibility } from './previewVisibility';
import type { MontagePlan, StudioMark } from './automaticMontage';
import { validateTimelineDocument } from './timelineEditorAdapter';
import amvMascotLogo from './assets/branding/amv-studio-mascot-ui.png';
import amvFullLogo from './assets/branding/amv-studio-logo.png';
import { presentExportError } from './exportErrorPresentation';
import { exportMessages } from './exportMessages';
import { useExportReview, type ExportPosition } from './exportReview';
import { analysisMessages } from './analysisMessages';
import { useInterfaceLocalizer, useInterfaceText, useLocale } from './LocaleProvider';
import { createLocalizer, type Locale } from './localization';
import { agentMessages } from './agentMessages';
import { publishMontageAgentEdit, type AgentSurface } from './agentWorkspace';
import { getAnalysisTask, publishAnalysisNotice, setAnalysisTask } from './analysisTaskStatus';
import { changedMediaPaths } from './mediaRelink';
import { remapStoredStudioProject } from './studioProjectState';
import {
  allowVideoPreview,
  allowAudioPreview,
  allowImagePreview,
  createMediaReferences,
  refreshProjectMedia,
  pickSessionMedia,
  generateProxyVideo,
  cancelProxyVideo,
  createProjectFromDocumentAtPath,
  discardProjectRecovery,
  exportTimelineMp4,
  exportEditableTimeline,
  type EditableTimelineFormat,
  type EditableTimelineResult,
  detectH264Hardware,
  prepareTimelineExport,
  cancelTimelineExport,
  saveProjectRecovery,
  errorMessage,
  getImageThumbnail,
  getVideoThumbnail,
  openProjectAtPath,
  openProjectFolder,
  saveProjectSession,
} from './projectApi';
import type {
  MediaReference,
  ProjectDocument,
  ProjectRecoveryWriteResponse,
  ProjectSessionInfo,
  ProjectSessionResponse,
  TimelineExportProgress,
  TimelineExportResult,
  H264EncoderChoice,
  ExportVideoQuality,
  AvailableH264Encoder,
  TimelineClip,
} from './projectApi';
import {
  calculateFrameStepTime,
  clampPreviewTime,
  formatPreviewTime,
  getFrameDuration,
  INITIAL_PREVIEW_AUDIO_STATE,
  isInteractivePreviewTarget,

  shouldIgnorePreviewShortcut, resolvePreviewShortcut,
  PREVIEW_PLAYBACK_RATES,
  previewHoldFrameStride,
  setPreviewVolume,
  togglePreviewMute,
} from './previewCommands';
import type { PreviewAudioState, PreviewCommand } from './previewCommands';
import ProjectTimeline, { type ProjectTimelineHandle } from './ProjectTimeline';
import { normalizeMediaPath, planMediaImport, readablePath } from './mediaImport';
import {
  DEFAULT_MEDIA_LIBRARY_PREFERENCES,
  filterAndSortMedia,
  groupMediaByVirtualFolders,
  readMediaLibraryPreferences,
  writeMediaLibraryPreferences,
  type MediaLibraryPreferences,
  type MediaLibraryTypeFilter,
  type MediaLibraryUsageFilter,
} from './mediaLibrary';
import MontageMonitor from './MontageMonitor';
import { useClipInspector } from './ClipInspector';
import { createTimelineMonitorClock } from './timelineMonitorClock';
import { fitPreviewFrame, samePreviewFrameSize } from './previewFrameLayout';
import type { PreviewFrameSize } from './previewFrameLayout';
import { editorShortcuts, resolveEditorCommand, subscribeShortcuts, getShortcuts, ariaShortcut, type EditorCommand } from './editorShortcuts';
import { addMediaAtTime, createTimelineTrack, countClipsForMedia, planMediaInsertion, removeMediaAndClips } from './timelineOperations';
import { clampTimelineTime, timelineCutTarget, timelineDurationSeconds, timelineMarkerTarget, timelinePlaybackResumeTime, timelineSelectionSeekTarget, timelineTimeAtClock } from './timelinePlayback';
import { isTimelineDrag } from './timelineDrag';
import { RecoveryGeneration } from './recoveryGeneration';
import { projectFrameRate, projectFramesToSeconds } from './frameRate.js';
import {
  getWorkspaceTimelineMaxHeight,
  getWorkspaceTimelineTargetHeight,
  clampWorkspaceTimelineHeight,
  minimumWorkspaceMainHeight,
  MIN_WORKSPACE_TIMELINE_HEIGHT,
  NORMAL_WORKSPACE_TIMELINE_MAX_HEIGHT,
} from './timelineWorkspace';
import type { TimelineWorkspaceMode } from './timelineWorkspace';
import { readTimelineWorkspacePreference, writeTimelineWorkspacePreference, readPanelSizes, savePanelSizes } from './timelineWorkspacePreference';
import {
  clampPreviewNavigation,
  fitPreviewNavigation,
  MAX_PREVIEW_ZOOM,
  MIN_PREVIEW_ZOOM,
  INITIAL_PREVIEW_NAVIGATION,
  panPreviewBy,
  resetPreviewNavigation,
  zoomPreviewAtPoint,
} from './previewNavigation';

interface Props {
  project: ProjectDocument | null;
  session: ProjectSessionInfo | null;
  mediaDependencies: MediaDependencyState;
  onProjectChanged: (project: ProjectDocument) => void;
  onProjectOpened: (session: ProjectSessionResponse) => Promise<void>;
  onSaved: () => void;
  recoveryId: string | null;
  recoveryCapturedAt?: number;
  recovered: boolean;
  recoveredSourceChanged: boolean;
  onRecoveryResolved: () => void;
  onBack: () => Promise<void>;
  onDerushHost: (host: HTMLDivElement | null) => void;
  derushInsert: React.RefObject<InsertShots | null>;
  derushCutsSettings: React.RefObject<((section?: 'cuts' | 'images') => void) | null>;
}

interface DragState {
  pointerId: number;
  startPosition: number;
  startSize: number;
}

type DropHoverTarget = 'media' | 'workspace' | null;
type EditorMenuId = 'file' | 'edit' | 'clip' | 'view' | 'help';
const montageMenus: EditorMenuId[] = ['file', 'edit', 'clip', 'view', 'help'];
const analysisMenus: EditorMenuId[] = ['file', 'help'];
type ProxyItemState = { status: 'pending' | 'ready' | 'error'; requestId?: string; path?: string; enabled?: boolean; error?: string };
const proxyStatusLabel = (ui: InterfaceText, state?: ProxyItemState) => !state ? null
  : state.status === 'pending' ? ui('proxyPreparing')
    : state.status === 'error' ? ui('proxyUnavailable')
      : state.enabled ? ui('proxyActive') : ui('proxyAvailable');

interface EditorMenuItem {
  label: string;
  paletteOnly?: boolean;
  shortcut?: string;
  disabled?: boolean;
  separator?: boolean;
  onSelect?: () => void;
}

const isTextEditingTarget = (element: Element | null) =>
  Boolean(element?.closest('input, textarea, select, [contenteditable], [role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"]'));

const nativeCloseHandlers = new Set<() => void>();
let nativeCloseSubscription: Promise<() => void> | null = null;
let nativeCloseUnlisten: (() => void) | null = null;

const subscribeToNativeClose = (handler: () => void) => {
  nativeCloseHandlers.add(handler);
  let subscription = nativeCloseSubscription;

  if (!subscription) {
    subscription = Promise.resolve().then(() =>
      getCurrentWindow().onCloseRequested((event) => {
        if (nativeCloseHandlers.size === 0) return;
        event.preventDefault();
        for (const activeHandler of nativeCloseHandlers) activeHandler();
      }),
    );
    nativeCloseSubscription = subscription;

    void subscription.then((unlisten) => {
      if (nativeCloseSubscription !== subscription) {
        unlisten();
        return;
      }
      nativeCloseUnlisten = unlisten;
      if (nativeCloseHandlers.size === 0) {
        unlisten();
        nativeCloseUnlisten = null;
        nativeCloseSubscription = null;
      }
    }).catch(() => {
      if (nativeCloseSubscription === subscription) nativeCloseSubscription = null;
    });
  }

  return {
    ready: subscription.then(() => undefined),
    dispose: () => {
      nativeCloseHandlers.delete(handler);
      if (nativeCloseHandlers.size === 0 && nativeCloseUnlisten) {
        nativeCloseUnlisten();
        nativeCloseUnlisten = null;
        nativeCloseSubscription = null;
      }
    },
  };
};

const VIDEO_EXTENSIONS = [
  'mp4',
  'mkv',
  'mov',
  'avi',
  'webm',
  'm4v',
  'ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'flv', 'wmv',
];

const AUDIO_EXTENSIONS = [
  'wav',
  'mp3',
  'flac',
  'aac',
  'm4a',
  'ogg',
  'opus', 'aiff', 'aif', 'wma',
];

const IMAGE_EXTENSIONS = [
  'png',
  'jpg',
  'jpeg',
  'webp',
  'bmp',
  'gif',
  'tif', 'tiff', 'avif',
];

const SUPPORTED_MEDIA_EXTENSIONS = new Set([
  ...VIDEO_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  ...IMAGE_EXTENSIONS,
]);

const getPathExtension = (path: string) =>
  path.split(/[\\/]/).pop()?.split('.').pop()?.toLowerCase() ?? '';

const getFileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

const mediaThumbnailRequests = new Map<string, Promise<string>>();

const requestMediaThumbnailUrl = (
  mediaType: 'image' | 'video',
  path: string,
  sessionId: string,
) => {
  const key = JSON.stringify([mediaType, sessionId, path]);
  const pending = mediaThumbnailRequests.get(key);
  if (pending) return pending;

  const request = queueTimelineThumbnailTask(() => mediaType === 'image'
    ? getImageThumbnail(path, sessionId)
    : getVideoThumbnail(path, sessionId), () => -1);
  mediaThumbnailRequests.set(key, request);
  void request.then(
    () => {
      if (mediaThumbnailRequests.get(key) === request) mediaThumbnailRequests.delete(key);
    },
    () => {
      if (mediaThumbnailRequests.get(key) === request) mediaThumbnailRequests.delete(key);
    },
  );
  return request;
};

interface MediaThumbnailProps {
  media: MediaReference;
  sessionId?: string;
  view: 'grid' | 'list';
}

const MediaThumbnail = memo(function MediaThumbnail({ media, sessionId, view }: MediaThumbnailProps) {
  const ui = useInterfaceText();
  const thumbnailElementRef = useRef<HTMLDivElement | HTMLImageElement>(null);
  const [thumbnailUrl, setThumbnailUrl] = useState<string | null>(null);
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const supportsThumbnail = media.media_type === 'image' || media.media_type === 'video';
  const setThumbnailElement = (element: HTMLDivElement | HTMLImageElement | null) => {
    thumbnailElementRef.current = element;
  };

  useEffect(() => {
    if (!sessionId || !supportsThumbnail || media.missing || !thumbnailElementRef.current) return;
    let active = true;
    const element = thumbnailElementRef.current;
    const stop = observePreviewVisibility(element, element.closest('.media-list'), (visible) => {
      if (!visible || !active) return;
      stop?.();
      const thumbnailRequest = media.media_type === 'image'
        ? requestMediaThumbnailUrl('image', media.path, sessionId)
        : requestMediaThumbnailUrl('video', media.path, sessionId);
      void thumbnailRequest
        .then((url) => {
          if (active) setThumbnailUrl(url);
        })
        .catch(() => {
          if (active) setThumbnailFailed(true);
        });
    });

    return () => {
      active = false;
      stop?.();
    };
  }, [media.media_type, media.missing, media.path, sessionId, supportsThumbnail]);

  if (thumbnailUrl && !thumbnailFailed && !media.missing) {
    return (
      <img
        draggable={false}
        ref={setThumbnailElement}
        className={`media-thumbnail media-thumbnail-${view} media-thumbnail-${media.media_type}`}
        src={thumbnailUrl}
        alt=""
        loading="lazy"
        title={media.name}
        onError={() => setThumbnailFailed(true)}
      />
    );
  }

  if (!supportsThumbnail) {
    return (
      <div
        className={`media-item-icon media-audio-icon media-thumbnail-placeholder media-thumbnail-${view}`}
        aria-hidden="true"
      >
        ♫
      </div>
    );
  }

  return (
    <div
      ref={setThumbnailElement}
      className={`media-item-icon media-thumbnail-placeholder media-thumbnail-${view} media-thumbnail-${media.media_type}`}
      title={media.missing ? ui('missingFile') : thumbnailFailed ? ui('thumbnailUnavailable') : ui('thumbnailLoading')}
      aria-label={media.missing ? ui('missingFile') : ui('thumbnailUnavailable')}
    >
      {media.media_type === 'video' ? '▣' : '▧'}
    </div>
  );
});

const formatMediaDuration = (ui: InterfaceText, duration?: number) => {
  if (duration === undefined || !Number.isFinite(duration) || duration < 0) return ui('unknownDuration');
  const totalSeconds = Math.floor(duration);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
};

const MIN_MEDIA_WIDTH = 180;
const EMPTY_MEDIA: MediaReference[] = [];
const MAX_MEDIA_WIDTH = 520;
const MIN_PREVIEW_WIDTH = 400;
// 43px heading + 32px ruler + two 64px essential tracks + 2px borders.
// 43 px heading, 32 px ruler, 10 px gutter, two 64 px rows, borders and scrollbar.
const SPLITTER_SIZE = 6;
const EXPORT_CADENCES = [
  ['24000/1001', 23.976], ['24', 24], ['25', 25],
  ['30000/1001', 29.97], ['30', 30], ['50', 50],
  ['60000/1001', 59.94], ['60', 60], ['120', 120],
] as const;

const mediaExtension = (path: string) => path.split('.').pop()?.toUpperCase() ?? '';

const clamp = (value: number, min: number, max: number): number => {
  return Math.min(Math.max(value, min), Math.max(min, max));
};

const getSavedProjectSnapshot = (document: ProjectDocument | null) => {
  if (!document) return null;
  return JSON.stringify({
    ...document,
    media: document.media.map(({ missing: _missing, ...reference }) => reference),
  });
};

type ExportPhase = 'idle' | 'preparing' | 'checkingSources' | 'mixingAudio' | 'encoding' | 'verifying' | 'cancelling' | 'cancelled' | 'finalizing';
type ExportTiming = { started: number; encodingStarted: number; advanced: number };

type ImportProgress = { started: number; total: number; completed: () => number; controller: AbortController };

function MediaImportProgress({ progress }: { progress: ImportProgress }) {
  const { t, duration } = useInterfaceLocalizer();
  const [now, setNow] = useState(progress.started);
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    setStopping(false);
    setNow(progress.started);
    // Sample native metadata updates in this small panel only. A large import
    // can otherwise re-render the editor for every group of three files.
    const timer = window.setInterval(() => setNow(performance.now()), 500);
    return () => window.clearInterval(timer);
  }, [progress]);
  const elapsed = (now - progress.started) / 1000;
  if (elapsed < 0.4) return null;
  const completed = progress.completed();
  const label = t('importMedia');
  return <div className="media-import-progress" role="status">
    <span>{t('activityProgress', { label, completed, total: progress.total })}</span>
    <span aria-live="off">{t('elapsedTime')} {duration(elapsed)}</span>
    <button type="button" disabled={stopping} onClick={() => {
      setStopping(true);
      progress.controller.abort();
    }}>{t(stopping ? 'cancelling' : 'cancel')}</button>
    <progress max={progress.total} value={completed} aria-label={label} />
  </div>;
}

function ExportProgressStatus({ locale, phase, progress, timing }: {
  locale: Locale;
  phase: ExportPhase;
  progress: number;
  timing: ExportTiming;
}) {
  const { t, duration, percent } = useMemo(() => createLocalizer(locale, exportMessages), [locale]);
  const [clock, setClock] = useState(() => performance.now());
  useEffect(() => {
    const timer = window.setInterval(() => setClock(performance.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const now = Math.max(clock, timing.advanced);
  const elapsed = (now - timing.started) / 1_000;
  const sampleAge = (now - timing.advanced) / 1_000;
  const measuredTime = (timing.advanced - timing.encodingStarted) / 1_000;
  const remaining = phase === 'encoding' && progress >= 0.03 && progress < 0.99
    && measuredTime >= 3 && sampleAge < 8
    ? Math.max(1, Math.ceil(measuredTime * (1 - progress) / progress))
    : null;
  const determinate = phase === 'checkingSources' || phase === 'encoding';
  const displayedProgress = phase === 'encoding' ? Math.min(0.99, progress) : progress;

  return <div className="editor-export-progress" role="status" aria-live="polite">
    <div><span>{t(phase === 'idle' || phase === 'cancelled' ? 'preparing' : phase)}</span>
      {determinate && <strong>{percent(displayedProgress)}</strong>}
    </div>
    <progress max={100} value={determinate ? Math.round(displayedProgress * 100) : undefined} aria-label={t('progress')} />
    <div aria-live="off">
      <span>{t('elapsed', { duration: duration(elapsed) })}</span>
      {remaining !== null && <span>{t('remaining', { duration: duration(remaining) })}</span>}
    </div>
    {phase === 'encoding' && sampleAge >= 60 && <p className="editor-export-note">{t('stalled')}</p>}
  </div>;
}

// The transport refreshes the editor frequently. Keep the timeline's event
// handlers stable while always dispatching to the last committed editor state.
function useEditorEvent<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
  const latest = useRef(handler);
  useLayoutEffect(() => { latest.current = handler; });
  return useCallback((...args: Args) => latest.current(...args), []);
}

const loadSettings = () => import('./SettingsScreen');
const loadStudio = () => import('./AnalysisWorkspace');
const loadRelinkDialog = () => import('./RelinkMediaDialog');

// Keep a loaded workspace alive for its session, and ignore imports that
// finish after the user has left it. A failed import must not unmount the edit.
function useEditorView<T>(load: () => Promise<{ default: T }>, key: string | undefined, requested: boolean, onError: () => void) {
  const [view, setView] = useState<{ key: string; component: T }>();
  const component = view?.key === key ? view?.component : undefined;
  const fail = useEditorEvent(onError);
  useEffect(() => {
    if (!requested || component || !key) return;
    let active = true;
    void load().then(({ default: next }) => {
      if (active) setView({ key, component: next });
    }).catch(() => { if (active) fail(); });
    return () => { active = false; };
  }, [requested, component, key, load, fail]);
  return component;
}

const EditorScreen = ({
  project,
  session: workspaceSession,
  mediaDependencies,
  onProjectChanged,
  onProjectOpened,
  onSaved,
  recoveryId,
  recoveryCapturedAt,
  recovered,
  recoveredSourceChanged,
  onRecoveryResolved,
  onBack,
  onDerushHost,
  derushInsert,
  derushCutsSettings,
}: Props) => {
  const session = workspaceSession?.path ? workspaceSession : null;
  const { t: ui, count: uiCount, percent, preciseNumber, seconds } = useInterfaceLocalizer();
  const { locale } = useLocale();
  const exportLanguage = useMemo(() => createLocalizer(locale, exportMessages), [locale]);
  const { count: mediaCount } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const { t: agentText } = useMemo(() => createLocalizer(locale, agentMessages), [locale]);
  const { t: exportText } = exportLanguage;
  const [name, setName] = useState('');
  const pendingProjectFormat = useRef<ProjectFormat>({ resolution: '1080p', fps: 30 });

  const [showSettings, setShowSettings] = useState(false);
  const [showApplicationSettings, setShowApplicationSettings] = useState<boolean | 'cuts' | 'images' | 'music' | 'agent'>(false);
  const [openEditorMenu, setOpenEditorMenu] = useState<EditorMenuId | null>(null);
  const [showKeyboardShortcuts, setShowKeyboardShortcuts] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const shortcuts = useSyncExternalStore(subscribeShortcuts, getShortcuts);
  const commandKeys = useMemo(() => new Map(editorShortcuts(locale, shortcuts).map(s => [s.id, s.keys])), [locale, shortcuts]);
  const keyOf = (id: EditorCommand) => commandKeys.get(id) ?? '';
  const fr = locale === 'fr';
  const toolsOpen = showKeyboardShortcuts || paletteOpen || activityOpen;
  const [showAbout, setShowAbout] = useState(false);
  const [relink, setRelink] = useState<{ project: ProjectDocument; sessionId: string }>();
  const RelinkDialog = useEditorView(loadRelinkDialog, 'relink', !!relink, () => {
    setRelink(undefined);
    publishAnalysisNotice({ state: 'error', message: ui('relinkFailed') });
  });
  const [checkingMedia, setCheckingMedia] = useState(false);
  const studioPathsRef = useRef<(() => Set<string>) | null>(null);
  const studioSelectionRef = useRef<readonly string[] | null>(null);
  const [showExportDialog, setShowExportDialog] = useState(false);
  const [projectContextMenu, setProjectContextMenu] = useState<{ left: number; top: number } | null>(null);
  const [mediaProxyContextMenu, setMediaProxyContextMenu] = useState<{ mediaId: string; left: number; top: number } | null>(null);
  const [analysisMode, setAnalysisMode] = useState<AnalysisMode | null>(null);
  const menuIds = analysisMode ? analysisMenus : montageMenus;
  const [agentSessions, setAgentSessions] = useState<Partial<Record<AgentSurface, string>>>({});
  const agentSurface = analysisMode === 'automatic' ? 'studio' : 'montage';
  const agentOpen = Boolean(session && agentSessions[agentSurface] === session.session_id);
  const setAgentOpen = (open: boolean) => setAgentSessions((current) => ({
    ...current, [agentSurface]: open ? session?.session_id : undefined,
  }));
  const [montageAgentHost, setMontageAgentHost] = useState<HTMLDivElement | null>(null);
  const montageAgentVisible = agentOpen && analysisMode === null && !showApplicationSettings;
  const analysisContext = useRef({ project, session: workspaceSession, analysisMode });
  analysisContext.current = { project, session: workspaceSession, analysisMode };
  const [outputFormat, setOutputFormat] = useState<'mp4' | EditableTimelineFormat>('mp4');
  const editable = outputFormat !== 'mp4';
  const [exchangeResult, setExchangeResult] = useState<EditableTimelineResult | null>(null);
  const [advancedExport, setAdvancedExport] = useState(false);
  const [exportPath, setExportPath] = useState<string | null>(null);
  const [choosingExportPath, setChoosingExportPath] = useState(false);
  const exportPickerOpen = useRef(false);
  const exportFeedback = useRef<HTMLDivElement>(null);
  const exportPathInput = useRef<HTMLInputElement>(null);
  const [exporting, setExporting] = useState(false);
  const [exportPhase, setExportPhase] = useState<ExportPhase>('idle');
  const exportTimes = useRef<ExportTiming>({ started: 0, encodingStarted: 0, advanced: 0 });
  const exportRequestRef = useRef<{ id: string; registered: boolean; cancelling: boolean } | null>(null);
  const [exportProgress, setExportProgress] = useState(0);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportDiagnosticsNotice, setExportDiagnosticsNotice] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<TimelineExportResult | null>(null);
  const [exportEncoder, setExportEncoder] = useState<H264EncoderChoice>('auto');
  const [exportQuality, setExportQuality] = useState<ExportVideoQuality>('standard');
  const [exportBitrateMode, setExportBitrateMode] = useState('auto');
  const [exportBitrate, setExportBitrate] = useState('12');
  const [exportCadence, setExportCadence] = useState('');
  const [exportAudioEnabled, setExportAudioEnabled] = useState(true);
  const [stopAtLastPicture, setStopAtLastPicture] = useState(false);
  const lastExportSession = useRef<string | undefined>(undefined);
  const [exportAudioBitrate, setExportAudioBitrate] = useState(192);
  const [exportAudioRate, setExportAudioRate] = useState(48000);
  const [exportResolution, setExportResolution] = useState('project');
  const [exportWidth, setExportWidth] = useState('1920');
  const [exportHeight, setExportHeight] = useState('1080');
  const [availableExportEncoders, setAvailableExportEncoders] = useState<AvailableH264Encoder[]>([]);
  const [encoderDetectionLoading, setEncoderDetectionLoading] = useState(false);
  const [encoderDetectionError, setEncoderDetectionError] = useState<string | null>(null);
  const encoderDetectionRef = useRef<{
    ready: boolean;
    pending: Promise<AvailableH264Encoder[]> | null;
  }>({ ready: false, pending: null });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [closeProtectionStatus, setCloseProtectionStatus] = useState<
    'pending' | 'ready' | 'error'
  >('pending');
  const [closeProtectionAttempt, setCloseProtectionAttempt] = useState(0);
  const [closeProtectionError, setCloseProtectionError] = useState<string | null>(null);

  // Keep the Studio draft and agent conversation mounted after first use,
  // without loading either feature when opening a manual edit.
  const needsStudio = analysisMode === 'automatic' || montageAgentVisible;
  const AnalysisWorkspace = useEditorView(loadStudio, workspaceSession?.session_id, needsStudio, () => {
    setAnalysisMode(null);
    setAgentSessions({});
    setError(ui('studioRenderFailed'));
  });
  const SettingsScreen = useEditorView(loadSettings, 'settings', Boolean(showApplicationSettings), () => {
    setShowApplicationSettings(false);
    setError(`${ui('appSettings')} — ${ui('unexpectedError')}`);
  });

  // Playback updates the editor clock without changing the immutable document.
  const projectSnapshot = useMemo(() => getSavedProjectSnapshot(project), [project]);
  const savedSnapshotRef = useRef(recovered ? null : projectSnapshot);
  const directionDuringSave = useRef<{ value: ProjectDocument['studio_direction'] } | null>(null);
  const recoveryIdRef = useRef<string | null>(recoveryId);
  const [recoveryStatus, setRecoveryStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoverySourceConflict, setRecoverySourceConflict] = useState(recoveredSourceChanged);
  const recoveryWriteInFlightRef = useRef(false);
  const recoveryWritePromiseRef = useRef<Promise<void> | null>(null);
  const recoveryGenerationRef = useRef(new RecoveryGeneration());
  // A restored copy already protects this revision. Preserve its timestamp
  // for a manual save that can precede the first autosave after restoration.
  const lastRecoveryRef = useRef<{ snapshot: string; sessionId?: string; copy: ProjectRecoveryWriteResponse } | null>(
    recovered && recoveryId && recoveryCapturedAt !== undefined && projectSnapshot
      ? { snapshot: projectSnapshot, sessionId: session?.session_id, copy: { recovery_id: recoveryId, captured_at: recoveryCapturedAt } }
      : null,
  );
  const queuedRecoveryRef = useRef<{
    document: ProjectDocument; snapshot: string; sessionId?: string; generation: number; dirty: boolean;
  } | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [importProgress, setImportProgress] = useState<ImportProgress>();
  const [dropHoverTarget, setDropHoverTarget] = useState<DropHoverTarget>(null);
  const [initialLibrary] = useState(() => project?.id ? readMediaLibraryPreferences(project.id) : DEFAULT_MEDIA_LIBRARY_PREFERENCES);
  const [preferencesProjectId, setPreferencesProjectId] = useState(project?.id);
  const [mediaView, setMediaView] = useState<MediaLibraryPreferences['view']>(initialLibrary.view);
  const [mediaTypeFilter, setMediaTypeFilter] = useState<MediaLibraryTypeFilter>(initialLibrary.typeFilter);
  const [mediaUsageFilter, setMediaUsageFilter] = useState<MediaLibraryUsageFilter>(initialLibrary.usageFilter);
  const [mediaThumbnailScale, setMediaThumbnailScale] = useState(initialLibrary.thumbnailScale);
  const [mediaSearch, setMediaSearch] = useState('');
  const [mediaFolders, setMediaFolders] = useState(initialLibrary.virtualFolders);
  const [mediaFolderById, setMediaFolderById] = useState(initialLibrary.folderByMediaId);
  const [collapsedMediaFolders, setCollapsedMediaFolders] = useState(initialLibrary.collapsedFolders);
  const [selectedLibraryMediaIds, setSelectedLibraryMediaIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedMediaId, setSelectedMediaId] = useState<string | null>(null);
  const [timelineSourceMediaId, setTimelineSourceMediaId] = useState<string | null>(null);
  const [revealMediaId, setRevealMediaId] = useState<string>();
  const [agentSelectedClip, setAgentSelectedClip] = useState<string>();
  const pointerMediaDragRef = useRef<{ id: string; pointerId: number; x: number; y: number; active: boolean } | null>(null);
  const suppressMediaClickRef = useRef(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState<'montage' | 'media'>('montage');
  const [previewRate, setPreviewRate] = useState<number>(1);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [previewCurrentTime, setPreviewCurrentTime] = useState(0);
  const [previewDuration, setPreviewDuration] = useState<number | null>(null);
  const [videoResolution, setVideoResolution] = useState<string | null>(null);
  const [previewAudio, setPreviewAudio] = useState<PreviewAudioState>(INITIAL_PREVIEW_AUDIO_STATE);
  const [montageTime, setMontageTime] = useState(0);
  const [montagePlaying, setMontagePlaying] = useState(false);
  const [montageGateReady, setMontageGateReady] = useState(true);
  const [montageScrubbing, setMontageScrubbing] = useState(false);
  const [montageSeekRevision, setMontageSeekRevision] = useState(0);
  const [montageError, setMontageError] = useState<string | null>(null);
  const [proxyItems, setProxyItems] = useState<Record<string, ProxyItemState>>({});
  const proxyItemsRef = useRef(proxyItems);
  const cancelledProxyRequests = useRef(new Set<string>());
  proxyItemsRef.current = proxyItems;
  const proxySources = useMemo(() => Object.fromEntries(Object.entries(proxyItems).filter(([, item]) => item.enabled && item.path).map(([id, item]) => [id, item.path!])), [proxyItems]);
  const proxySessionRef = useRef(session?.session_id);
  proxySessionRef.current = session?.session_id;
  useEffect(() => {
    setProxyItems({});
    setMediaProxyContextMenu(null);
    return () => { for (const item of Object.values(proxyItemsRef.current)) if (item.requestId) void cancelProxyVideo(item.requestId); };
  }, [session?.session_id]);
  const [montageMonitorClock] = useState(() => createTimelineMonitorClock());
  const [previewNavigation, setPreviewNavigation] = useState(INITIAL_PREVIEW_NAVIGATION);
  const [previewPanning, setPreviewPanning] = useState(false);
  const previewMediaRef = useRef<HTMLMediaElement>(null);
  const previewKeyboardHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  const heldArrowRef = useRef<{ key: string; frame: number } | null>(null);
  const heldStepRef = useRef<(direction: -1 | 1, frames: number) => boolean>(() => false);
  const previewWheelHandlerRef = useRef<(event: WheelEvent) => void>(() => undefined);
  const previewPanDragRef = useRef<{
    pointerId: number;
    lastX: number;
    lastY: number;
  } | null>(null);
  const previewRequestRef = useRef(0);
  const montageTimeRef = useRef(0);
  const montageClockRef = useRef({ baseTime: 0, startedAt: 0 });
  const montageReadoutUpdateRef = useRef(0);
  const resumeAfterScrubRef = useRef(false);
  const [showCloseConfirmation, setShowCloseConfirmation] = useState(false);
  const keepEditing = () => {
    pendingNavigationRef.current = null;
    setShowCloseConfirmation(false);
  };
  const activeMediaOperation = useRef<'create' | 'import' | 'open' | 'save' | null>(null);
  const markProjectSaved = (document: ProjectDocument) => {
    savedSnapshotRef.current = getSavedProjectSnapshot(document);
    setSaveError(null);
  };
  const clearRecoveryBinding = () => {
    recoveryGenerationRef.current.clearBinding();
    queuedRecoveryRef.current = null;
    lastRecoveryRef.current = null;
    recoveryIdRef.current = null;
    setRecoveryStatus('idle');
    setRecoveryError(null);
    setRecoverySourceConflict(false);
    onRecoveryResolved();
  };
  const hasUnsavedChanges = projectSnapshot !== savedSnapshotRef.current;
  const recoveryCurrentRef = useRef({ project, session, projectSnapshot, hasUnsavedChanges });
  recoveryCurrentRef.current = { project, session, projectSnapshot, hasUnsavedChanges };
  const closingRef = useRef(false);
  const pendingNavigationRef = useRef<'close' | 'new' | 'open' | 'exit' | null>(null);
  const nativeCloseHandlerRef = useRef<() => void>(() => undefined);
  const editorMenuRootRef = useRef<HTMLDivElement>(null);
  const editorMenuTriggerRefs = useRef<Partial<Record<EditorMenuId, HTMLButtonElement | null>>>({});
  const projectContextMenuRef = useRef<HTMLDivElement>(null);
  const projectContextTriggerRef = useRef<HTMLButtonElement>(null);
  const mediaProxyContextMenuRef = useRef<HTMLDivElement>(null);
  const mediaProxyContextTriggerRef = useRef<HTMLButtonElement>(null);
  const montageWorkspaceButtonRef = useRef<HTMLButtonElement>(null);

  const shortcutsHelpTriggerRef = useRef<HTMLButtonElement>(null);

  const [panelSizes] = useState(() => readPanelSizes());
  const [mediaWidth, setMediaWidth] = useState(panelSizes.width);
  const [timelineHeight, setTimelineHeight] = useState(() => panelSizes.heights[readTimelineWorkspacePreference()] ?? 245);
  const [timelineMaxHeight, setTimelineMaxHeight] = useState(NORMAL_WORKSPACE_TIMELINE_MAX_HEIGHT);
  const [timelineLayoutMode, setTimelineLayoutMode] = useState<TimelineWorkspaceMode>(() =>
    readTimelineWorkspacePreference(),
  );
  const restoredTimelineHeightRef = useRef(panelSizes.heights.normal ?? 245);
  const previewFrameSizeRef = useRef<PreviewFrameSize | null>(null);

  const [activeSplitter, setActiveSplitter] = useState<
    'vertical' | 'horizontal' | null
  >(null);

  const verticalDrag = useRef<DragState | null>(null);
  const horizontalDrag = useRef<DragState | null>(null);
  const pendingTimelineHeightRef = useRef<number | null>(null);
  const timelineSectionRef = useRef<HTMLElement>(null);
  const editorMainRef = useRef<HTMLDivElement>(null);
  const editorBodyRef = useRef<HTMLDivElement>(null);
  const projectTimelineRef = useRef<ProjectTimelineHandle>(null);
  const previewScreenRef = useRef<HTMLDivElement>(null);
  const previewFrameRef = useRef<HTMLDivElement>(null);
  const mediaLibraryRef = useRef<HTMLElement>(null);
  const handleImportRef = useRef<(paths?: string[]) => Promise<void>>(async () => undefined);
  const queuedDropPathsRef = useRef<string[]>([]);
  const previewAspectRatio = projectExportDimensions(project?.resolution);
  const commitTimelineProjectChange = useCallback((next: ProjectDocument) => {
    const timeline = projectTimelineRef.current;
    if (timeline) timeline.commitExternalChange(next);
    else onProjectChanged(next);
  }, [onProjectChanged]);
  const insertAnalyzedShot: InsertShots = async (path, scene, following = []) => {
    const sessionId = workspaceSession?.session_id;
    if (!sessionId || !project || !canEditTimeline()) throw new Error(ui('destinationChanged'));
    const shots = [{ source: path, scene }, ...following];
    const existing = new Set(project.media.map(item => normalizeMediaPath(item.path)));
    const missing = new Map(shots.map(item => [normalizeMediaPath(item.source), item.source]));
    for (const key of existing) missing.delete(key);
    const imported = missing.size ? await createMediaReferences([...missing.values()], sessionId, locale) : [];
    const current = analysisContext.current;
    if (current.session?.session_id !== sessionId || current.analysisMode !== 'shots'
      || !current.project || current.project !== project || !canEditTimeline()) {
      throw new Error(ui('destinationChanged'));
    }
    const next = planMediaImport(current.project, imported).document;
    const updated = insertShotSequence(next, shots, montageTimeRef.current, ui('originalAddFailed'));
    if (!projectTimelineRef.current?.commitExternalChange(updated)) throw new Error(ui('destinationChanged'));
  };
  useLayoutEffect(() => {
    derushInsert.current = insertAnalyzedShot;
    derushCutsSettings.current = (section = 'cuts') => setShowApplicationSettings(section);
    return () => {
      derushInsert.current = null;
      derushCutsSettings.current = null;
    };
  });

  const applyAutomaticMontage = async (plan: MontagePlan, signal: AbortSignal, sources: string[],
    progress: (completed: number, total: number) => void, marks: StudioMark[]) => {
    if (!workspaceSession || !project || !canEditTimeline() || plan.fps !== project.fps) {
      throw new Error(ui('proposalProjectChanged'));
    }
    const needed = new Map([plan.music, ...plan.cuts.map(({ source }) => source)].map(path => [normalizeMediaPath(path), path]));
    for (const media of project.media) needed.delete(normalizeMediaPath(media.path));
    const missing = [...needed.values()];
    if (missing.length) progress(0, missing.length);
    const imported = missing.length ? await createMediaReferences(missing, workspaceSession.session_id, locale,
      completed => progress(completed, missing.length), signal) : [];
    signal.throwIfAborted();
    if (missing.length && !imported.length) return false;
    const { transferStudioMontage, montageAppendFrame } = await import('./automaticMontage');
    signal.throwIfAborted();
    const current = analysisContext.current;
    if (current.session?.session_id !== workspaceSession.session_id || current.project !== project
      || current.analysisMode === 'shots' || !canEditTimeline()) {
      throw new Error(ui('verificationProjectChanged'));
    }
    const generated = transferStudioMontage(project, plan, imported, sources, marks);
    if (!generated) throw new Error(ui('analyzedMediaAddFailed'));
    const validation = validateTimelineDocument(generated, project);
    if (!validation.valid) throw new Error(validation.error ?? ui('invalidProposal'));
    const timeline = projectTimelineRef.current;
    if (!timeline) throw new Error(ui('timelineUnavailable'));
    if (!timeline.commitExternalChange(generated)) throw new Error(ui('verificationProjectChanged'));
    navigateEditorWorkspace(null);
    setPreviewModeSafely('montage');
    const start = projectFramesToSeconds(montageAppendFrame(project), project.fps);
    const first = generated.timeline.tracks.find(track => track.kind === 'video'
      && !project.timeline.tracks.some(old => old.id === track.id))?.clips[0];
    // Reveal the appended edit only after the new tracks have been mounted.
    requestAnimationFrame(() => {
      if (analysisContext.current.project !== generated || analysisContext.current.analysisMode) return;
      if (first) projectTimelineRef.current?.revealClip(first.id, start, true);
      applyMontagePosition(start);
    });
    return true;
  };

  const persistRecoveryRef = useRef<() => void>(() => undefined);
  persistRecoveryRef.current = () => {
    if (recoveryGenerationRef.current.isSuspended() || activeMediaOperation.current) return;
    const { project: document, session: owner, projectSnapshot: snapshot, hasUnsavedChanges: dirty } = recoveryCurrentRef.current;
    if (!document || !snapshot) return;
    queuedRecoveryRef.current = {
      document, snapshot, sessionId: owner?.session_id, generation: recoveryGenerationRef.current.current(), dirty,
    };
    if (recoveryWriteInFlightRef.current) return;
    recoveryWriteInFlightRef.current = true;
    const recoveryWrite = (async () => {
      while (queuedRecoveryRef.current) {
        const next = queuedRecoveryRef.current;
        queuedRecoveryRef.current = null;
        if (!recoveryGenerationRef.current.isCurrent(next.generation)) continue;
        const last = lastRecoveryRef.current;
        const ownsCopy = last && last.sessionId === next.sessionId && last.copy.recovery_id === recoveryIdRef.current;
        try {
          if (!next.dirty) {
            // Undo can return to the saved state while an earlier write is
            // pending. Serialize cleanup with it and target only our revision.
            if (ownsCopy) {
              await discardProjectRecovery(last.copy.recovery_id, last.copy.captured_at);
              if (!recoveryGenerationRef.current.isCurrent(next.generation)) continue;
              recoveryIdRef.current = null;
              lastRecoveryRef.current = null;
            }
            setRecoveryStatus('idle');
            setRecoveryError(null);
            continue;
          }
          // Reuse the editor's normalized snapshot. The periodic retry should
          // not serialize a large, already protected project for IPC again.
          if (ownsCopy && last.snapshot === next.snapshot) {
            setRecoveryStatus('saved');
            setRecoveryError(null);
            continue;
          }
          setRecoveryStatus('saving');
          const result = await saveProjectRecovery(
            next.document,
            next.sessionId,
            recoveryIdRef.current ?? undefined,
          );
          if (recoveryGenerationRef.current.isCurrent(next.generation)) {
            if (result) {
              recoveryIdRef.current = result.recovery_id;
              lastRecoveryRef.current = { snapshot: next.snapshot, sessionId: next.sessionId, copy: result };
            }
            setRecoveryError(null);
            setRecoveryStatus('saved');
          }
        } catch (cause) {
          if (recoveryGenerationRef.current.isCurrent(next.generation)) {
            setRecoveryStatus('error');
            setRecoveryError(errorMessage(cause, ui(next.dirty ? 'recoveryUnavailable' : 'discardRecoveryFailed')));
          }
        }
      }
      recoveryWriteInFlightRef.current = false;
    })();
    recoveryWritePromiseRef.current = recoveryWrite;
    void recoveryWrite.finally(() => {
      if (recoveryWritePromiseRef.current === recoveryWrite) {
        recoveryWritePromiseRef.current = null;
      }
    });
  };

  useEffect(() => {
    if (!project || loading || importing) return;
    if (!hasUnsavedChanges) {
      persistRecoveryRef.current();
      return;
    }
    const timer = window.setTimeout(() => persistRecoveryRef.current(), 2500);
    return () => window.clearTimeout(timer);
  }, [project, session, hasUnsavedChanges, loading, importing]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (recoveryCurrentRef.current.hasUnsavedChanges || lastRecoveryRef.current) persistRecoveryRef.current();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, []);

  useLayoutEffect(() => {
    const previewScreen = previewScreenRef.current;
    const previewFrame = previewFrameRef.current;
    if (!previewScreen || !previewFrame) return;

    const updatePreviewFrameSize = () => {
      const styles = window.getComputedStyle(previewScreen);
      const availableWidth = Math.max(
        0,
        previewScreen.clientWidth -
          Number.parseFloat(styles.paddingLeft) -
          Number.parseFloat(styles.paddingRight)
      );
      const availableHeight = Math.max(
        0,
        previewScreen.clientHeight -
          Number.parseFloat(styles.paddingTop) -
          Number.parseFloat(styles.paddingBottom)
      );
      const ratio = previewAspectRatio.width / previewAspectRatio.height;
      const size = fitPreviewFrame(availableWidth, availableHeight, ratio);
      if (samePreviewFrameSize(previewFrameSizeRef.current, size)) return;
      previewFrameSizeRef.current = size;
      previewFrame.style.width = size ? `${size.width}px` : '100%';
      previewFrame.style.height = size ? `${size.height}px` : 'auto';
    };

    const resizeObserver = new ResizeObserver(updatePreviewFrameSize);
    resizeObserver.observe(previewScreen);
    updatePreviewFrameSize();

    return () => resizeObserver.disconnect();
  }, [previewAspectRatio.height, previewAspectRatio.width]);

  useLayoutEffect(() => {
    const previewFrame = previewFrameRef.current;
    if (!previewFrame) return;

    const clampToCurrentFrame = () => {
      const viewport = {
        width: previewFrame.clientWidth,
        height: previewFrame.clientHeight,
      };
      setPreviewNavigation((current) => clampPreviewNavigation(current, viewport));
    };

    const resizeObserver = new ResizeObserver(clampToCurrentFrame);
    resizeObserver.observe(previewFrame);
    clampToCurrentFrame();
    return () => resizeObserver.disconnect();
  }, []);

  const getMaximumMediaWidth = useCallback(() => {
    const editorMain = editorMainRef.current;
    if (!editorMain) return MAX_MEDIA_WIDTH;

    const styles = window.getComputedStyle(editorMain);
    const width = editorMain.clientWidth - Number.parseFloat(styles.paddingLeft) - Number.parseFloat(styles.paddingRight);
    return clamp(width - MIN_PREVIEW_WIDTH - SPLITTER_SIZE, MIN_MEDIA_WIDTH, MAX_MEDIA_WIDTH);
  }, []);

  const getMaximumTimelineHeight = (mode: TimelineWorkspaceMode = timelineLayoutMode) => {
    const bodyHeight =
      editorBodyRef.current?.getBoundingClientRect().height ?? 800;
    return getWorkspaceTimelineMaxHeight(bodyHeight, mode);
  };

  const changeTimelineLayoutMode = (mode: TimelineWorkspaceMode) => {
    if (mode !== 'normal' && timelineLayoutMode === 'normal') {
      restoredTimelineHeightRef.current = timelineHeight;
    }
    const maximum = getMaximumTimelineHeight(mode);
    setTimelineLayoutMode(mode);
    writeTimelineWorkspacePreference(mode);
    setTimelineHeight(clampWorkspaceTimelineHeight(panelSizes.heights[mode] ??
      getWorkspaceTimelineTargetHeight(mode, maximum, restoredTimelineHeightRef.current), maximum));
  };
  const rememberHeight = (height: number) => {
    panelSizes.heights[timelineLayoutMode] = height;
    savePanelSizes(panelSizes);
    setTimelineHeight(height);
  };
  const rememberWidth = (width: number) => {
    panelSizes.width = width;
    savePanelSizes(panelSizes);
    setMediaWidth(width);
  };
  const resetPanels = () => {
    panelSizes.heights = {};
    rememberWidth(270);
    changeTimelineLayoutMode('normal');
    restoredTimelineHeightRef.current = 245;
    setTimelineHeight(clampWorkspaceTimelineHeight(245, getMaximumTimelineHeight('normal')));
  };

  useEffect(() => {
    const editorBody = editorBodyRef.current;
    if (!editorBody) return;

    const updateTimelineBounds = () => {
      // Pointer resizing mutates only the timeline's DOM height until release.
      // Ignore observer notifications caused by that live preview; otherwise
      // its state writes can render over the pointer position on every move.
      if (horizontalDrag.current || editorBody.clientHeight === 0) return;
      if (!verticalDrag.current && editorMainRef.current?.clientWidth) setMediaWidth(Math.min(panelSizes.width, getMaximumMediaWidth()));
      const bodyHeight = editorBody.getBoundingClientRect().height;
      const maximumHeight = getWorkspaceTimelineMaxHeight(bodyHeight, timelineLayoutMode);
      setTimelineMaxHeight((current) => current === maximumHeight ? current : maximumHeight);
      // A ResizeObserver reports layout changes caused by dragging too. It may
      // clamp an out-of-range height, but must not re-apply the mode's entry
      // target: doing so fights the pointer and can feed another resize back
      // into this observer indefinitely.
      setTimelineHeight((current) => clampWorkspaceTimelineHeight(panelSizes.heights[timelineLayoutMode] ?? (timelineLayoutMode === 'maximized' ? maximumHeight : current), maximumHeight));
    };

    const resizeObserver = new ResizeObserver(updateTimelineBounds);
    resizeObserver.observe(editorBody);
    updateTimelineBounds();

    return () => resizeObserver.disconnect();
  }, [timelineLayoutMode, panelSizes, getMaximumMediaWidth]);

  const dropFailed = useEditorEvent((cause: unknown) => setImportError(errorMessage(cause, ui('dropEnableFailed'))));
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const getDropTarget = (position: { x: number; y: number }): DropHoverTarget => {
      // Native drops bypass DOM hit testing, including modal backdrops.
      if (closingRef.current || !editorBodyRef.current || editorBodyRef.current.closest('[inert]')
        || document.querySelector('dialog[open],[aria-modal="true"]')) return null;
      const scale = window.devicePixelRatio || 1;
      const x = position.x / scale;
      const y = position.y / scale;
      const isInside = (element: Element | null) => {
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      };

      if (isInside(mediaLibraryRef.current)) return 'media';
      return isInside(editorBodyRef.current) ? 'workspace' : null;
    };

    const subscription = getCurrentWindow().onDragDropEvent(({ payload }) => {
      if (disposed) return;
      if (payload.type === 'leave') {
        setDropHoverTarget(null);
        return;
      }

      const target = getDropTarget(payload.position);
      if (payload.type === 'enter' || payload.type === 'over') {
        setDropHoverTarget(target);
        return;
      }

      setDropHoverTarget(null);
      if (!target) return;
      void handleImportRef.current(payload.paths);
    });

    void subscription.then((removeListener) => {
      if (disposed) removeListener();
      else unlisten = removeListener;
    }).catch((cause: unknown) => {
      if (!disposed) dropFailed(cause);
    });

    return () => {
      disposed = true;
      unlisten?.();
      setDropHoverTarget(null);
    };
  }, [dropFailed]);

  const openNewProject = () => {
    if (activeMediaOperation.current || exportRequestRef.current) return;
    setOpenEditorMenu(null);
    setName('');
    setError(null);
    setShowSettings(true);
  };

  const createProjectAfterValidation = async (trimmedName: string) => {
    if (activeMediaOperation.current) return;
    activeMediaOperation.current = 'create';
    setLoading(true);
    setError(null);

    try {
      const result = await createProjectInFolder(trimmedName, ui, pendingProjectFormat.current);
      if (!result) return;

      await onProjectOpened(result);
      markProjectSaved(result.document);
      clearRecoveryBinding();
      setAnalysisMode(null);
      setShowSettings(false);
      onSaved();
    } catch (err: unknown) {
      setError(errorMessage(err, ui('unexpectedError')));
    } finally {
      recoveryGenerationRef.current.resume();
      activeMediaOperation.current = null;
      setLoading(false);
    }
  };

  const handleCreate = async (format: ProjectFormat) => {
    if (activeMediaOperation.current) return;

    const trimmedName = name.trim();
    const problem = projectNameError(trimmedName);
    if (problem) {
      setError(ui(problem));
      return;
    }

    // Keep the requested format while the previous project is saved or discarded.
    pendingProjectFormat.current = format;
    if (hasUnsavedChanges) {
      pendingNavigationRef.current = 'new';
      setShowCloseConfirmation(true);
      return;
    }
    await createProjectAfterValidation(trimmedName);
  };

  const handleImport = async (droppedPaths?: string[]) => {
    if (activeMediaOperation.current) {
      if (droppedPaths?.length && activeMediaOperation.current === 'import') {
        queuedDropPathsRef.current.push(...droppedPaths);
      } else if (droppedPaths?.length) {
        setImportError(ui('retryDropWhenIdle'));
      }
      return;
    }
    activeMediaOperation.current = 'import';
    const controller = new AbortController();
    setImporting(true);
    setImportError(null);
    setImportNotice(null);

    try {
      if (!workspaceSession) throw new Error(ui('importNeedsProject'));
      let selectedPaths = droppedPaths;
      if (!selectedPaths) {
        selectedPaths = await pickSessionMedia(workspaceSession.session_id, ui('importMedia'), ui('allMedia'),
          [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS, ...IMAGE_EXTENSIONS], true);
        if (!selectedPaths.length) return;
      }

      if (!project) {
        setImportError(ui('importNeedsProject'));
        return;
      }

      // Avoid redundant consent and metadata reads. The final import check
      // still handles paths resolved by the backend and queued drops.
      const known = new Set(project.media.filter(item => !item.missing).map(item => normalizeMediaPath(item.path)));
      const supportedPaths: string[] = [];
      const unsupportedPaths: string[] = [];
      let duplicateCount = 0;
      for (const path of selectedPaths) {
        if (!SUPPORTED_MEDIA_EXTENSIONS.has(getPathExtension(path))) {
          unsupportedPaths.push(path);
          continue;
        }
        const key = normalizeMediaPath(path);
        if (known.has(key)) duplicateCount++;
        else {
          known.add(key);
          supportedPaths.push(path);
        }
      }
      const skipped = unsupportedPaths.slice(0, 3).map(getFileName).join(', ')
        + (unsupportedPaths.length > 3 ? ' · ' + uiCount('moreFilesOne', 'moreFilesOther', unsupportedPaths.length - 3) : '');
      if (!supportedPaths.length && !duplicateCount) {
        setImportError(unsupportedPaths.length
          ? ui('unsupportedFormats', { value: skipped })
          : ui('nothingToImport'));
        return;
      }

      const importProjectId = project.id;
      let completed = 0;
      if (supportedPaths.length) setImportProgress({ started: performance.now(), total: supportedPaths.length, completed: () => completed, controller });
      const prepared = supportedPaths.length ? await createMediaReferences(supportedPaths, workspaceSession.session_id, locale,
        count => { completed = Math.min(supportedPaths.length, Math.max(completed, count)); }, controller.signal) : [];
      const currentProject = recoveryCurrentRef.current.project;
      if (closingRef.current || !currentProject || currentProject.id !== importProjectId) {
        throw new Error(ui('importProjectChanged'));
      }
      const importUpdate = planMediaImport(currentProject, prepared);
      if (importUpdate.importedCount > 0) {
        const committed = projectTimelineRef.current?.commitMediaImport(importUpdate.document) ?? false;
        if (!committed) throw new Error(ui('retryImport'));
      }
      duplicateCount += importUpdate.duplicateCount;
      const messages = [
        prepared.some((media) => ['ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'flv', 'wmv', 'opus', 'aiff', 'aif', 'wma', 'tif', 'tiff', 'avif'].includes(getPathExtension(media.path)))
          ? ui('previewSupport')
          : null,
        unsupportedPaths.length
          ? ui('skippedFormats', { value: skipped })
          : null,
        duplicateCount > 0 ? uiCount('duplicateSkippedOne', 'duplicateSkippedOther', duplicateCount) : null,
      ].filter((message): message is string => message !== null);
      if (messages.length) setImportNotice(messages.join(' '));
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      if (import.meta.env.DEV) console.error('[AMV Studio AI] Échec de l’import média :', err);
      setImportError(errorMessage(err, ui('importFailed')));
    } finally {
      activeMediaOperation.current = null;
      setImporting(false);
      setImportProgress(undefined);
      const queuedPaths = queuedDropPathsRef.current.splice(0);
      if (queuedPaths.length > 0) void handleImport(queuedPaths);
    }
  };
  handleImportRef.current = relink ? async () => undefined : handleImport;

  const handleRemoveMedia = (path: string) => {
    if (activeMediaOperation.current) return;
    if (!project) return;
    const removedMedia = project.media.find((item) => item.path === path);
    if (!removedMedia) return;
    const relatedClips = countClipsForMedia(project, removedMedia.id);
    if (relatedClips > 0 && !window.confirm(uiCount('removeMediaWithClipsOne', 'removeMediaWithClipsOther', relatedClips))) return;
    commitTimelineProjectChange(removeMediaAndClips(project, removedMedia.id));
  };

  const toggleLibraryMediaSelection = (id: string, selected: boolean) => {
    setSelectedLibraryMediaIds((current) => {
      const next = new Set(current);
      if (selected) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handleCreateMediaFolder = () => {
    const name = window.prompt(ui('virtualFolderName'));
    const normalized = name?.trim();
    if (!normalized) return;
    setMediaFolders((current) => current.some((folder) => folder.localeCompare(normalized, undefined, { sensitivity: 'base' }) === 0)
      ? current
      : [...current, normalized].sort((left, right) => left.localeCompare(right, locale, { numeric: true, sensitivity: 'base' })));
  };

  const moveSelectedMediaToFolder = (folder: string) => {
    if (!selectedLibraryMediaIds.size) return;
    setMediaFolderById((current) => {
      const next = { ...current };
      for (const id of selectedLibraryMediaIds) {
        if (folder) next[id] = folder;
        else delete next[id];
      }
      return next;
    });
  };

  const handleRemoveSelectedMedia = () => {
    if (!project || !selectedLibraryMediaIds.size || activeMediaOperation.current) return;
    const selected = new Set(Array.from(selectedLibraryMediaIds, id => id.toLowerCase()));
    const clips = project.timeline.tracks.reduce((total, track) =>
      track.clips.reduce((n, clip) => n + Number(selected.has(clip.media_id.toLowerCase())), total), 0);
    const detail = clips > 0 ? uiCount('removeRelatedClipsOne', 'removeRelatedClipsOther', clips) : '';
    if (!window.confirm(uiCount('removeMediaOne', 'removeMediaOther', selected.size, { details: detail }))) return;
    commitTimelineProjectChange(removeMediaAndClips(project, [...selected]));
  };

  const toggleMediaFolder = (folder: string) => {
    setCollapsedMediaFolders((current) => current.includes(folder) ? current.filter((item) => item !== folder) : [...current, folder]);
  };

  const finishSave = async (saved: ProjectSessionResponse) => {
    await onProjectOpened(saved);
    markProjectSaved(saved.document);
    // Studio merges its source selection at save time. Check that part of
    // the saved document too, without serializing the whole project again.
    const last = lastRecoveryRef.current;
    const sources = saved.document.studio_sources;
    const changedSources = sources?.length !== project?.studio_sources?.length
      || sources?.some((path, index) => path !== project?.studio_sources?.[index]);
    if (last && last.sessionId === session?.session_id && last.copy.recovery_id === recoveryIdRef.current
      && (last.snapshot !== projectSnapshot || changedSources)) {
      try {
        await discardProjectRecovery(last.copy.recovery_id, last.copy.captured_at);
      } catch (cause) {
        // The project has already been saved. A cleanup error must not undo it.
        setError(errorMessage(cause, ui('discardRecoveryFailed')));
      }
    }
    clearRecoveryBinding();
    onSaved();
    // A menu/shortcut save can overlap a Studio edit. Keep the saved metadata
    // and baseline, then reapply only the newer direction (including undo).
    const pending = directionDuringSave.current;
    if (!pending) return true;
    const updated = { ...saved.document, studio_direction: pending.value };
    if (getSavedProjectSnapshot(updated) === savedSnapshotRef.current) return true;
    onProjectChanged(updated);
    // A pending close must not discard the new, unsaved edit.
    return false;
  };

  const handleSaveAs = async (studioSources: readonly string[] | null = studioSelectionRef.current): Promise<boolean> => {
    if (activeMediaOperation.current || !project) return false;
    activeMediaOperation.current = 'save';
    setLoading(true);
    setError(null);
    setSaveError(null);
    try {
      await recoveryWritePromiseRef.current;
      const defaultName = project.name === FREE_SESSION_NAME ? ui('defaultMontageName') : project.name;
      const selectedPath = await saveDialog({
        title: ui('saveSessionTitle'),
        defaultPath: `${defaultName}.amvproj`,
        filters: [{ name: ui('projectFileType'), extensions: ['amvproj'] }],
      });
      if (typeof selectedPath !== 'string') return false;

      const fileName = selectedPath.split(/[\\/]/).pop() ?? '';
      const extension = fileName.includes('.') ? fileName.split('.').pop()?.toLowerCase() : null;
      if (extension && extension !== 'amvproj') {
        throw new Error(ui('projectExtension'));
      }
      const projectPath = extension ? selectedPath : `${selectedPath}.amvproj`;
      const document = studioSources
        ? { ...project, studio_sources: [...new Set(studioSources)] }
        : project;
      const saved = await createProjectFromDocumentAtPath(
        projectPath, document, recoveryIdRef.current ?? undefined, session?.session_id,
      );
      return await finishSave(saved);
    } catch (cause) {
      const message = errorMessage(cause, ui('projectFileFailed'));
      setSaveError(message);
      setError(message);
      return false;
    } finally {
      directionDuringSave.current = null;
      activeMediaOperation.current = null;
      setLoading(false);
    }
  };

  const handleSave = async (studioSources: readonly string[] | null = studioSelectionRef.current): Promise<boolean> => {
    if (activeMediaOperation.current) return false;
    if (!project) return false;
    if (!session) return handleSaveAs(studioSources);
    activeMediaOperation.current = 'save';
    setLoading(true);
    setError(null);
    setSaveError(null);
    try {
      await recoveryWritePromiseRef.current;
      const saved = await saveProjectSession(session.session_id, studioSources
        ? { ...project, studio_sources: [...new Set(studioSources)] } : project);
      return await finishSave(saved);
    } catch (cause) {
      const message = errorMessage(cause, ui('saveFailed'));
      setSaveError(message);
      setError(message);
      return false;
    } finally {
      directionDuringSave.current = null;
      activeMediaOperation.current = null;
      setLoading(false);
    }
  };

  const finishClose = async () => {
    if (closingRef.current) return false;
    closingRef.current = true;
    try {
      await onBack();
      setShowCloseConfirmation(false);
      return true;
    } catch (cause) {
      setError(errorMessage(cause, ui('closeSessionFailed')));
      return false;
    } finally {
      closingRef.current = false;
    }
  };

  const finishApplicationExit = async () => {
    if (closingRef.current || activeMediaOperation.current || exportRequestRef.current) return false;
    closingRef.current = true;
    setLoading(true);
    setError(null);
    try {
      // Tauri releases the in-memory session registry when the application exits.
      // Keep the session usable unless the native window is actually destroyed.
      await getCurrentWindow().destroy();
      return true;
    } catch (cause) {
      setError(errorMessage(cause, ui('exitFailed')));
      return false;
    } finally {
      closingRef.current = false;
      setLoading(false);
    }
  };

  nativeCloseHandlerRef.current = () => {
    if (relink) {
      setRelink(undefined);
      return;
    }
    if (exportRequestRef.current) {
      void requestCancelExport();
      return;
    }
    if (activeMediaOperation.current) {
      setError(ui('waitBeforeExit'));
      return;
    }
    if (hasUnsavedChanges) {
      pendingNavigationRef.current = 'exit';
      setShowCloseConfirmation(true);
      return;
    }
    void finishApplicationExit();
  };

  const closeGuardFailed = useEditorEvent((cause: unknown) => setCloseProtectionError(errorMessage(cause, ui('closeGuardFailed'))));
  useLayoutEffect(() => {
    let active = true;
    setCloseProtectionStatus('pending');
    setCloseProtectionError(null);
    const subscription = subscribeToNativeClose(() => nativeCloseHandlerRef.current());
    subscription.ready.then(() => {
      if (active) setCloseProtectionStatus('ready');
    }).catch((cause: unknown) => {
      if (!active) return;
      closeGuardFailed(cause);
      setCloseProtectionStatus('error');
    });
    return () => {
      active = false;
      subscription.dispose();
    };
  }, [closeProtectionAttempt, closeGuardFailed]);

  const handleClose = () => {
    if (activeMediaOperation.current || exportRequestRef.current) return;
    if (hasUnsavedChanges) {
      pendingNavigationRef.current = 'close';
      setShowCloseConfirmation(true);
      return;
    }
    void finishClose();
  };

  const handleCopyProjectPath = async () => {
    if (!session) return;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error(ui('clipboardUnavailable'));
      }
      await navigator.clipboard.writeText(readablePath(session.path));
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, ui('copyPathFailed')));
    }
  };

  const handleOpenProjectFolder = async () => {
    if (!session) return;
    try {
      await openProjectFolder(session.session_id);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, ui('openFolderFailed')));
    }
  };

  const chooseAndOpenProject = async () => {
    if (activeMediaOperation.current) return;
    activeMediaOperation.current = 'open';
    setLoading(true);
    setError(null);
    try {
      const selected = await openDialog({
        multiple: false,
        directory: false,
        title: ui('openProjectTitle'),
        filters: [{ name: ui('projectFileType'), extensions: ['amvproj'] }],
      });
      const path = Array.isArray(selected) ? selected[0] : selected;
      if (typeof path !== 'string') return;
      if (session && normalizeMediaPath(path) === normalizeMediaPath(session.path)) return;

      const opened = await openProjectAtPath(path, locale);
      await onProjectOpened(opened);
      markProjectSaved(opened.document);
      clearRecoveryBinding();
      setAnalysisMode(null);
      setShowCloseConfirmation(false);
      pendingNavigationRef.current = null;
      onSaved();
    } catch (cause) {
      setError(errorMessage(cause, ui('openProjectFailed')));
    } finally {
      recoveryGenerationRef.current.resume();
      activeMediaOperation.current = null;
      setLoading(false);
    }
  };

  const handleOpenProjectFromMenu = () => {
    setOpenEditorMenu(null);
    if (activeMediaOperation.current || exportRequestRef.current) return;
    if (hasUnsavedChanges) {
      pendingNavigationRef.current = 'open';
      setShowCloseConfirmation(true);
      return;
    }
    void chooseAndOpenProject();
  };

  const handleSaveAndClose = async () => {
    if (activeMediaOperation.current) return;
    const destination = pendingNavigationRef.current ?? 'close';
    const saved = await handleSave();
    if (!saved) return;
    setShowCloseConfirmation(false);
    pendingNavigationRef.current = null;
    if (destination === 'close') await finishClose();
    else if (destination === 'open') void chooseAndOpenProject();
    else if (destination === 'new') void createProjectAfterValidation(name.trim());
    else if (destination === 'exit') await finishApplicationExit();
  };

  const handleDiscardAndClose = async () => {
    if (activeMediaOperation.current) return;
    const destination = pendingNavigationRef.current ?? 'close';
    recoveryGenerationRef.current.suspend();
    setLoading(true);
    try {
      await recoveryWritePromiseRef.current;
      if (recoveryIdRef.current) {
        const last = lastRecoveryRef.current?.copy;
        await discardProjectRecovery(recoveryIdRef.current,
          last?.recovery_id === recoveryIdRef.current ? last.captured_at : undefined);
        recoveryIdRef.current = null;
        lastRecoveryRef.current = null;
        onRecoveryResolved();
      }
    } catch (cause) {
      recoveryGenerationRef.current.resume();
      setError(errorMessage(cause, ui('discardRecoveryFailed')));
      setLoading(false);
      return;
    }
    setShowCloseConfirmation(false);
    pendingNavigationRef.current = null;
    // Both pickers clear the busy state themselves when the dialog returns.
    if (destination === 'open') return chooseAndOpenProject();
    if (destination === 'new') return createProjectAfterValidation(name.trim());
    // On a failed close this is still the active project. Keep the editor
    // busy until the decision is final and protect subsequent edits again.
    const closed = destination === 'close' ? await finishClose() : await finishApplicationExit();
    if (!closed) recoveryGenerationRef.current.resume();
    setLoading(false);
  };

  const saveActionRef = useRef<() => void>(() => undefined);
  saveActionRef.current = () => {
    if (project) void handleSave();
  };

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (relink || toolsOpen || closeProtectionStatus !== 'ready' || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open],[aria-modal="true"]')) return;
      const target = event.target instanceof Element ? event.target : null;
      const activeElement = document.activeElement instanceof Element ? document.activeElement : null;
      // Permit the standard save chord while typing, without stealing text,
      // clipboard or navigation keys when Save has been rebound.
      if ((isTextEditingTarget(target) || isTextEditingTarget(activeElement))
        && !((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's')) return;
      if (resolveEditorCommand(event) === 'save') {
        event.preventDefault();
        if (!event.repeat) saveActionRef.current();
      }
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [closeProtectionStatus, relink, toolsOpen]);

  useEffect(() => {
    if (!openEditorMenu) return;
    const activeMenu = openEditorMenu;
    const closeOnOutsideInteraction = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.editor-menu-entry'))) setOpenEditorMenu(null);
    };
    const closeOnOutsideFocus = (event: FocusEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.editor-menu-entry'))) setOpenEditorMenu(null);
    };
    const handleMenuKeys = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpenEditorMenu(null);
        editorMenuTriggerRefs.current[activeMenu]?.focus();
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const current = menuIds.indexOf(activeMenu);
        const direction = event.key === 'ArrowRight' ? 1 : -1;
        const next = menuIds[(current + direction + menuIds.length) % menuIds.length]!;
        event.preventDefault();
        event.stopPropagation();
        setOpenEditorMenu(next);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = editorMenuRootRef.current?.querySelectorAll<HTMLButtonElement>(
        `[data-editor-menu="${activeMenu}"] [role="menuitem"]:not(:disabled)`
      );
      if (!items?.length) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Home') { items[0]?.focus(); return; }
      if (event.key === 'End') { items[items.length - 1]?.focus(); return; }
      const current = Array.from(items).indexOf(document.activeElement as HTMLButtonElement);
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const next = current < 0
        ? (direction > 0 ? 0 : items.length - 1)
        : (current + direction + items.length) % items.length;
      items[next]?.focus();
    };
    document.addEventListener('pointerdown', closeOnOutsideInteraction, true);
    document.addEventListener('focusin', closeOnOutsideFocus);
    document.addEventListener('keydown', handleMenuKeys, true);
    const focusFrame = requestAnimationFrame(() => {
      const first = editorMenuRootRef.current?.querySelector<HTMLButtonElement>(
        `[data-editor-menu="${activeMenu}"] [role="menuitem"]:not(:disabled)`
      );
      (first ?? editorMenuTriggerRefs.current[activeMenu])?.focus();
    });
    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener('pointerdown', closeOnOutsideInteraction, true);
      document.removeEventListener('focusin', closeOnOutsideFocus);
      document.removeEventListener('keydown', handleMenuKeys, true);
    };
  }, [openEditorMenu, menuIds]);

  useEffect(() => {
    if (!projectContextMenu) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!projectContextMenuRef.current?.contains(target) && !projectContextTriggerRef.current?.contains(target)) {
        setProjectContextMenu(null);
      }
    };
    const handleKeys = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setProjectContextMenu(null);
        projectContextTriggerRef.current?.focus();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = projectContextMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      if (!items?.length) return;
      event.preventDefault();
      const current = Array.from(items).indexOf(document.activeElement as HTMLButtonElement);
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : current < 0 ? (direction > 0 ? 0 : items.length - 1)
          : (current + direction + items.length) % items.length;
      items[next]?.focus();
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer, true);
    document.addEventListener('keydown', handleKeys, true);
    requestAnimationFrame(() => projectContextMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus());
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer, true);
      document.removeEventListener('keydown', handleKeys, true);
    };
  }, [projectContextMenu]);

  useEffect(() => {
    if (!mediaProxyContextMenu) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!mediaProxyContextMenuRef.current?.contains(target) && !mediaProxyContextTriggerRef.current?.contains(target)) {
        setMediaProxyContextMenu(null);
      }
    };
    const handleKeys = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMediaProxyContextMenu(null);
        mediaProxyContextTriggerRef.current?.focus();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = mediaProxyContextMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      if (!items?.length) return;
      event.preventDefault();
      const current = Array.from(items).indexOf(document.activeElement as HTMLButtonElement);
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : current < 0 ? (direction > 0 ? 0 : items.length - 1)
          : (current + direction + items.length) % items.length;
      items[next]?.focus();
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer, true);
    document.addEventListener('keydown', handleKeys, true);
    requestAnimationFrame(() => mediaProxyContextMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus());
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer, true);
      document.removeEventListener('keydown', handleKeys, true);
    };
  }, [mediaProxyContextMenu]);

  // VERTICAL SPLITTER: MEDIA LIBRARY WIDTH

  const startVerticalResize = (
    event: React.PointerEvent<HTMLDivElement>
  ) => {
    if (event.button !== 0) return;

    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);

    verticalDrag.current = {
      pointerId: event.pointerId,
      startPosition: event.clientX,
      startSize: mediaWidth,
    };

    setActiveSplitter('vertical');
  };

  const moveVerticalResize = (
    event: React.PointerEvent<HTMLDivElement>
  ) => {
    const drag = verticalDrag.current;

    if (!drag || drag.pointerId !== event.pointerId) return;

    const maxWidth = getMaximumMediaWidth();

    const nextWidth = clamp(
      drag.startSize + event.clientX - drag.startPosition,
      MIN_MEDIA_WIDTH,
      maxWidth
    );

    setMediaWidth(nextWidth);
  };

  const stopVerticalResize = (
    event: React.PointerEvent<HTMLDivElement>
  ) => {
    if (
      verticalDrag.current?.pointerId !== event.pointerId
    ) {
      return;
    }

    rememberWidth(event.type === 'pointercancel' ? verticalDrag.current.startSize : mediaWidth);
    verticalDrag.current = null;
    setActiveSplitter(null);
  };

  const handleVerticalKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>
  ) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
      return;
    }

    event.preventDefault();

    const direction = event.key === 'ArrowRight' ? 1 : -1;
    rememberWidth(
      clamp(
        mediaWidth + direction * 20,
        MIN_MEDIA_WIDTH,
        getMaximumMediaWidth()
      )
    );
  };

  // HORIZONTAL SPLITTER: TIMELINE HEIGHT

  const startHorizontalResize = (
    event: React.PointerEvent<HTMLDivElement>
  ) => {
    if (event.button !== 0) return;

    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);

    horizontalDrag.current = {
      pointerId: event.pointerId,
      startPosition: event.clientY,
      startSize: timelineHeight,
    };
    pendingTimelineHeightRef.current = timelineHeight;

    setActiveSplitter('horizontal');
  };

  const moveHorizontalResize = (
    event: React.PointerEvent<HTMLDivElement>
  ) => {
    const drag = horizontalDrag.current;

    if (!drag || drag.pointerId !== event.pointerId) return;

    const maxHeight = getMaximumTimelineHeight();

    const nextHeight = clamp(
      drag.startSize + drag.startPosition - event.clientY,
      MIN_WORKSPACE_TIMELINE_HEIGHT,
      maxHeight
    );

    if (pendingTimelineHeightRef.current === nextHeight) return;
    pendingTimelineHeightRef.current = nextHeight;
    const timeline = timelineSectionRef.current;
    if (timeline) {
      timeline.style.height = `${nextHeight}px`;
      timeline.setAttribute('aria-valuenow', String(Math.round(nextHeight)));
    }
  };

  const stopHorizontalResize = (
    event: React.PointerEvent<HTMLDivElement>
  ) => {
    if (
      horizontalDrag.current?.pointerId !== event.pointerId
    ) {
      return;
    }

    const finalHeight = event.type === 'pointercancel'
      ? horizontalDrag.current.startSize
      : pendingTimelineHeightRef.current ?? timelineHeight;
    horizontalDrag.current = null;
    pendingTimelineHeightRef.current = null;
    const maxHeight = getMaximumTimelineHeight();
    setTimelineMaxHeight((current) => current === maxHeight ? current : maxHeight);
    const boundedHeight = clamp(finalHeight, MIN_WORKSPACE_TIMELINE_HEIGHT, maxHeight);
    rememberHeight(boundedHeight);
    setActiveSplitter(null);
  };

  const handleHorizontalKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>
  ) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
      return;
    }

    event.preventDefault();

    const direction = event.key === 'ArrowUp' ? 1 : -1;
    rememberHeight(
      clamp(
        timelineHeight + direction * 20,
        MIN_WORKSPACE_TIMELINE_HEIGHT,
        getMaximumTimelineHeight()
      )
    );
  };

  const media = project?.media ?? EMPTY_MEDIA;
  // Only a committed removal should reset the affected checkboxes. A locked
  // track can reject the edit, and selection may span several search results.
  useLayoutEffect(() => {
    setSelectedLibraryMediaIds(previous => {
      if (!previous.size) return previous;
      const kept = new Set<string>();
      for (const item of media) if (previous.has(item.id)) kept.add(item.id);
      return kept.size === previous.size ? previous : kept;
    });
  }, [media]);
  const missingCount = useMemo(() => media.reduce((n, m) => n + Number(m.missing), 0), [media]);
  const priorMedia = useRef({ media, id: session?.session_id });
  useLayoutEffect(() => {
    const previous = priorMedia.current;
    priorMedia.current = { media, id: session?.session_id };
    if (!session || !project || previous.id !== session.session_id || previous.media === media) return;
    const links = changedMediaPaths(previous.media, media);
    if (links.size) {
      remapStoredStudioProject(session.path, project.fps, links, media);
      const stale = previous.media.filter(m => links.has(normalizeMediaPath(m.path)) && proxyItemsRef.current[m.id]);
      if (stale.length) {
        setProxyItems(current => {
          const next = { ...current };
          for (const item of stale) delete next[item.id];
          return next;
        });
      }
    }
  }, [media, session, project]);
  const usedMediaIds = useMemo(() => new Set(
    project?.timeline.tracks.flatMap((track) => track.clips.map((clip) => clip.media_id)) ?? [],
  ), [project?.timeline.tracks]);
  const visibleMedia = useMemo(() => filterAndSortMedia(media, {
    query: mediaSearch,
    type: mediaTypeFilter,
    usage: mediaUsageFilter,
    usedMediaIds,
  }), [media, mediaSearch, mediaTypeFilter, mediaUsageFilter, usedMediaIds]);
  const visibleMediaGroups = useMemo(() => groupMediaByVirtualFolders(visibleMedia, mediaFolders, mediaFolderById), [visibleMedia, mediaFolders, mediaFolderById]);

  useEffect(() => {
    if (preferencesProjectId === project?.id) return;
    const preferences = project?.id ? readMediaLibraryPreferences(project.id) : DEFAULT_MEDIA_LIBRARY_PREFERENCES;
    setPreferencesProjectId(project?.id);
    setMediaView(preferences.view);
    setMediaTypeFilter(preferences.typeFilter);
    setMediaUsageFilter(preferences.usageFilter);
    setMediaThumbnailScale(preferences.thumbnailScale);
    setMediaFolders(preferences.virtualFolders);
    setMediaFolderById(preferences.folderByMediaId);
    setCollapsedMediaFolders(preferences.collapsedFolders);
    setSelectedLibraryMediaIds(new Set());
  }, [project?.id, preferencesProjectId]);

  useEffect(() => {
    if (!project?.id || preferencesProjectId !== project.id) return;
    writeMediaLibraryPreferences(project.id, {
      view: mediaView,
      typeFilter: mediaTypeFilter,
      usageFilter: mediaUsageFilter,
      thumbnailScale: mediaThumbnailScale,
      virtualFolders: mediaFolders,
      folderByMediaId: mediaFolderById,
      collapsedFolders: collapsedMediaFolders,
    });
  }, [project?.id, preferencesProjectId, mediaView, mediaTypeFilter, mediaUsageFilter, mediaThumbnailScale, mediaFolders, mediaFolderById, collapsedMediaFolders]);
  const mediaProxyContextItem = mediaProxyContextMenu
    ? media.find((item) => item.id === mediaProxyContextMenu.mediaId && item.media_type === 'video' && !item.missing)
    : undefined;
  const mediaProxyContextState = mediaProxyContextItem ? proxyItems[mediaProxyContextItem.id] : undefined;
  const selectedMedia = media.find((item) => item.id === selectedMediaId);
  const selectedVideo = media.find(
    (item) => item.id === selectedMediaId && item.media_type === 'video'
  );
  const selectedAudio = selectedMedia?.media_type === 'audio' ? selectedMedia : null;
  const switchProxy = useCallback((id: string, enabled: boolean) => {
    if (montagePlaying) {
      setMontageGateReady(false);
      montageClockRef.current = { baseTime: montageTimeRef.current, startedAt: performance.now() };
    }
    setMontageSeekRevision((revision) => revision + 1);
    setProxyItems((current) => current[id] ? { ...current, [id]: { ...current[id], enabled } } : current);
  }, [montagePlaying]);
  const cancelProxyGeneration = (id: string, name?: string) => {
    const requestId = proxyItemsRef.current[id]?.requestId;
    if (requestId) {
      cancelledProxyRequests.current.add(requestId);
      void cancelProxyVideo(requestId).catch(() => {});
      publishAnalysisNotice({ state: 'cancelled', message: ui('proxyCancelled', { value: name ?? ui('videoLower') }) }, 4500);
    }
    setAnalysisTask(`proxy:${id}`, null);
    setProxyItems((current) => { const next = { ...current }; delete next[id]; return next; });
  };
  const prepareProxy = async (item: MediaReference) => {
    const sessionId = session?.session_id;
    if (!sessionId || proxyItemsRef.current[item.id]?.status === 'pending') return;
    const requestId = globalThis.crypto.randomUUID();
    setProxyItems((current) => ({ ...current, [item.id]: { status: 'pending', requestId } }));
    setAnalysisTask(`proxy:${item.id}`, { kind: 'proxy', label: ui('proxyProgress', { value: item.name }),
      cancel: () => cancelProxyGeneration(item.id, item.name) });
    try {
      const source = await allowVideoPreview(item.path, sessionId);
      if (proxySessionRef.current !== sessionId || cancelledProxyRequests.current.has(requestId)) return;
      const path = await generateProxyVideo(source, sessionId, requestId);
      if (proxySessionRef.current !== sessionId || cancelledProxyRequests.current.has(requestId)) return;
      setProxyItems((current) => ({ ...current, [item.id]: { status: 'ready', path, enabled: false } }));
      publishAnalysisNotice({ state: 'completed', message: ui('proxyReady', { value: item.name }) }, 5000);
    } catch (cause) {
      if (proxySessionRef.current === sessionId && !cancelledProxyRequests.current.has(requestId)) {
        const message = errorMessage(cause, ui('proxyFailed'));
        setProxyItems((current) => ({ ...current, [item.id]: { status: 'error', error: message } }));
        publishAnalysisNotice({ state: 'error', message: ui('proxyFailureNotice', { value: item.name }), details: message });
      }
    } finally {
      setAnalysisTask(`proxy:${item.id}`, null);
      cancelledProxyRequests.current.delete(requestId);
    }
  };
  const selectedImage = selectedMedia?.media_type === 'image' ? selectedMedia : null;
  const selectedVideoResolution =
    videoResolution ??
    (selectedVideo?.metadata?.width && selectedVideo.metadata.height
      ? `${selectedVideo.metadata.width} × ${selectedVideo.metadata.height}`
      : null);
  const selectedVideoFrameRate = selectedVideo?.metadata?.frame_rate;
  const canEditTimeline = useCallback(() => !activeMediaOperation.current && !closingRef.current
    && !showCloseConfirmation && !showSettings && !showApplicationSettings && closeProtectionStatus === 'ready',
  [showCloseConfirmation, showSettings, showApplicationSettings, closeProtectionStatus]);
  const handleAddSelectedMediaToTimeline = () => {
    if (!project || !selectedMedia || !canEditTimeline()) return;
    try {
      commitTimelineProjectChange(addMediaAtTime(project, selectedMedia, 0, true));
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, ui('addMediaFailed')));
    }
  };
  const beginMediaPointerDrag = (event: ReactPointerEvent, item: MediaReference) => {
    if (event.button !== 0 || item.missing || !canEditTimeline()) return;
    if (event.target instanceof Element && event.target.closest('button:not(.media-item-select)')) return;
    pointerMediaDragRef.current = { id: item.id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, active: false };
  };
  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = pointerMediaDragRef.current;
      const timeline = projectTimelineRef.current;
      if (!drag || drag.pointerId !== event.pointerId || !timeline || !project) return;
      if (!drag.active && !isTimelineDrag(drag.x, drag.y, event.clientX, event.clientY)) return;
      drag.active = true;
      const item = project.media.find((entry) => entry.id === drag.id);
      const target = timeline.mediaTargetAt(event.clientX, event.clientY, item?.media_type === 'audio' ? 'audio' : 'video');
      let range: { start: number; duration: number } | null = null;
      if (target && item && canEditTimeline()) {
        try {
          const { startFrame, durationFrames, fps } = planMediaInsertion(project, item, target.seconds, false, target.kind, target.trackId, target.insertTrackIndex);
          range = { start: projectFramesToSeconds(startFrame, fps), duration: projectFramesToSeconds(durationFrames, fps) };
        } catch { /* An occupied or incompatible row gets the invalid marker. */ }
      }
      timeline.showMediaTarget(event.clientX, event.clientY, range, item?.media_type === 'audio' ? 'audio' : 'video');
    };
    const cancel = () => {
      pointerMediaDragRef.current = null;
      projectTimelineRef.current?.clearMediaTarget();
    };
    const onUp = (event: PointerEvent) => {
      const drag = pointerMediaDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const item = project?.media.find((entry) => entry.id === drag.id);
      const target = projectTimelineRef.current?.mediaTargetAt(event.clientX, event.clientY, item?.media_type === 'audio' ? 'audio' : 'video');
      cancel();
      if (!drag.active) return;
      suppressMediaClickRef.current = true;
      window.setTimeout(() => { suppressMediaClickRef.current = false; }, 0);
      if (!project || !item || !target || !canEditTimeline()) return;
      try {
        commitTimelineProjectChange(addMediaAtTime(project, item, target.seconds, false, target.kind, target.trackId, target.insertTrackIndex));
        setError(null);
      } catch (cause) {
        setError(errorMessage(cause, ui('dropMediaFailed')));
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', cancel);
    return () => {
      cancel();
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', cancel);
    };
  }, [project, canEditTimeline, commitTimelineProjectChange, ui]);
  const previewIsReady = Boolean(previewUrl && !previewLoading && !previewError);
  const previewIsPlayable = Boolean(previewIsReady && (selectedVideo || selectedAudio));
  const montageDuration = useMemo(() => project ? timelineDurationSeconds(project) : 0, [project]);

  useEffect(() => {
    if (montageTimeRef.current <= montageDuration) return;
    montageTimeRef.current = montageDuration;
    montageMonitorClock.setTime(montageDuration);
    setMontageTime(montageDuration);
    setMontageSeekRevision((revision) => revision + 1);
    projectTimelineRef.current?.setPlayhead(montageDuration);
    if (montagePlaying) montageClockRef.current = { baseTime: montageDuration, startedAt: performance.now() };
  }, [montageDuration, montagePlaying, montageMonitorClock]);

  useLayoutEffect(() => {
    previewRequestRef.current += 1;
    setImportNotice(null);
    setImportError(null);
    setMediaSearch('');
    setSelectedLibraryMediaIds(new Set());
    setAgentSelectedClip(undefined);
    setPreviewMode('montage');
    setSelectedMediaId(null);
    setTimelineSourceMediaId(null);
    setPreviewUrl(null);
    setPreviewLoading(false);
    setPreviewError(null);
    setPreviewPlaying(false);
    setPreviewCurrentTime(0);
    setPreviewDuration(null);
    setVideoResolution(null);
    setPreviewNavigation(resetPreviewNavigation());
    montageTimeRef.current = 0;
    montageClockRef.current = { baseTime: 0, startedAt: 0 };
    montageMonitorClock.setTime(0);
    setMontageTime(0);
    setMontagePlaying(false);
    setMontageGateReady(true);
    setMontageSeekRevision((revision) => revision + 1);
    setMontageError(null);
    projectTimelineRef.current?.setPlayhead(0);
    return () => { previewRequestRef.current += 1; };
  }, [project?.id, session?.session_id, session?.path, montageMonitorClock]);

  useEffect(() => {
    const previewMedia = previewMediaRef.current;
    if (!previewMedia) return;
    try {
      previewMedia.volume = previewAudio.volume;
      previewMedia.muted = previewAudio.muted;
    } catch {
      // The WebView can reject volume changes until the media element is ready.
    }
  }, [previewUrl, previewAudio.volume, previewAudio.muted, selectedMediaId, previewMode]);

  useLayoutEffect(() => {
    if (timelineSourceMediaId && !media.some((item) => item.id === timelineSourceMediaId)) setTimelineSourceMediaId(null);
    if (
      selectedMediaId &&
      !media.some((item) => item.id === selectedMediaId)
    ) {
      previewRequestRef.current += 1;
      setSelectedMediaId(null);
      setPreviewUrl(null);
      setPreviewLoading(false);
      setPreviewError(null);
      setPreviewPlaying(false);
      setPreviewCurrentTime(0);
      setPreviewDuration(null);
      setVideoResolution(null);
      setPreviewNavigation(resetPreviewNavigation());
    }
  }, [media, selectedMediaId, timelineSourceMediaId]);

  const handleSelectMedia = useEditorEvent(async (item: MediaReference, reload = false) => {
    setSelectedMediaId(item.id);
    if (!reload && selectedMediaId === item.id && (previewLoading || previewUrl) && !previewError) return;

    const requestId = ++previewRequestRef.current;
    setPreviewUrl(null);
    setPreviewError(null);
    setPreviewLoading(!item.missing);
    setPreviewPlaying(false);
    setPreviewCurrentTime(0);
    setPreviewDuration(null);
    setVideoResolution(null);
    setPreviewNavigation(resetPreviewNavigation());

    if (item.missing || !session) {
      setPreviewLoading(false);
      setPreviewError(ui('missingPreviewMedia'));
      return;
    }

    try {
      const canonicalPath = item.media_type === 'video'
        ? await allowVideoPreview(item.path, session.session_id)
        : item.media_type === 'audio'
          ? await allowAudioPreview(item.path, session.session_id)
          : await allowImagePreview(item.path, session.session_id);
      if (previewRequestRef.current !== requestId) return;
      const url = await playableMediaUrl(canonicalPath, session.session_id);
      if (previewRequestRef.current === requestId) setPreviewUrl(url);
    } catch (cause) {
      if (previewRequestRef.current !== requestId) return;
      setPreviewLoading(false);
      setPreviewError(errorMessage(cause, ui('openPreviewFailed')));
    }
  });

  const previousSelection = useRef(selectedMedia);
  useEffect(() => {
    const previous = previousSelection.current;
    previousSelection.current = selectedMedia;
    if (selectedMedia && previous?.id === selectedMedia.id &&
        (previous.path !== selectedMedia.path || previous.missing !== selectedMedia.missing)) {
      void handleSelectMedia(selectedMedia, true);
    }
  }, [selectedMedia, handleSelectMedia]);

  const seekPreviewTo = (time: number) => {
    const previewMedia = previewMediaRef.current;
    if (!previewMedia || !previewIsPlayable) return;
    const target = clampPreviewTime(time, previewDuration);
    try {
      previewMedia.currentTime = target;
      setPreviewCurrentTime(target);
    } catch {
      // Some media elements cannot seek until metadata is available.
    }
  };

  const seekPreviewBy = (offsetSeconds: number) => {
    const currentTime = previewMediaRef.current?.currentTime;
    const baseTime = typeof currentTime === 'number' && Number.isFinite(currentTime)
      ? currentTime
      : previewCurrentTime;
    seekPreviewTo(baseTime + offsetSeconds);
  };

  const togglePreviewPlayback = async () => {
    const previewMedia = previewMediaRef.current;
    if (!previewMedia || !previewIsPlayable) return;
    if (previewMedia.paused) {
      try {
        await previewMedia.play();
      } catch {
        setPreviewError(ui('playbackFailed'));
      }
    } else {
      previewMedia.pause();
    }
  };

  const applyMontagePosition = (target: number) => {
    montageTimeRef.current = target;
    montageMonitorClock.setTime(target);
    setMontageTime(target);
    setMontageSeekRevision((revision) => revision + 1);
    setMontageError(null);
    if (montagePlaying) {
      montageClockRef.current = { baseTime: target, startedAt: performance.now() };
      setMontageGateReady(false);
    }
    projectTimelineRef.current?.setPlayhead(target);
  };
  const seekMontageTo = (seconds: number) => applyMontagePosition(clampTimelineTime(seconds, montageDuration));

  const toggleMontagePlayback = () => {
    if (montageScrubbing) return;
    if (montagePlaying) {
      const { baseTime, startedAt } = montageClockRef.current;
      const pausedAt = montageGateReady
        ? timelineTimeAtClock(baseTime, startedAt, performance.now(), montageDuration, previewRate)
        : montageTimeRef.current;
      montageTimeRef.current = pausedAt;
      montageMonitorClock.setTime(pausedAt);
      setMontageTime(pausedAt);
      projectTimelineRef.current?.setPlayhead(pausedAt);
      setMontagePlaying(false);
      setMontageGateReady(true);
      return;
    }
    if (montageDuration <= 0) return;
    setMontageError(current => current === ui('monitorTimeout') ? null : current);
    const startAt = timelinePlaybackResumeTime(montageTimeRef.current, montageDuration);
    montageTimeRef.current = startAt;
    montageMonitorClock.setTime(startAt);
    setMontageTime(startAt);
    setMontageSeekRevision((revision) => revision + 1);
    setMontageGateReady(false);
    projectTimelineRef.current?.setPlayhead(startAt);
    montageClockRef.current = { baseTime: startAt, startedAt: performance.now() };
    setMontagePlaying(true);
  };

  // A minimized webview can suspend animation frames while its decoders keep
  // playing beyond the cut. Freeze both displays at the same edit time.
  const pauseWhenHidden = useEditorEvent(() => {
    if (!document.hidden) return;
    resumeAfterScrubRef.current = false;
    if (montagePlaying) toggleMontagePlayback();
  });
  useEffect(() => {
    document.addEventListener('visibilitychange', pauseWhenHidden);
    return () => document.removeEventListener('visibilitychange', pauseWhenHidden);
  }, [pauseWhenHidden]);

  const handleMontagePlaybackReady = useCallback((ready: boolean) => {
    setMontageGateReady(ready);
    if (ready && montagePlaying) {
      montageClockRef.current = { baseTime: montageTimeRef.current, startedAt: performance.now() };
    }
  }, [montagePlaying]);

  const handleTimelineScrubbingChange = (scrubbing: boolean) => {
    if (scrubbing) {
      resumeAfterScrubRef.current = montagePlaying;
      if (montagePlaying) {
        const { baseTime, startedAt } = montageClockRef.current;
        const pausedAt = montageGateReady
          ? timelineTimeAtClock(baseTime, startedAt, performance.now(), montageDuration, previewRate)
          : montageTimeRef.current;
        montageTimeRef.current = pausedAt;
        montageMonitorClock.setTime(pausedAt);
        setMontageTime(pausedAt);
        setMontagePlaying(false);
        setMontageGateReady(true);
      }
      setMontageScrubbing(true);
      return;
    }
    setMontageScrubbing(false);
    if (resumeAfterScrubRef.current) {
      resumeAfterScrubRef.current = false;
      montageClockRef.current = { baseTime: montageTimeRef.current, startedAt: performance.now() };
      setMontageSeekRevision((revision) => revision + 1);
      setMontageGateReady(false);
      setMontagePlaying(true);
    }
  };

  useEffect(() => {
    if (!montagePlaying || !montageGateReady) return;
    let frame = 0;
    const tick = () => {
      const now = performance.now();
      const { baseTime, startedAt } = montageClockRef.current;
      const next = timelineTimeAtClock(baseTime, startedAt, now, montageDuration, previewRate);
      montageTimeRef.current = next;
      montageMonitorClock.setTime(next);
      const updateReadout = now - montageReadoutUpdateRef.current >= 33;
      projectTimelineRef.current?.setPlayhead(next, updateReadout);
      if (updateReadout) {
        montageReadoutUpdateRef.current = now;
        setMontageTime(next);
      }
      if (next >= montageDuration) {
        montageMonitorClock.setTime(montageDuration);
        setMontageTime(montageDuration);
        setMontagePlaying(false);
        setMontageGateReady(true);
        return;
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [montagePlaying, montageGateReady, montageDuration, montageSeekRevision, previewRate, montageMonitorClock]);

  const changePreviewRate = (rate: number) => {
    const now = performance.now();
    const { baseTime, startedAt } = montageClockRef.current;
    if (montagePlaying && montageGateReady) {
      const position = timelineTimeAtClock(baseTime, startedAt, now, montageDuration, previewRate);
      montageClockRef.current = { baseTime: position, startedAt: now };
    }
    setPreviewRate(rate);
  };

  useEffect(() => {
    const media = previewMediaRef.current;
    if (!media) return;
    media.preservesPitch = true;
    media.playbackRate = previewRate;
  }, [previewRate, previewMode, previewUrl]);

  const transportTime = previewMode === 'montage' ? montageTime : previewCurrentTime;
  const transportDuration = previewMode === 'montage' ? montageDuration : previewDuration;
  const transportPlaying = previewMode === 'montage' ? montagePlaying : previewPlaying;
  const transportPlayable = previewMode === 'montage' ? Boolean(project && montageDuration > 0) : previewIsPlayable;
  const transportFrameRate = previewMode === 'montage'
    ? project && Number.isFinite(project.fps) && project.fps > 0
      ? projectFrameRate(project.fps)
      : undefined
    : selectedVideoFrameRate;
  const transportFrameDuration = getFrameDuration(transportFrameRate);
  const seekTransportTo = (seconds: number) => {
    if (previewMode === 'montage') seekMontageTo(seconds);
    else seekPreviewTo(seconds);
  };
  const seekTransportBy = (offset: number) => {
    if (previewMode === 'montage') seekMontageTo(montageTimeRef.current + offset);
    else seekPreviewBy(offset);
  };
  const pauseTransportForNavigation = () => {
    if (previewMode === 'montage') setMontagePlaying(false);
    else previewMediaRef.current?.pause();
  };
  const stepTransportFrame = (direction: -1 | 1, frames = 1) => {
    const current = previewMode === 'montage' ? montageTimeRef.current : previewMediaRef.current?.currentTime ?? previewCurrentTime;
    const duration = previewMode === 'montage' ? montageDuration : previewDuration;
    const target = calculateFrameStepTime(current, duration, transportFrameRate, direction, frames);
    if (target === null) return;
    pauseTransportForNavigation();
    if (Math.abs(target - current) > 1e-8) seekTransportTo(target);
  };
  const navigateTransportCut = (direction: -1 | 1) => {
    if (previewMode !== 'montage' || !project) {
      seekTransportBy(direction * 5);
      return;
    }
    pauseTransportForNavigation();
    seekMontageTo(timelineCutTarget(project, montageTimeRef.current, direction));
  };
  const toggleTransportPlayback = () => {
    if (previewMode === 'montage') toggleMontagePlayback();
    else void togglePreviewPlayback();
  };
  const setPreviewModeSafely = (mode: 'montage' | 'media') => {
    if (mode === previewMode) return;
    if (mode === 'montage') {
      previewMediaRef.current?.pause();
      setPreviewPlaying(false);
    } else {
      if (montagePlaying) toggleMontagePlayback();
    }
    setPreviewMode(mode);
  };

  const handleTimelineClipSelected = (clip: TimelineClip | null) => {
    setAgentSelectedClip(clip?.id);
    setTimelineSourceMediaId(clip?.media_id ?? null);
    if (!clip) return;
    if (montagePlaying || (previewMode === 'media' && previewPlaying)) return;
    setPreviewModeSafely('montage');
    const target = timelineSelectionSeekTarget(
      montageTimeRef.current,
      clip.start.value * clip.start.timebase_num / clip.start.timebase_den,
      clip.duration.value * clip.duration.timebase_num / clip.duration.timebase_den,
      montagePlaying,
    );
    // The selected clip can be part of a paste beyond this render's old end.
    // Its validated start already belongs to the updated timeline.
    if (target !== null) applyMontagePosition(target);
  };

  const executePreviewCommand = (command: PreviewCommand) => {
    switch (command) {
      case 'toggle-playback':
        toggleTransportPlayback();
        break;
      case 'previous-frame':
        stepTransportFrame(-1);
        break;
      case 'next-frame':
        stepTransportFrame(1);
        break;
      case 'previous-marker':
      case 'next-marker': {
        if (!project || previewMode !== 'montage') return;
        const target = timelineMarkerTarget(project, montageTimeRef.current, command === 'next-marker' ? 1 : -1);
        if (target !== undefined) {
          pauseTransportForNavigation();
          seekMontageTo(target);
        }
        return;
      }
      case 'previous-cut':
      case 'next-cut':
        navigateTransportCut(command === 'next-cut' ? 1 : -1);
        break;
      case 'seek-backward-5':
        seekTransportBy(-5);
        break;
      case 'seek-forward-5':
        seekTransportBy(5);
        break;
    }
  };

  const stopHeldArrow = useCallback(() => {
    const held = heldArrowRef.current;
    if (held) cancelAnimationFrame(held.frame);
    heldArrowRef.current = null;
  }, []);
  const previewNavigationBlocked = Boolean(relink) || Boolean(analysisMode) || showExportDialog || showSettings || showApplicationSettings || toolsOpen || showAbout || showCloseConfirmation || Boolean(openEditorMenu)
    || montageScrubbing;
  heldStepRef.current = (direction, frames) => {
    if (previewNavigationBlocked || !transportPlayable || !transportFrameDuration
      || document.hidden || isTextEditingTarget(document.activeElement)
      || projectTimelineRef.current?.hasActivePointerInteraction()) return false;
    stepTransportFrame(direction, frames);
    return true;
  };
  useEffect(() => stopHeldArrow, [stopHeldArrow, previewMode, project?.id, session?.session_id, previewUrl]);

  previewKeyboardHandlerRef.current = (event) => {
    if (!transportPlayable || previewNavigationBlocked) return;
    const target = event.target instanceof Element ? event.target : null;
    const activeElement = document.activeElement instanceof Element ? document.activeElement : null;
    const command = resolvePreviewShortcut(event);
    if (!command) return;
    const frameCommand = command === 'previous-frame' || command === 'next-frame';
    const cutCommand = command === 'previous-cut' || command === 'next-cut'
      || command === 'previous-marker' || command === 'next-marker';
    if (cutCommand && previewMode !== 'montage') return;
    const moveOnClip = frameCommand || cutCommand;
    if (event.repeat && heldArrowRef.current?.key === (event.code || event.key.toLowerCase())) { event.preventDefault(); return; }
    if (shouldIgnorePreviewShortcut({
      command,
      repeat: event.repeat,
      defaultPrevented: event.defaultPrevented,
      targetIsEditing: isTextEditingTarget(target),
      activeElementIsEditing: isTextEditingTarget(activeElement),
      targetIsInteractive: isInteractivePreviewTarget(target) && !(moveOnClip && target?.closest('[data-prototype-action]')),
      activeElementIsInteractive: isInteractivePreviewTarget(activeElement) && !(moveOnClip && activeElement?.closest('[data-prototype-action]')),
      targetInEditorScope: Boolean(target?.closest('[data-editor-playback-shortcut-scope]')),
      activeElementInEditorScope: Boolean(activeElement?.closest('[data-editor-playback-shortcut-scope]')),
      timelineGestureActive: montageScrubbing || projectTimelineRef.current?.hasActivePointerInteraction() === true,
    })) return;
    if (frameCommand && transportFrameDuration === null) return;

    event.preventDefault();
    stopHeldArrow();
    executePreviewCommand(command);
    if (frameCommand) {
      const direction = command === 'next-frame' ? 1 : -1;
      const started = performance.now();
      let nextStep = started + 280;
      const held = { key: event.code || event.key.toLowerCase(), frame: 0 };
      const tick = (now: number) => {
        if (heldArrowRef.current !== held) return;
        if (now >= nextStep) {
          if (!heldStepRef.current(direction, previewHoldFrameStride(now - started))) { stopHeldArrow(); return; }
          nextStep = now + 50;
        }
        held.frame = requestAnimationFrame(tick);
      };
      heldArrowRef.current = held;
      held.frame = requestAnimationFrame(tick);
    }
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => previewKeyboardHandlerRef.current(event);
    const handleKeyUp = (event: KeyboardEvent) => {
      if ((event.code || event.key.toLowerCase()) === heldArrowRef.current?.key || ['Shift', 'Control', 'Meta', 'Alt'].includes(event.key)) stopHeldArrow();
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('blur', stopHeldArrow);
    document.addEventListener('visibilitychange', stopHeldArrow);
    return () => {
      stopHeldArrow();
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('blur', stopHeldArrow);
      document.removeEventListener('visibilitychange', stopHeldArrow);
    };
  }, [stopHeldArrow]);

  const getPreviewNavigationViewport = () => ({
    width: previewFrameRef.current?.clientWidth ?? 0,
    height: previewFrameRef.current?.clientHeight ?? 0,
  });

  const zoomPreviewFromCenter = (factor: number) => {
    const viewport = getPreviewNavigationViewport();
    setPreviewNavigation(current => zoomPreviewAtPoint(current, current.scale * factor, viewport,
      { x: viewport.width / 2, y: viewport.height / 2 }));
  };

  previewWheelHandlerRef.current = (event) => {
    if (previewMode !== 'media' || !previewIsReady || selectedAudio) return;
    const previewFrame = previewFrameRef.current;
    if (!previewFrame) return;

    event.preventDefault();
    const rect = previewFrame.getBoundingClientRect();
    const point = {
      x: event.clientX - rect.left - previewFrame.clientLeft,
      y: event.clientY - rect.top - previewFrame.clientTop,
    };
    const viewport = getPreviewNavigationViewport();
    const zoomFactor = Math.exp(-event.deltaY * 0.0015);
    setPreviewNavigation((current) => zoomPreviewAtPoint(
      current,
      current.scale * zoomFactor,
      viewport,
      point,
    ));
  };

  useEffect(() => {
    const previewFrame = previewFrameRef.current;
    if (!previewFrame) return;
    const handleWheel = (event: WheelEvent) => previewWheelHandlerRef.current(event);
    previewFrame.addEventListener('wheel', handleWheel, { passive: false });
    return () => previewFrame.removeEventListener('wheel', handleWheel);
  }, []);

  const startPreviewPan = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !previewIsReady || selectedAudio || previewNavigation.scale <= 1) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    previewPanDragRef.current = {
      pointerId: event.pointerId,
      lastX: event.clientX,
      lastY: event.clientY,
    };
    setPreviewPanning(true);
  };

  const movePreviewPan = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = previewPanDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - drag.lastX;
    const deltaY = event.clientY - drag.lastY;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    const viewport = getPreviewNavigationViewport();
    setPreviewNavigation((current) => panPreviewBy(
      current,
      deltaX,
      deltaY,
      viewport,
    ));
  };

  const stopPreviewPan = (event: React.PointerEvent<HTMLDivElement>) => {
    if (previewPanDragRef.current?.pointerId !== event.pointerId) return;
    previewPanDragRef.current = null;
    setPreviewPanning(false);
  };

  const mediaCounts = useMemo(() => {
    const counts = { video: 0, audio: 0, image: 0 };
    for (const item of media) counts[item.media_type]++;
    return counts;
  }, [media]);

  const isCurrentPreview = (element: HTMLMediaElement | HTMLImageElement) =>
    element.currentSrc === previewUrl;

  const handlePreviewMetadata = (element: HTMLMediaElement) => {
    if (!isCurrentPreview(element)) return;
    setPreviewDuration(Number.isFinite(element.duration) && element.duration >= 0
      ? element.duration
      : null);
    if (element instanceof HTMLVideoElement && element.videoWidth > 0 && element.videoHeight > 0) {
      setVideoResolution(`${element.videoWidth} × ${element.videoHeight}`);
    } else {
      setVideoResolution(null);
    }
  };

  const handlePreviewReady = (element: HTMLMediaElement) => {
    if (isCurrentPreview(element)) setPreviewLoading(false);
  };

  const handlePreviewTime = (element: HTMLMediaElement) => {
    if (isCurrentPreview(element)) setPreviewCurrentTime(element.currentTime);
  };

  const handlePreviewError = (element: HTMLMediaElement) => {
    if (!isCurrentPreview(element)) return;
    const unsupported = element.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED;
    setPreviewLoading(false);
    setPreviewPlaying(false);
    setPreviewError(selectedAudio
      ? unsupported
        ? ui('audioCodecUnsupported')
        : ui('audioUnreadable')
      : unsupported
        ? ui('videoCodecUnsupported')
        : ui('videoUnreadable'));
  };

  const selectedAudioDetails = selectedAudio
    ? [
        selectedAudio.metadata?.container,
        selectedAudio.metadata?.codec?.toUpperCase(),
        selectedAudio.metadata?.sample_rate_hz
          ? ui('sampleRateKhz', { rate: preciseNumber(selectedAudio.metadata.sample_rate_hz / 1000) })
          : null,
        selectedAudio.metadata?.channels
          ? uiCount('channelOne', 'channelOther', selectedAudio.metadata.channels)
          : null,
      ].filter((value): value is string => Boolean(value)).join(' · ')
    : '';

  const previewHeaderInfo = selectedVideoResolution
    ?? (selectedImage && videoResolution ? videoResolution : null)
    ?? (selectedAudio ? selectedAudioDetails || 'Audio' : ui('noMediaSelected'));

  const selectTimelineMedia = useEditorEvent((item: MediaReference, revealInLibrary = false) => {
    setTimelineSourceMediaId(item.id);
    if (revealInLibrary) {
      // Only an explicit reveal may change the user's filters. Ordinary clip
      // selection must leave the library search and folder layout alone.
      if (mediaSearch && !filterAndSortMedia([item], {
        query: mediaSearch, type: 'all', usage: 'all', usedMediaIds,
      }).length) setMediaSearch('');
      if (mediaTypeFilter !== 'all' && mediaTypeFilter !== item.media_type) setMediaTypeFilter('all');
      if (mediaUsageFilter !== 'all' && mediaUsageFilter !== (usedMediaIds.has(item.id) ? 'used' : 'unused')) {
        setMediaUsageFilter('all');
      }
      const assigned = mediaFolderById[item.id];
      const folder = assigned && mediaFolders.includes(assigned) ? assigned : '';
      setCollapsedMediaFolders(current => current.includes(folder) ? current.filter(name => name !== folder) : current);
      setRevealMediaId(item.id);
    }
    if (!transportPlaying) void handleSelectMedia(item);
  });
  useLayoutEffect(() => {
    if (!revealMediaId) return;
    const target = Array.from(mediaLibraryRef.current?.querySelectorAll<HTMLElement>('[data-media-id]') ?? [])
      .find(element => element.dataset.mediaId === revealMediaId);
    target?.scrollIntoView({ block: 'nearest' });
    setRevealMediaId(undefined);
  }, [revealMediaId]);
  const selectTimelineClip = useEditorEvent(handleTimelineClipSelected);
  const addTimelineTrack = useEditorEvent((kind: 'video' | 'audio') =>
    project && canEditTimeline() ? createTimelineTrack(project, kind) : undefined);
  const changeTimelineMode = useEditorEvent(changeTimelineLayoutMode);
  const changeTimelinePlayhead = useEditorEvent(seekMontageTo);
  const changeTimelineScrubbing = useEditorEvent(handleTimelineScrubbingChange);
  const timelineCommandState = (paletteOpen || openEditorMenu === 'edit' || openEditorMenu === 'clip'
    ? projectTimelineRef.current?.getCommandState() : undefined) ?? {
    clipCount: 0,
    hasSelection: false,
    selectionCount: 0,
    canUndo: false,
    canRedo: false,
    hasClipboard: false,
    exchangeMode: false,
    activeTool: 'select' as const,
    magnetEnabled: true,
    fitMode: false,
    workspaceMode: timelineLayoutMode,
    canSplitAtPlayhead: false, canBeats: false, canRipple: false, canLockTrack: false,
  };
  const timelineCanEdit = Boolean(project) && canEditTimeline();
  const { canInspect, inspectorOpen, toggleInspector, inspectorLabel, inspectorHint, inspectorPanel, transformPreview } = useClipInspector({
    project, sessionId: session?.session_id, selectedId: agentSelectedClip, editable: timelineCanEdit,
    frame: previewFrameRef, clock: montageMonitorClock, canvasRatio: previewAspectRatio.width / previewAspectRatio.height,
    playing: montagePlaying, montage: previewMode === 'montage',
    show: time => {
      pauseTransportForNavigation();
      setPreviewModeSafely('montage');
      seekMontageTo(time);
    },
    commit: next => Boolean(projectTimelineRef.current?.commitExternalChange(next)),
  });
  const mediaCheckAllowed = useEditorEvent(() => !relink && !showExportDialog && !exportRequestRef.current
    && !showKeyboardShortcuts && !showAbout && canEditTimeline() && !projectTimelineRef.current?.hasActivePointerInteraction());
  const checkMedia = useEditorEvent(async (manual: boolean) => {
    if (!project || !session || checkingMedia || !project.media.length || !mediaCheckAllowed()) return;
    if (!manual && (analysisMode || transportPlaying || getAnalysisTask())) return;
    const stillCurrent = () => analysisContext.current.project === project &&
      analysisContext.current.session?.session_id === session.session_id && mediaCheckAllowed();
    setCheckingMedia(true);
    try {
      const updated = await refreshProjectMedia(session.session_id, project.media);
      if (!stillCurrent()) return;
      const next = updated === project.media ? project : { ...project, media: updated };
      if (next !== project) onProjectChanged(next);
      if (!manual) return;
      if (!updated.some(m => m.missing)) {
        publishAnalysisNotice({ state: 'completed', message: ui('mediaOnline') }, 3500);
      } else if (getAnalysisTask()) {
        publishAnalysisNotice({ state: 'error', message: ui('relinkWait') }, 5000);
      } else {
        pauseTransportForNavigation();
        setRelink({ project: next, sessionId: session.session_id });
      }
    } catch {
      if (manual && stillCurrent()) publishAnalysisNotice({ state: 'error', message: ui('refreshFailed') });
    } finally {
      setCheckingMedia(false);
    }
  });
  useEffect(() => {
    let away: number | undefined;
    const blur = () => { away = performance.now(); };
    const focus = () => {
      if (away !== undefined && performance.now() - away >= 5000) void checkMedia(false);
      away = undefined;
    };
    window.addEventListener('blur', blur);
    window.addEventListener('focus', focus);
    return () => {
      window.removeEventListener('blur', blur);
      window.removeEventListener('focus', focus);
    };
  }, [checkMedia, session?.session_id]);
  useEffect(() => {
    if (relink && relink.sessionId !== session?.session_id) setRelink(undefined);
  }, [session?.session_id, relink]);
  const selectedCadence = EXPORT_CADENCES.find(([value]) => value === exportCadence)?.[1] ?? project?.fps;
  const exportDimensions = exportResolution === 'custom'
    ? { width: Number(exportWidth), height: Number(exportHeight) }
    : projectExportDimensions(project?.resolution, exportResolution);
  const exportDimensionsValid = [exportDimensions.width, exportDimensions.height].every((n) => Number.isInteger(n) && n >= 2 && n <= 8192 && n % 2 === 0);
  const customVideoBitrate = exportBitrateMode === 'custom' ? Number(exportBitrate) : undefined;
  const exportBitrateValid = customVideoBitrate === undefined || (customVideoBitrate >= 0.1 && customVideoBitrate <= 300);
  const exportErrorPresentation = useMemo(() => {
    if (!exportError) return null;
    if (exporting) {
      const summary = exportText('cancelFailed');
      return { summary, details: exportError === summary ? undefined : exportError };
    }
    return presentExportError(exportError, locale, editable);
  }, [exportError, locale, editable, exporting, exportText]);
  const advancedChanged = exportBitrateMode !== 'auto' || exportEncoder !== 'auto'
    || (exportAudioEnabled && (exportAudioBitrate !== 192 || exportAudioRate !== 48000));
  const resetAdvanced = () => {
    setExportEncoder('auto');
    setExportBitrateMode('auto');
    setExportBitrate('12');
    setExportAudioBitrate(192);
    setExportAudioRate(48000);
  };
  const fixedQuality = exportBitrateMode === 'custom' && exportEncoder === 'vaapi';
  const amfLimit = exportBitrateMode === 'custom' && exportEncoder === 'amf';
  const effectiveQuality = amfLimit && exportQuality === 'maximum' ? 'high' : exportQuality;
  const checkingEncoder = encoderDetectionLoading && exportEncoder !== 'auto' && exportEncoder !== 'libx264';
  const exportInvalid = !editable && (!exportDimensionsValid || !exportBitrateValid || checkingEncoder);
  const { review: exportReview, missing: missingInput } = useExportReview(showExportDialog ? project : null,
    session?.session_id, editable ? project?.fps : selectedCadence, montageDuration,
    editable || exportAudioEnabled, !editable && stopAtLastPicture, editable);
  const firstBlackFrame = exportReview?.firstGap ?? exportReview?.tail;
  const needsExportPath = !exportPath || Boolean(exportResult || exchangeResult) || exportErrorPresentation?.summary === exportText('existingTarget');
  const exportDuration = (duration: number) => {
    const millis = Math.round(duration * 1000);
    const time = formatMediaDuration(ui, millis / 1000);
    return millis % 1000 ? time + (locale === 'fr' ? ',' : '.') + String(millis % 1000).padStart(3, '0') : time;
  };
  const exportBlocked = !session ? exportText('saveProjectFirst') : montageDuration <= 0 ? exportText('noExportableClips')
    : missingInput ? exportText('missingUsed', { time: exportDuration(missingInput.time), name: missingInput.name }) : null;
  useEffect(() => {
    const input = exportPathInput.current;
    if (input && exportPath) {
      input.focus({ preventScroll: true });
      input.scrollLeft = input.scrollWidth;
    }
  }, [exportPath]);
  useEffect(() => {
    if (showExportDialog && (exportError || exportResult || exchangeResult || exporting || exportPhase === 'cancelled')) {
      exportFeedback.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [showExportDialog, exportError, exportResult, exchangeResult, exporting, exportPhase]);
  const refreshExportEncoders = useCallback(async (refresh = false) => {
    const detection = encoderDetectionRef.current;
    if (!refresh && detection.ready) return;
    if (detection.pending) return;
    setEncoderDetectionLoading(true);
    setEncoderDetectionError(null);
    const pending = detectH264Hardware(refresh);
    detection.pending = pending;
    try {
      const encoders = await pending;
      detection.ready = true;
      setAvailableExportEncoders(encoders);
      setExportEncoder(current => current === 'auto' || current === 'libx264'
        || encoders.some(item => item.encoder === 'h264_' + current) ? current : 'auto');
    } catch (cause) {
      setEncoderDetectionError(errorMessage(cause, exportText('probeFailed')));
    } finally {
      detection.pending = null;
      setEncoderDetectionLoading(false);
    }
  }, [exportText]);
  useEffect(() => {
    if (showExportDialog && advancedExport && !editable) void refreshExportEncoders();
  }, [showExportDialog, advancedExport, editable, refreshExportEncoders]);

  const changeExportFormat = (format: typeof outputFormat) => {
    if (exporting || exportPickerOpen.current || exportRequestRef.current) return;
    setOutputFormat(format);
    setExchangeResult(null);
    setExportPath(null);
    setExportProgress(0);
    setExportError(null);
    setExportDiagnosticsNotice(null);
    setExportResult(null);
    setExportPhase('idle');
  };
  const openExportDialog = () => {
    setOpenEditorMenu(null);
    pauseTransportForNavigation();
    if (lastExportSession.current !== session?.session_id) {
      lastExportSession.current = session?.session_id;
      setExportResolution('project');
      setExportWidth('1920');
      setExportHeight('1080');
      setExportCadence('');
      setExportAudioEnabled(true);
      resetAdvanced();
      setExportQuality('standard');
    }
    setStopAtLastPicture(false);
    setAdvancedExport(!exportBitrateValid);
    changeExportFormat('mp4');
    setShowExportDialog(true);
  };

  const copyExportDiagnostics = async () => {
    if (!exportError) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(exportError);
      setExportDiagnosticsNotice(exportText('copied'));
    } catch {
      setExportDiagnosticsNotice(exportText('copyFailed'));
    }
  };

  const chooseExportPath = async () => {
    if (!session || exportBlocked || exportRequestRef.current || exportPickerOpen.current || closingRef.current) return;
    exportPickerOpen.current = true;
    setChoosingExportPath(true);
    try {
      const defaultPath = exportPath ?? `${session.path.replace(/\.amvproj$/i, '')}.${outputFormat}`;
      const selectedPath = await saveDialog({
        title: exportText('outputPath'),
        defaultPath,
        filters: [{ name: outputFormat === 'mp4' ? exportText('mp4Filter') : outputFormat.toUpperCase(), extensions: [outputFormat] }],
      });
      if (typeof selectedPath === 'string' && selectedPath.trim()) {
        const suffix = '.' + outputFormat;
        const outputPath = selectedPath.toLowerCase().endsWith(suffix) ? selectedPath : selectedPath + suffix;
        setExchangeResult(null);
        setExportPath(outputPath);
        setExportError(null);
        setExportDiagnosticsNotice(null);
        setExportResult(null);
        setExportProgress(0);
        setExportPhase('idle');
      }
    } catch (cause) {
      setExportError(errorMessage(cause, exportText('pathFailed')));
    } finally {
      exportPickerOpen.current = false;
      setChoosingExportPath(false);
    }
  };

  const startExport = async () => {
    if (!project || !session || exportBlocked || exportPickerOpen.current || exportRequestRef.current || closingRef.current || activeMediaOperation.current) return;
    if (exportInvalid) return;
    // Choosing a destination and starting the render are distinct user actions.
    if (!exportPath || needsExportPath) return chooseExportPath();
    setExporting(true);
    const now = performance.now();
    exportTimes.current = { started: now, encodingStarted: now, advanced: now };
    setExportProgress(0);
    setExportError(null);
    setExportDiagnosticsNotice(null);
    setExportResult(null);
    const requestId = globalThis.crypto?.randomUUID?.()
      ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const request = { id: requestId, registered: false, cancelling: false };
    exportRequestRef.current = request;
    setExportPhase('preparing');
    let unlisten: (() => void) | null = null;
    try {
      unlisten = await listen<TimelineExportProgress>('timeline-export-progress', ({ payload }) => {
        if (payload.requestId === requestId && exportRequestRef.current === request
          && !request.cancelling && Number.isFinite(payload.progress)) {
          if (payload.stage === 'complete') return;
          const now = performance.now();
          if (payload.stage === 'checkingSources' || payload.stage === 'encoding') {
            if (payload.stage === 'encoding' && payload.progress === 0) exportTimes.current.encodingStarted = now;
            exportTimes.current.advanced = now;
            setExportProgress(Math.max(0, Math.min(1, payload.progress)));
          }
          setExportPhase(payload.stage);
        }
      });
      if (request.cancelling) {
        setExportPhase('cancelled');
        return;
      }
      await prepareTimelineExport(requestId);
      request.registered = true;
      if (request.cancelling) {
        await cancelTimelineExport(request.id, true);
        setExportPhase('cancelled');
        return;
      }
      if (outputFormat !== 'mp4') {
        const result = await exportEditableTimeline(project, session.path, session.session_id, exportPath, requestId, outputFormat);
        setExchangeResult(result);
        setExportError(null);
        setExportPhase('idle');
        recordNotice({ state: 'completed', message: exportText('exchangeDone') + ' · ' + project.name, details: readablePath(result.outputPath) });
        return;
      }
      const result = await exportTimelineMp4(
        project, session.path, session.session_id, exportPath, requestId, exportEncoder,
        exportDimensions.width, exportDimensions.height, effectiveQuality, customVideoBitrate,
        {
          frameRate: exportCadence || undefined,
          stopAtLastPicture: exportReview?.stopAtLastPicture ?? false,
          audioEnabled: exportAudioEnabled,
          audioBitrateKbps: exportAudioEnabled ? exportAudioBitrate : undefined,
          audioSampleRate: exportAudioEnabled ? exportAudioRate : undefined,
        },
      );
      setExportProgress(1);
      setExportError(null);
      setExportPhase('idle');
      setExportResult(result);
      recordNotice({ state: 'completed', message: (fr ? 'MP4 exporté · ' : 'MP4 exported · ') + project.name, details: readablePath(result.outputPath) });
    } catch (cause) {
      if (request.registered) await cancelTimelineExport(request.id, true).catch(() => undefined);
      const failure = exportText(editable ? 'exchangeError' : 'exportError');
      const message = errorMessage(cause, failure);
      if (message === 'EXPORT_CANCELLED') {
        recordNotice({ state: 'cancelled', message: exportText('cancelled') });
        setExportError(null);
        setExportPhase('cancelled');
      } else {
        setExportPhase('idle');
        setExportError(message);
        recordNotice({ state: 'error', message: failure, details: message });
      }
    } finally {
      unlisten?.();
      exportRequestRef.current = null;
      setExporting(false);
    }
  };

  const requestCancelExport = async () => {
    const request = exportRequestRef.current;
    if (!request || request.cancelling) return;
    request.cancelling = true;
    const previousPhase = exportPhase;
    setExportError(null);
    setExportDiagnosticsNotice(null);
    setExportPhase('cancelling');
    if (!request.registered) return;
    try {
      const accepted = await cancelTimelineExport(request.id);
      // Only a registered job can reach here. Once publication has begun,
      // Rust refuses cancellation and the writer's actual result wins.
      if (!accepted && exportRequestRef.current === request) setExportPhase('finalizing');
    } catch (cause) {
      if (exportRequestRef.current !== request) return;
      request.cancelling = false;
      setExportPhase(previousPhase);
      setExportError(errorMessage(cause, exportText('cancelFailed')));
    }
  };

  useEffect(() => () => {
    const request = exportRequestRef.current;
    if (request) {
      request.cancelling = true;
      if (request.registered) void cancelTimelineExport(request.id, true).catch(() => undefined);
    }
  }, []);

  const closeExportDialog = () => {
    if (exporting || exportPickerOpen.current) return;
    setShowExportDialog(false);
  };
  const showExportPosition = ({ time, clipId }: ExportPosition) => {
    if (exporting || exportPickerOpen.current) return;
    closeExportDialog();
    navigateEditorWorkspace(null);
    setPreviewModeSafely('montage');
    requestAnimationFrame(() => {
      // Selecting the adjacent clip can seek to its start. Leave the cursor in the gap.
      projectTimelineRef.current?.revealClip(clipId, time);
      seekMontageTo(time);
    });
  };
  const locateExportMedia = () => {
    if (exporting || exportPickerOpen.current || checkingMedia) return;
    closeExportDialog();
    navigateEditorWorkspace(null);
    requestAnimationFrame(() => { void checkMedia(true); });
  };
  useEffect(() => {
    if (!showExportDialog || exporting) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !exportPickerOpen.current) setShowExportDialog(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [showExportDialog, exporting]);

  const menuAction = (action: () => void) => () => {
    setOpenEditorMenu(null);
    action();
  };
  const navigateEditorWorkspace = (mode: AnalysisMode | null) => {
    setOpenEditorMenu(null);
    if (mode && !analysisMode) pauseTransportForNavigation();
    setAnalysisMode(mode);
    if (!mode) requestAnimationFrame(() => montageWorkspaceButtonRef.current?.focus());
  };
  const openProjectContextMenu = (x: number, y: number) => {
    if (!session) return;
    const menuWidth = Math.min(280, window.innerWidth - 16);
    const menuHeight = Math.min(360, window.innerHeight - 16);
    setOpenEditorMenu(null);
    setProjectContextMenu({
      left: Math.max(8, Math.min(x, window.innerWidth - menuWidth - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - menuHeight - 8)),
    });
  };
  const openMediaProxyContextMenu = (item: MediaReference, x: number, y: number, trigger: HTMLButtonElement) => {
    if (item.media_type !== 'video' || item.missing) return;
    const menuWidth = Math.min(260, window.innerWidth - 16);
    const menuHeight = Math.min(170, window.innerHeight - 16);
    mediaProxyContextTriggerRef.current = trigger;
    setProjectContextMenu(null);
    setOpenEditorMenu(null);
    setMediaProxyContextMenu({
      mediaId: item.id,
      left: Math.max(8, Math.min(x, window.innerWidth - menuWidth - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - menuHeight - 8)),
    });
  };
  const display = useProgramDisplay({ project, transformPreview, sessionId: session?.session_id, proxies: proxySources,
    clock: montageMonitorClock, playing: montagePlaying && !montageScrubbing && montageGateReady,
    revision: montageSeekRevision, rate: previewRate });
  const fullLabel = display.full ? (fr ? 'Quitter le plein écran' : 'Exit full screen') : (fr ? 'Aperçu plein écran' : 'Full screen preview');
  const otherLabel = display.external ? (fr ? 'Fermer le deuxième écran' : 'Close second display')
    : (fr ? 'Montage sur le deuxième écran' : 'Show edit on second display');
  const startPalette = useEditorEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.repeat || event.isComposing || toolsOpen || relink || showExportDialog ||
        showSettings || showApplicationSettings || showAbout || showCloseConfirmation ||
        document.querySelector('dialog[open],[aria-modal="true"]') || projectTimelineRef.current?.hasActivePointerInteraction()) return;
    const action = resolveEditorCommand(event);
    if (action === 'escape' && display.full) {
      event.preventDefault();
      void display.toggleFull();
      return;
    }
    if (isTextEditingTarget(document.activeElement) || isTextEditingTarget(event.target instanceof Element ? event.target : null)) return;
    if (action === 'palette' && !display.full) {
      event.preventDefault();
      setOpenEditorMenu(null);
      setPaletteOpen(true);
    } else if (action === 'fullscreen' && !analysisMode) {
      event.preventDefault();
      void display.toggleFull();
    }
  });
  useEffect(() => {
    window.addEventListener('keydown', startPalette);
    return () => window.removeEventListener('keydown', startPalette);
  }, [startPalette]);
  const editorMenus: Record<EditorMenuId, { label: string; items: EditorMenuItem[] }> = {
    file: { label: ui('fileMenu'), items: [
      { label: ui('newProjectMenu'), disabled: loading || importing, onSelect: openNewProject },
      { label: ui('openMenu'), disabled: loading || importing, onSelect: handleOpenProjectFromMenu },
      { separator: true, label: '' },
      { label: session ? ui('save') : ui('saveAsProject'), shortcut: keyOf('save'), disabled: !project || loading || importing, onSelect: () => void handleSave() },
      { label: ui('saveAs'), disabled: !project || loading || importing, onSelect: () => void handleSaveAs() },
      { label: ui('refreshMedia'), disabled: !session || !media.length || checkingMedia || loading || importing || exporting, onSelect: () => void checkMedia(true) },
      { separator: true, label: '' },
      { label: exportText('menu'), disabled: !project || loading || importing || exporting, onSelect: openExportDialog },
      { separator: true, label: '' },
      { label: session ? ui('closeProject') : ui('returnHome'), disabled: !project || loading || importing, onSelect: handleClose },
    ] },
    edit: { label: ui('editMenu'), items: [
      { label: ui('undo'), shortcut: keyOf('undo'), disabled: !timelineCanEdit || !timelineCommandState.canUndo, onSelect: () => projectTimelineRef.current?.undo() },
      { label: ui('redo'), shortcut: keyOf('redo'), disabled: !timelineCanEdit || !timelineCommandState.canRedo, onSelect: () => projectTimelineRef.current?.redo() },
      { separator: true, label: '' },
      { label: ui('cut'), shortcut: keyOf('cut'), disabled: !timelineCanEdit || !timelineCommandState.hasSelection, onSelect: () => projectTimelineRef.current?.cut() },
      { label: ui('copy'), shortcut: keyOf('copy'), disabled: !timelineCanEdit || !timelineCommandState.hasSelection, onSelect: () => projectTimelineRef.current?.copy() },
      { label: ui('paste'), shortcut: keyOf('paste'), disabled: !timelineCanEdit || !timelineCommandState.hasClipboard, onSelect: () => projectTimelineRef.current?.paste() },
      { separator: true, label: '' },
      { label: ui('delete'), shortcut: keyOf('delete'), disabled: !timelineCanEdit || !timelineCommandState.hasSelection, onSelect: () => projectTimelineRef.current?.remove() },
      { label: ui('selectAll'), shortcut: keyOf('select-all'), disabled: !timelineCanEdit || !timelineCommandState.clipCount, onSelect: () => projectTimelineRef.current?.selectAll() },
    ] },
    clip: { label: 'Clip', items: [
      { label: inspectorLabel, disabled: !canInspect || !!analysisMode, onSelect: toggleInspector },
      { label: fr ? 'Ajouter ou modifier un marqueur' : 'Add or edit marker', shortcut: keyOf('marker'), disabled: !timelineCanEdit || !!analysisMode || !session, onSelect: () => projectTimelineRef.current?.marker() },
      { label: ui('previousMarker'), shortcut: keyOf('previous-marker'), paletteOnly: !project?.timeline.markers?.length, disabled: previewMode !== 'montage' || !project?.timeline.markers?.length, onSelect: () => executePreviewCommand('previous-marker') },
      { label: ui('nextMarker'), shortcut: keyOf('next-marker'), paletteOnly: !project?.timeline.markers?.length, disabled: previewMode !== 'montage' || !project?.timeline.markers?.length, onSelect: () => executePreviewCommand('next-marker') },
      { label: fr ? 'Magnétisme sur les beats' : 'Snap to music beats', shortcut: keyOf('beats'), disabled: !timelineCommandState.canBeats || !!analysisMode, onSelect: () => projectTimelineRef.current?.toggleBeats() },
      { label: fr ? 'Verrouiller ou déverrouiller la piste' : 'Lock or unlock track', shortcut: keyOf('lock-track'), disabled: !timelineCommandState.canLockTrack || !!analysisMode, onSelect: () => projectTimelineRef.current?.toggleTrackLock() },
      { label: fr ? 'Supprimer et fermer l’espace' : 'Ripple delete', shortcut: keyOf('ripple'), disabled: !timelineCommandState.canRipple || !!analysisMode, onSelect: () => projectTimelineRef.current?.ripple() },
      { label: ui('splitAtPlayhead'), shortcut: keyOf('split'), disabled: !timelineCanEdit || !timelineCommandState.canSplitAtPlayhead, onSelect: () => projectTimelineRef.current?.splitAtPlayhead() },
      { separator: true, label: '' },
      { label: timelineCommandState.exchangeMode ? ui('disableSwap') : ui('enableSwap'), shortcut: keyOf('exchange'), disabled: !timelineCanEdit, onSelect: () => projectTimelineRef.current?.toggleExchange() },
      { label: ui('duplicate'), shortcut: keyOf('duplicate'), disabled: !timelineCanEdit || !timelineCommandState.hasSelection, onSelect: () => projectTimelineRef.current?.duplicate() },
      { separator: true, label: '' },
      { label: ui('addToTimeline'), disabled: !timelineCanEdit || !selectedMedia || selectedMedia.missing, onSelect: handleAddSelectedMediaToTimeline },
      { label: ui('showSourceMedia'), paletteOnly: !timelineCommandState.hasSelection, disabled: !projectTimelineRef.current?.getSelectedMedia(), onSelect: () => { projectTimelineRef.current?.revealSelectedMedia(); } },
    ] },
    view: { label: ui('viewMenu'), items: [
      { label: fullLabel, shortcut: keyOf('fullscreen'), disabled: !!analysisMode, onSelect: () => void display.toggleFull() },
      { label: otherLabel, disabled: !session, onSelect: () => void display.toggleExternal() },
      { label: fr ? 'Réinitialiser les panneaux' : 'Reset panel sizes', onSelect: resetPanels },
      { label: ui('montageMonitor'), disabled: !project, onSelect: () => setPreviewModeSafely('montage') },
      { label: ui('mediaMonitor'), disabled: !selectedMedia || selectedMedia.missing, onSelect: () => { if (selectedMedia) { setPreviewModeSafely('media'); void handleSelectMedia(selectedMedia); } } },
      { separator: true, label: '' },
      { label: `${timelineLayoutMode === 'normal' ? '✓ ' : ''}${ui('layoutNormal')}`, disabled: !project, onSelect: () => projectTimelineRef.current?.setWorkspaceMode('normal') },
      { label: `${timelineLayoutMode === 'montage' ? '✓ ' : ''}${ui('layoutTimelinePlus')}`, disabled: !project, onSelect: () => projectTimelineRef.current?.setWorkspaceMode('montage') },
      { label: timelineLayoutMode === 'maximized' ? ui('restoreTimelineChecked') : ui('maximizeTimeline'), disabled: !project, onSelect: () => projectTimelineRef.current?.setWorkspaceMode(timelineLayoutMode === 'maximized' ? 'normal' : 'maximized') },
      { separator: true, label: '' },
      { label: ui('fitTimeline'), disabled: !project, onSelect: () => projectTimelineRef.current?.fit() },
      { label: ui('zoomOut'), disabled: !project, onSelect: () => projectTimelineRef.current?.zoomOut() },
      { label: ui('zoomIn'), disabled: !project, onSelect: () => projectTimelineRef.current?.zoomIn() },
    ] },
    help: { label: ui('help'), items: [
      { label: ui('about'), onSelect: () => setShowAbout(true) },
    ] },
  };
  const saveStatus = saveError
    ? { label: ui('saveError'), className: 'save-error', title: presentOperationError(saveError, ui('saveFailed'), locale).summary }
    : activeMediaOperation.current === 'save'
      ? { label: ui('saving'), className: 'saving', title: ui('savingProject') }
      : !session
        ? { label: ui('unsavedSession'), className: 'unsaved', title: ui('sessionWithoutFile') }
        : hasUnsavedChanges
          ? { label: ui('unsavedChanges'), className: 'unsaved', title: ui('projectUnsaved') }
          : { label: ui('saved'), className: 'saved', title: ui('projectSaved') };

  const paletteItems: Command[] = paletteOpen ? [
    ...(!analysisMode ? [{ group: ui('fileMenu'), label: ui('importMedia'), terms: 'import video audio musique', disabled: loading || importing, onSelect: () => void handleImport() }] : []),
    { group: ui('workspaces'), label: ui('montage'), terms: 'timeline', onSelect: () => navigateEditorWorkspace(null) },
    { group: ui('workspaces'), label: ui('shotWorkspace'), terms: 'scènes plans scenes favoris doublons shots', disabled: !workspaceSession || loading || importing || exporting, onSelect: () => navigateEditorWorkspace('shots') },
    { group: ui('workspaces'), label: ui('studioWorkspace'), terms: 'automatique AI', disabled: !workspaceSession || loading || importing || exporting, onSelect: () => navigateEditorWorkspace('automatic') },
    { group: ui('help'), label: ui('appSettings'), terms: 'réglages moteurs paramètres librosa', onSelect: () => setShowApplicationSettings(true) },
    { group: ui('help'), label: ui('keyboardShortcuts'), terms: 'touches personnaliser', onSelect: () => setShowKeyboardShortcuts(true) },
    { group: ui('help'), label: ui('activityTitle'), terms: 'historique history', onSelect: () => setActivityOpen(true) },
    ...menuIds.flatMap(id => editorMenus[id].items.flatMap(item => item.onSelect && !item.separator ? [{
      group: editorMenus[id].label, label: item.label.replace(/^✓ /, ''), shortcut: item.shortcut, onSelect: item.onSelect,
      terms: item.label === inspectorLabel ? 'zoom rotation recadrage position vitesse opacité speed crop opacity' : undefined,
      disabled: item.disabled,
    }] : [])),
  ] : [];
  const paletteTitle = ui('findCommand');

  const projectDisplayName = project && !session && project.name === FREE_SESSION_NAME ? ui('freeSession') : project?.name;


  return (
    <>
      <main
        inert={closeProtectionStatus !== 'ready' || Boolean(showApplicationSettings)}
        aria-hidden={closeProtectionStatus !== 'ready' || Boolean(showApplicationSettings)}
        className={`editor ${
          activeSplitter ? 'editor-resizing' : ''
        }`}
      >
      <header className="editor-header">
        <div className="editor-brand">
          <button
            type="button"
            className="editor-home-trigger"
            onClick={() => handleClose()}
            disabled={loading || importing}
            aria-label={ui('returnHome')}
            title={ui('returnHome')}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M3 9.2 10 3l7 6.2v7.3a.5.5 0 0 1-.5.5h-4.2v-5H7.7v5H3.5a.5.5 0 0 1-.5-.5z" />
            </svg>
            <span>{ui('home')}</span>
          </button>

          <div className="editor-brand-title">
            <span className="editor-brand-name" title="AMV STUDIO AI"><img src={amvMascotLogo} alt="AMV STUDIO AI" /></span>
            <h1 title={projectDisplayName}>
              {session ? <button
                ref={projectContextTriggerRef}
                type="button"
                className="editor-project-context-trigger"
                aria-haspopup="menu"
                aria-expanded={Boolean(projectContextMenu)}
                title={ui('projectOptions')}
                onClick={(event) => {
                  const bounds = event.currentTarget.getBoundingClientRect();
                  openProjectContextMenu(bounds.left, bounds.bottom + 4);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openProjectContextMenu(event.clientX, event.clientY);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                  event.preventDefault();
                  const bounds = event.currentTarget.getBoundingClientRect();
                  openProjectContextMenu(bounds.left, bounds.bottom + 4);
                }}
              >{projectDisplayName ?? ui('sessionWithoutProject')}</button> : projectDisplayName ?? ui('sessionWithoutProject')}
            </h1>
            <span className={`editor-save-status ${saveStatus.className}`} role={saveError ? 'alert' : 'status'} title={saveStatus.title}>
              <i aria-hidden="true" />{saveStatus.label}
            </span>
            {recoveryStatus === 'saving' && <span className="editor-recovery-status">{ui('recoveryInProgress')}</span>}
            {!hasUnsavedChanges && recoveryStatus === 'error' && <span className="editor-recovery-status error" role="status">{ui('discardRecoveryFailed')}</span>}
            {recoverySourceConflict && <span className="editor-recovery-status conflict" role="status">{ui('recoveryConflict')}</span>}
          </div>
        </div>

        <nav className="editor-menu-bar" ref={editorMenuRootRef} role="menubar" aria-label={ui('editorMenus')}>
          {menuIds.map((id, menuIndex) => {
            const menu = editorMenus[id];
            const isOpen = openEditorMenu === id;
            return <div className="editor-menu-entry" key={id}>
              <button
                ref={(element) => { editorMenuTriggerRefs.current[id] = element; }}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={isOpen}
                className={`editor-menu-trigger${isOpen ? ' active' : ''}`}
                onClick={() => setOpenEditorMenu((current) => current === id ? null : id)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    setOpenEditorMenu(id);
                  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
                    event.preventDefault();
                    const next = event.key === 'Home' ? 0 : event.key === 'End' ? menuIds.length - 1 : (menuIndex + (event.key === 'ArrowRight' ? 1 : -1) + menuIds.length) % menuIds.length;
                    editorMenuTriggerRefs.current[menuIds[next] ?? 'file']?.focus();
                  }
                }}
              >{menu.label}</button>
              {isOpen && <div className="editor-menu-popover" role="menu" data-editor-menu={id} aria-label={menu.label}>
                {menu.items.filter(item => !item.paletteOnly).map((item, index) => item.separator
                  ? <div className="editor-project-menu-separator" role="separator" key={`${id}-sep-${index}`} />
                  : <button
                      type="button"
                      role="menuitem"
                      key={`${id}-${item.label}-${index}`}
                      disabled={item.disabled}
                      onClick={item.onSelect ? menuAction(item.onSelect) : undefined}
                    >
                      <span>{item.label}</span>{item.shortcut && <kbd>{item.shortcut}</kbd>}
                    </button>)}
              </div>}
            </div>;
          })}
          <button
            ref={shortcutsHelpTriggerRef}
            type="button"
            className="editor-shortcuts-trigger"
            onClick={() => { setOpenEditorMenu(null); setShowKeyboardShortcuts(true); }}
            aria-label={ui('keyboardShortcuts')}
            title={ui('keyboardShortcuts')}
          ><span aria-hidden="true">⌨</span></button>
          <button type="button" className="command-search" aria-label={paletteTitle} title={paletteTitle}
            aria-keyshortcuts={ariaShortcut('palette')} onClick={() => { setOpenEditorMenu(null); setPaletteOpen(true); }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="10" cy="10" r="6.8"/><path d="m15 15 6 6"/></svg>
            <kbd>{keyOf('palette')}</kbd>
          </button>
          <ActivityTrigger onOpen={() => { setOpenEditorMenu(null); setActivityOpen(true); }} />
        </nav>

        <nav className="editor-workspace-nav" aria-label={ui('workspaces')}>
          <button ref={montageWorkspaceButtonRef} type="button" aria-pressed={!analysisMode}
            className={!analysisMode ? 'active' : ''} onClick={() => navigateEditorWorkspace(null)}>
            {ui('montage')}
          </button>
          <button type="button" aria-pressed={analysisMode === 'shots'} className={analysisMode === 'shots' ? 'active' : ''}
            disabled={!workspaceSession || loading || importing || exporting} title={ui('openShotWorkspace')}
            onClick={() => navigateEditorWorkspace('shots')}>
            {ui('shotWorkspace')}
          </button>
          <button type="button" disabled={!workspaceSession || loading || importing || exporting}
            aria-pressed={analysisMode === 'automatic'} className={analysisMode === 'automatic' ? 'active' : ''}
            onClick={() => navigateEditorWorkspace('automatic')}>{ui('studioWorkspace')}</button>
        </nav>


        <div className="editor-header-actions">
          {workspaceSession && <button className="editor-agent-trigger" type="button" aria-expanded={analysisMode !== 'shots' && agentOpen}
            disabled={!session || analysisMode === 'shots'} title={!session ? ui('saveAsProject') : undefined}
            onClick={() => setAgentOpen(!agentOpen)}>{agentText('title')}</button>}
          <button
            type="button"
            className="editor-export-trigger"
            onClick={openExportDialog}
            disabled={!project || loading || importing || exporting}
            aria-label={exportText('title')}
            title={exportText(!session ? 'saveProjectFirst' : 'title')}
          >{exportText('open')}</button>
          <button
            type="button"
            className="editor-settings-trigger"
            onClick={() => setShowApplicationSettings(true)}
            aria-label={ui('appSettings')}
            title={ui('appSettings')}
          ><span aria-hidden="true">⚙</span></button>
        </div>
      </header>

      {recoveryError && hasUnsavedChanges && (
        <div className="editor-recovery-warning" role="status">
          <div>
            <strong>{ui('recoverySaveHint')}</strong>
            <span>{presentOperationError(recoveryError, ui('recoveryUnavailable'), locale).summary}</span>
          </div>
          <button type="button" disabled={loading || importing || !project} onClick={() => void handleSave()}>
            {ui('recoverySaveNow')}
          </button>
        </div>
      )}
      <AnalysisTaskIndicator onNavigate={navigateEditorWorkspace} studioOpen={analysisMode === 'automatic'} shotsOpen={analysisMode === 'shots'} />
      {error && !showCloseConfirmation && !showSettings && <div className="editor-save-error" role="alert">
        <button type="button" aria-label={ui('dismissNotice')} onClick={() => setError(null)}>×</button>
        <OperationErrorContent error={error} fallback={ui('unexpectedError')} />
      </div>}
      {!analysisMode && <MediaDependencyControls status={mediaDependencies} onlyIfNeeded />}
      <div className="editor-workspaces">
      <div className={montageAgentVisible ? 'amv-agent-layout amv-agent-layout-open' : 'amv-agent-layout'}
        inert={Boolean(analysisMode)} data-workspace-inactive={Boolean(analysisMode)}>
      <div
        className={`editor-body ${dropHoverTarget === 'workspace' ? 'editor-body-drop-target' : ''}`}
        ref={editorBodyRef}
        data-editor-playback-shortcut-scope
      >
        <div
          className="editor-main"
          ref={editorMainRef}
          style={{
            '--media-width': `${mediaWidth}px`,
            '--editor-main-min-height': `${minimumWorkspaceMainHeight(timelineLayoutMode)}px`,
          } as CSSProperties}
        >
          <aside
            className={`editor-media ${dropHoverTarget === 'media' ? 'editor-media-drop-target' : ''}`}
            ref={mediaLibraryRef}
          >
            <div className="panel-heading">
              <h2>{ui('mediaLibrary')}</h2>

              <button
                type="button"
                onClick={() => void handleImport()}
                disabled={importing || loading}
                className="media-import-button"
                aria-label={ui('importMedia')}
                title={ui('importMedia')}
              >
                <span aria-hidden="true">{importing ? '…' : '+'}</span>
                <span>{ui('importShort')}</span>
              </button>
            </div>

            <div className="media-library">
              {session && missingCount > 0 && <button className="media-locate" type="button"
                disabled={checkingMedia || loading || importing || exporting} onClick={() => void checkMedia(true)}>
                {uiCount('locateOne', 'locateOther', missingCount)}
              </button>}
              <div className="media-library-toolbar">
                <span className="media-library-count">{visibleMedia.length} / {media.length}</span>
                <div className="media-view-toggle" role="group" aria-label={ui('libraryView')}>
                  <button
                    type="button"
                    className={mediaView === 'grid' ? 'media-view-active' : ''}
                    aria-pressed={mediaView === 'grid'}
                    onClick={() => setMediaView('grid')}
                    aria-label={ui('gridView')}
                    title={ui('gridView')}
                  >
                    ▦
                  </button>
                  <button
                    type="button"
                    className={mediaView === 'list' ? 'media-view-active' : ''}
                    aria-pressed={mediaView === 'list'}
                    onClick={() => setMediaView('list')}
                    aria-label={ui('listView')}
                    title={ui('listView')}
                  >
                    ☰
                  </button>
                </div>
                <span className="media-library-counts" title={ui('mediaCounts')}>
                  {[
                    mediaCounts.video && mediaCount('videoOne', 'videoOther', mediaCounts.video),
                    mediaCounts.audio && mediaCount('audioOne', 'audioOther', mediaCounts.audio),
                    mediaCounts.image && mediaCount('imageOne', 'imageOther', mediaCounts.image),
                  ].filter(Boolean).join(' · ')}
                </span>
              </div>

              <div className="media-library-filters">
                <label className="media-search">
                  <span aria-hidden="true">⌕</span>
                  <input
                    type="search"
                    value={mediaSearch}
                    onChange={(event) => setMediaSearch(event.currentTarget.value)}
                    placeholder={ui('searchMedia')}
                    aria-label={ui('searchMediaLabel')}
                  />
                </label>
                <div className="media-type-filters" role="group" aria-label={ui('filterMediaType')}>
                  {([
                    ['all', ui('all')], ['video', ui('videos')], ['audio', 'Audio'], ['image', ui('images')],
                  ] as const).map(([filter, label]) => (
                    <button
                      type="button"
                      key={filter}
                      aria-pressed={mediaTypeFilter === filter}
                      className={mediaTypeFilter === filter ? 'active' : ''}
                      onClick={() => setMediaTypeFilter(filter)}
                    >{label}</button>
                  ))}
                </div>
                <label className="media-usage-filter">
                  <span>Timeline</span>
                  <select value={mediaUsageFilter} onChange={(event) => setMediaUsageFilter(event.currentTarget.value as MediaLibraryUsageFilter)}>
                    <option value="all">{ui('all')}</option>
                    <option value="used">{ui('used')}</option>
                    <option value="unused">{ui('unused')}</option>
                  </select>
                </label>
                {mediaView === 'grid' && (
                  <label className="media-thumbnail-size" title={ui('thumbnailSize')}>
                    <span aria-hidden="true">▦</span>
                    <input
                      type="range"
                      min="70"
                      max="150"
                      step="10"
                      value={mediaThumbnailScale}
                      onChange={(event) => setMediaThumbnailScale(Number(event.currentTarget.value))}
                      aria-label={ui('thumbnailSize')}
                    />
                  </label>
                )}
              </div>
              <div className="media-library-organization">
                <button type="button" onClick={handleCreateMediaFolder} title={ui('createVirtualFolder')}>{ui('addFolder')}</button>
                <label title={ui('organizeSelection')}>
                  <span>{selectedLibraryMediaIds.size ? ui('selectedMediaTotal', { value: selectedLibraryMediaIds.size }) : ui('organize')}</span>
                  <select
                    value=""
                    disabled={!selectedLibraryMediaIds.size}
                    onChange={(event) => moveSelectedMediaToFolder(event.currentTarget.value === '__root__' ? '' : event.currentTarget.value)}
                    aria-label={ui('moveSelection')}
                  >
                    <option value="" disabled>{ui('moveTo')}</option>
                    <option value="__root__">{ui('projectMedia')}</option>
                    {mediaFolders.map((folder) => <option key={folder} value={folder}>{folder}</option>)}
                  </select>
                </label>
                {selectedLibraryMediaIds.size > 0 && <div className="media-selection-actions">
                  <button type="button" onClick={() => setSelectedLibraryMediaIds(new Set())}>{ui('clearSelection')}</button>
                  <button type="button" className="media-remove-selected" onClick={handleRemoveSelectedMedia} disabled={loading || importing}>
                    {ui('remove')}{' '}{selectedLibraryMediaIds.size}
                  </button>
                </div>}
              </div>

              {importProgress && <MediaImportProgress progress={importProgress} />}
              {(importError || importNotice) && (
                <div className={importError ? 'media-import-error' : 'media-import-notice'} role={importError ? 'alert' : 'status'}>
                  <button type="button" aria-label={ui('dismissNotice')} onClick={() => {
                    setImportError(null);
                    setImportNotice(null);
                  }}>×</button>
                  {importError ? <OperationErrorContent error={importError} fallback={ui('importFailed')} /> : importNotice}
                </div>
              )}

              {closeProtectionStatus !== 'ready' ? null : media.length === 0 ? (
                <div className="media-empty">
                  <span className="empty-icon">▧</span>
                  <h3>{ui('emptyMedia')}</h3>
                  <p>
                    {ui('importToStart')}
                  </p>

                  <button
                    type="button"
                    onClick={() => void handleImport()}
                    disabled={importing || loading}
                  >
                    {importing
                      ? ui('opening')
                      : ui('importMedia')}
                  </button>
                </div>
              ) : (
                <div
                  className={`media-list ${mediaView === 'grid' ? 'media-grid' : 'media-list-view'}`}
                  style={{ '--media-card-min-width': `${110 * mediaThumbnailScale / 100}px`, '--media-thumbnail-height': `${72 * mediaThumbnailScale / 100}px` } as CSSProperties}
                >
                  {visibleMedia.length === 0 ? <div className="media-filter-empty">{ui('noMediaMatches')}</div> : visibleMediaGroups.map((group) => (
                    <section className="media-folder-group" key={group.id || '__project_media__'}>
                      <button type="button" className="media-folder-heading" aria-expanded={!collapsedMediaFolders.includes(group.id)} onClick={() => toggleMediaFolder(group.id)}>
                        <span aria-hidden="true">{collapsedMediaFolders.includes(group.id) ? '▸' : '▾'}</span>
                        <span>{group.id ? group.name : ui('projectMedia')}</span>
                        <small>{group.items.length}</small>
                      </button>
                      {!collapsedMediaFolders.includes(group.id) && group.items.map((item) => (
                    <div
                      className={`media-item ${mediaView === 'grid' ? 'media-item-grid' : 'media-item-list'} ${item.missing ? 'media-item-missing' : ''} ${item.id === selectedMediaId || item.id === timelineSourceMediaId ? 'media-item-selected' : ''}`}
                      key={item.id}
                      data-media-id={item.id}
                      onPointerDown={(event) => beginMediaPointerDrag(event, item)}
                      onDragStart={(event) => event.preventDefault()}
                      onContextMenu={(event) => {
                        if (item.media_type !== 'video' || item.missing) return;
                        const trigger = event.currentTarget.querySelector<HTMLButtonElement>('.media-item-select');
                        if (!trigger) return;
                        event.preventDefault();
                        event.stopPropagation();
                        openMediaProxyContextMenu(item, event.clientX, event.clientY, trigger);
                      }}
                    >
                      <input
                        type="checkbox"
                        className="media-select-checkbox"
                        aria-label={ui('selectForBatch', { value: item.name })}
                        checked={selectedLibraryMediaIds.has(item.id)}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => event.stopPropagation()}
                        onChange={(event) => toggleLibraryMediaSelection(item.id, event.currentTarget.checked)}
                        title={ui('selectForOrganization')}
                      />
                      <button
                        type="button"
                        className={mediaView === 'grid' ? 'media-item-select media-card-select' : 'media-item-info media-item-select'}
                        aria-pressed={item.id === selectedMediaId}
                        onClick={() => { if (suppressMediaClickRef.current) return; setTimelineSourceMediaId(null); setPreviewModeSafely('media'); void handleSelectMedia(item); }}
                        onKeyDown={(event) => {
                          if ((event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))
                            || item.media_type !== 'video' || item.missing) return;
                          event.preventDefault();
                          const bounds = event.currentTarget.getBoundingClientRect();
                          openMediaProxyContextMenu(item, bounds.left, bounds.bottom + 4, event.currentTarget);
                        }}
                        title={item.media_type === 'video' ? ui('showInPreview') : ui('selectItem', { value: item.media_type === 'audio' ? ui('thisAudio') : ui('thisImage') })}
                      >
                        <MediaThumbnail key={`${session?.session_id}:${item.media_type}:${item.missing}:${item.path}`}
                          media={item} sessionId={session?.session_id} view={mediaView} />
                        <span className={mediaView === 'grid' ? 'media-item-info' : 'media-item-copy'}>
                          <span className="media-item-name">{item.name}</span>
                          <span className="media-item-details">
                            {item.media_type === 'video'
                              ? ui('video')
                              : item.media_type === 'audio'
                                ? 'Audio'
                                : 'Image'}
                            {' · '}
                            {mediaExtension(item.path)}
                            {item.media_type === 'audio' && ` · ${formatMediaDuration(ui, item.metadata?.duration_seconds)}`}
                            {item.missing ? ui('missingFileBadge') : ''}
                            {item.media_type === 'video' && !item.missing && proxyItems[item.id] && <span
                              className={`media-proxy-indicator media-proxy-${proxyItems[item.id]?.status}${proxyItems[item.id]?.enabled ? ' active' : ''}`}
                              role="status"
                              aria-label={proxyStatusLabel(ui, proxyItems[item.id]) ?? 'Proxy'}
                              title={proxyStatusLabel(ui, proxyItems[item.id]) ?? 'Proxy'}
                            ><i aria-hidden="true" /></span>}
                          </span>
                        </span>
                      </button>

                      <button
                        type="button"
                        className="media-item-remove"
                        disabled={loading || importing}
                        onClick={() => handleRemoveMedia(item.path)}
                        title={ui('removeFromMediaLibrary')}
                        aria-label={ui('removeNamedMedia', { name: item.name })}
                      >
                        ×
                      </button>
                    </div>
                      ))}
                    </section>
                  ))}
                </div>
              )}
            </div>
          </aside>

          <div
            className="editor-splitter editor-splitter-vertical"
            role="separator"
            aria-label={ui('resizeMediaLibrary')}
            aria-orientation="vertical"
            aria-valuemin={MIN_MEDIA_WIDTH}
            aria-valuemax={MAX_MEDIA_WIDTH}
            aria-valuenow={Math.round(mediaWidth)}
            tabIndex={0}
            onDoubleClick={() => rememberWidth(270)} onPointerDown={startVerticalResize}
            onPointerMove={moveVerticalResize}
            onPointerUp={stopVerticalResize}
            onPointerCancel={stopVerticalResize}
            onLostPointerCapture={() => {
              verticalDrag.current = null;
              setActiveSplitter(null);
            }}
            onKeyDown={handleVerticalKeyDown}
          >
            <span />
          </div>

          <section className={display.full ? 'editor-preview full-preview' : 'editor-preview'} ref={display.view}>
            <div className="panel-heading">
              <div className="preview-mode-switch" role="group" aria-label={ui('monitorMode')}>
                <button type="button" className={previewMode === 'montage' ? 'active' : ''} aria-pressed={previewMode === 'montage'} onClick={() => setPreviewModeSafely('montage')}>{ui('montage')}</button>
                <button type="button" className={previewMode === 'media' ? 'active' : ''} aria-pressed={previewMode === 'media'} onClick={() => setPreviewModeSafely('media')}>{ui('media')}</button>
                <button type="button" className={inspectorOpen ? 'clip-inspector-toggle active' : 'clip-inspector-toggle'}
                  disabled={!canInspect || display.full} aria-pressed={inspectorOpen && !display.full} title={inspectorHint}
                  onClick={toggleInspector}>{inspectorLabel}</button>
              </div>
              <span className="preview-resolution">{previewMode === 'media' ? previewHeaderInfo : project
                ? ui('projectFormatSummary', { ...previewAspectRatio, rate: preciseNumber(project.fps) })
                : ui('montage')}</span>
              <button type="button" className="monitor-full" aria-label={fullLabel} title={fullLabel + ' (' + keyOf('fullscreen') + ')'}
                aria-keyshortcuts={ariaShortcut('fullscreen')} aria-pressed={display.full} onClick={() => void display.toggleFull()}>
                <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                  <path d={display.full ? 'M7 2v5H2M13 2v5h5M2 13h5v5M18 13h-5v5' : 'M2 7V2h5M13 2h5v5M2 13v5h5M18 13v5h-5'} />
                </svg>
              </button>
            </div>

            <div className="monitor-layout">
            <div className="preview-screen" ref={previewScreenRef} onDoubleClick={e => {
              if ((display.full || !inspectorOpen) && !(e.target as Element).closest('button,input,select')) void display.toggleFull();
            }}>
              <div
                className={`preview-frame ${previewMode === 'montage' ? 'montage-preview-frame' : ''} ${previewMode === 'media' && previewNavigation.scale > 1 ? 'preview-frame-zoomed' : ''} ${previewMode === 'media' && previewPanning ? 'preview-frame-panning' : ''}`}
                ref={previewFrameRef}
                style={{
                  aspectRatio: `${previewAspectRatio.width} / ${previewAspectRatio.height}`,
                }}
              >
                {previewMode === 'montage' ? (
                  project && closeProtectionStatus === 'ready' ? <MontageMonitor
                    key={`${project.id}:${session?.session_id ?? ''}`}
                    transformPreview={transformPreview}
                    project={project}
                    sessionId={session?.session_id}
                    timeClock={montageMonitorClock}
                    playing={montagePlaying && !montageScrubbing}
                    seekRevision={montageSeekRevision}
                    volume={previewAudio.volume}
                    playbackRate={previewRate}
                    muted={previewAudio.muted}
                    onPlaybackReady={handleMontagePlaybackReady}
                    onCancelStart={() => { setMontagePlaying(false); setMontageGateReady(true); }}
                    onError={setMontageError}
                    proxySources={proxySources}
                    onProxyFailure={(id) => { switchProxy(id, false); setMontageError(ui('unreadableProxy')); }}
                  /> : null
                ) : previewUrl && (
                  <div
                    className="preview-media-content"
                    style={{
                      transform: `translate3d(${previewNavigation.offsetX}px, ${previewNavigation.offsetY}px, 0) scale(${previewNavigation.scale})`,
                    }}
                    onPointerDown={startPreviewPan}
                    onPointerMove={movePreviewPan}
                    onPointerUp={stopPreviewPan}
                    onPointerCancel={stopPreviewPan}
                    onLostPointerCapture={stopPreviewPan}
                  >
                    {selectedVideo && (
                      <video
                        ref={previewMediaRef as React.RefObject<HTMLVideoElement>}
                        src={previewUrl}
                        preload="metadata"
                        playsInline
                        aria-label={ui('previewOf', { value: selectedVideo.name })}
                        onLoadedMetadata={(event) => handlePreviewMetadata(event.currentTarget)}
                        onLoadedData={(event) => handlePreviewReady(event.currentTarget)}
                        onCanPlay={(event) => handlePreviewReady(event.currentTarget)}
                        onDurationChange={(event) => handlePreviewMetadata(event.currentTarget)}
                        onTimeUpdate={(event) => handlePreviewTime(event.currentTarget)}
                        onSeeking={(event) => handlePreviewTime(event.currentTarget)}
                        onSeeked={(event) => handlePreviewTime(event.currentTarget)}
                        onPlay={(event) => {
                          if (isCurrentPreview(event.currentTarget)) setPreviewPlaying(true);
                        }}
                        onPause={(event) => {
                          if (isCurrentPreview(event.currentTarget)) setPreviewPlaying(false);
                        }}
                        onError={(event) => handlePreviewError(event.currentTarget)}
                      />
                    )}
                    {selectedAudio && (
                      <div className="preview-audio-card">
                        <div className="preview-audio-art" aria-hidden="true">♫</div>
                        <div className="preview-audio-information">
                          <span className="preview-audio-eyebrow">{ui('audioPreview')}</span>
                          <strong title={selectedAudio.name}>{selectedAudio.name}</strong>
                          <span>{selectedAudioDetails || mediaExtension(selectedAudio.path)}</span>
                          <span>{formatMediaDuration(ui, previewDuration ?? selectedAudio.metadata?.duration_seconds)}</span>
                        </div>
                        <audio
                          ref={previewMediaRef as React.RefObject<HTMLAudioElement>}
                          src={previewUrl}
                          preload="metadata"
                          aria-label={ui('audioPlayerFor', { value: selectedAudio.name })}
                          onLoadedMetadata={(event) => handlePreviewMetadata(event.currentTarget)}
                          onLoadedData={(event) => handlePreviewReady(event.currentTarget)}
                          onCanPlay={(event) => handlePreviewReady(event.currentTarget)}
                          onDurationChange={(event) => handlePreviewMetadata(event.currentTarget)}
                          onTimeUpdate={(event) => handlePreviewTime(event.currentTarget)}
                          onSeeking={(event) => handlePreviewTime(event.currentTarget)}
                          onSeeked={(event) => handlePreviewTime(event.currentTarget)}
                          onPlay={(event) => {
                            if (isCurrentPreview(event.currentTarget)) setPreviewPlaying(true);
                          }}
                          onPause={(event) => {
                            if (isCurrentPreview(event.currentTarget)) setPreviewPlaying(false);
                          }}
                          onError={(event) => handlePreviewError(event.currentTarget)}
                        />
                      </div>
                    )}
                    {selectedImage && (
                      <img
                        src={previewUrl}
                        alt={selectedImage.name}
                        onLoad={(event) => {
                          const image = event.currentTarget;
                          if (image.currentSrc !== previewUrl) return;
                          setVideoResolution(image.naturalWidth > 0 && image.naturalHeight > 0
                            ? `${image.naturalWidth} × ${image.naturalHeight}`
                            : null);
                          setPreviewLoading(false);
                        }}
                        onError={(event) => {
                          if (event.currentTarget.currentSrc !== previewUrl) return;
                          setPreviewLoading(false);
                          setPreviewError(ui('imageUnreadable'));
                        }}
                      />
                    )}
                  </div>
                )}
                {previewMode === 'media' && (!previewUrl || previewLoading || previewError) && (
                  <div
                    className="preview-empty-state"
                    role={previewError ? 'alert' : 'status'}
                    aria-live="polite"
                  >
                    <span className="preview-play">
                      {previewError ? '!' : previewLoading ? '…' : '▶'}
                    </span>
                    <p>
                      {previewError
                        ? ui('previewUnavailable')
                        : previewLoading
                          ? ui('loadingPreview', { media: selectedAudio ? ui('ofAudio') : selectedImage ? ui('ofImage') : ui('ofVideo') })
                          : selectedMedia
                            ? ui('preparePreview', { value: selectedAudio ? ui('ofAudio') : selectedImage ? ui('ofImage') : ui('ofVideo') })
                            : ui('noMediaSelected')}
                    </p>
                    <span>
                      {previewError ? presentOperationError(previewError, ui('openPreviewFailed'), locale).summary : (previewLoading
                          ? selectedMedia?.name ?? ui('openingMedia')
                          : selectedMedia
                            ? ui('mediaOpeningInPreview')
                            : ui('chooseMediaToPreview'))}
                    </span>
                  </div>
                )}
                {previewMode === 'montage' && montageError && <div className="montage-monitor-warning" role="status"><OperationErrorContent error={montageError} fallback={ui('playbackFailed')} /></div>}
              </div>
              {previewMode === 'media' && previewIsReady && !selectedAudio && (
                <div className="preview-navigation-toolbar" aria-label={ui('previewNavigation')}>
                  <button
                    type="button"
                    disabled={previewNavigation.scale === MIN_PREVIEW_ZOOM}
                    onClick={() => setPreviewNavigation(fitPreviewNavigation())}
                    title={ui('fitImageToPreview')}
                    aria-label={ui('fitImage')}
                  >
                    {ui('fit')}
                  </button>
                  <button type="button" disabled={previewNavigation.scale <= MIN_PREVIEW_ZOOM}
                    title={ui('zoomOut')} aria-label={ui('zoomOut')} onClick={() => zoomPreviewFromCenter(1 / 1.25)}>−</button>
                  <span aria-live="polite">{percent(previewNavigation.scale)}</span>
                  <button type="button" disabled={previewNavigation.scale >= MAX_PREVIEW_ZOOM}
                    title={ui('zoomIn')} aria-label={ui('zoomIn')} onClick={() => zoomPreviewFromCenter(1.25)}>+</button>
                </div>
              )}
            </div>

            {!display.full && inspectorPanel}
            </div>
            <div className="preview-controls">
              <span className="preview-time" aria-label={ui('currentTime')}>
                {formatPreviewTime(transportTime)}
              </span>
              <button
                type="button"
                onClick={() => stepTransportFrame(-1)}
                disabled={!transportPlayable || transportFrameDuration === null}
                title={transportFrameDuration === null ? ui('frameRateUnavailable') : ui('previousFrameHint', { key: keyOf('previous-frame') })}
                aria-label={ui('previousFrame')}
                aria-keyshortcuts={ariaShortcut('previous-frame')}
              >
                |◀
              </button>
              <button
                type="button"
                onClick={() => navigateTransportCut(-1)}
                disabled={!transportPlayable}
                title={previewMode === 'montage' ? ui('previousCutHint', { key: keyOf('previous-cut') }) : ui('backFiveSecondsHint', { key: keyOf('seek-backward-5') })}
                aria-label={previewMode === 'montage' ? ui('previousCut') : ui('backFiveSeconds')}
                aria-keyshortcuts={previewMode === 'montage' ? ariaShortcut('previous-cut') : ariaShortcut('seek-backward-5')}
              >
                {previewMode === 'montage' ? '⏮' : `−${seconds(5)}`}
              </button>
              <button
                type="button"
                onClick={toggleTransportPlayback}
                disabled={!transportPlayable}
                title={transportPlaying ? ui('pauseHint', { key: keyOf('toggle-playback') }) : ui('playHint', { key: keyOf('toggle-playback') })}
                aria-label={transportPlaying ? ui('pause') : ui('play')}
                aria-keyshortcuts={ariaShortcut('toggle-playback')}
              >
                {transportPlaying ? 'Ⅱ' : '▶'}
              </button>
              <button
                type="button"
                onClick={() => navigateTransportCut(1)}
                disabled={!transportPlayable}
                title={previewMode === 'montage' ? ui('nextCutHint', { key: keyOf('next-cut') }) : ui('forwardFiveSecondsHint', { key: keyOf('seek-forward-5') })}
                aria-label={previewMode === 'montage' ? ui('nextCut') : ui('forwardFiveSeconds')}
                aria-keyshortcuts={previewMode === 'montage' ? ariaShortcut('next-cut') : ariaShortcut('seek-forward-5')}
              >
                {previewMode === 'montage' ? '⏭' : `+${seconds(5)}`}
              </button>
              <button
                type="button"
                onClick={() => stepTransportFrame(1)}
                disabled={!transportPlayable || transportFrameDuration === null}
                title={transportFrameDuration === null ? ui('frameRateUnavailable') : ui('nextFrameHint', { key: keyOf('next-frame') })}
                aria-label={ui('nextFrame')}
                aria-keyshortcuts={ariaShortcut('next-frame')}
              >
                ▶|
              </button>
              <input
                className="preview-seek"
                type="range"
                min={0}
                max={transportDuration ?? 0}
                step="any"
                value={transportDuration ? Math.min(transportTime, transportDuration) : 0}
                disabled={!transportPlayable || transportDuration === null || transportDuration <= 0 || (previewMode === 'media' && (previewLoading || Boolean(previewError)))}
                aria-label={previewMode === 'montage' ? ui('montagePlaybackPosition') : selectedMedia ? ui('mediaPlaybackPosition', { value: selectedMedia.name }) : ui('playbackPosition')}
                onPointerDown={() => { if (previewMode === 'montage') handleTimelineScrubbingChange(true); }}
                onPointerUp={() => handleTimelineScrubbingChange(false)}
                onPointerCancel={() => handleTimelineScrubbingChange(false)}
                onChange={(event) => {
                  const time = event.currentTarget.valueAsNumber;
                  if (Number.isFinite(time)) seekTransportTo(time);
                }}
              />
              <span className="preview-time" aria-label={ui('totalDuration')}>
                {formatPreviewTime(transportDuration)}
              </span>
              <select className="preview-playback-rate" aria-label={ui('previewSpeed')} title={ui('previewSpeed')} value={previewRate}
                onChange={(event) => changePreviewRate(Number(event.target.value))}>
                {PREVIEW_PLAYBACK_RATES.map((rate) => <option key={rate} value={rate}>{preciseNumber(rate)}×</option>)}
              </select>
              <div className="preview-volume-control" aria-label={ui('monitorVolume')}>
                <button
                  type="button"
                  className="preview-volume-toggle"
                  onClick={() => setPreviewAudio((current) => togglePreviewMute(current))}
                  disabled={!transportPlayable}
                  aria-label={previewAudio.muted || previewAudio.volume === 0
                    ? ui('unmute')
                    : ui('mute')}
                  aria-pressed={previewAudio.muted || previewAudio.volume === 0}
                  title={previewAudio.muted || previewAudio.volume === 0
                    ? ui('unmute')
                    : ui('mute')}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M3 9v6h4l5 4V5L7 9H3z" />
                    {previewAudio.muted || previewAudio.volume === 0 ? (
                      <path d="m16 9 5 6m0-6-5 6" />
                    ) : previewAudio.volume < 0.5 ? (
                      <path d="M16 9a5 5 0 0 1 0 6" />
                    ) : (
                      <>
                        <path d="M16 9a5 5 0 0 1 0 6" />
                        <path d="M19 6a9 9 0 0 1 0 12" />
                      </>
                    )}
                  </svg>
                </button>
                <input
                  className="preview-volume-slider"
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={Math.round(previewAudio.volume * 100)}
                  disabled={!transportPlayable}
                  aria-label={ui('monitorVolumeLevel')}
                  aria-valuetext={previewAudio.muted ? ui('mutedVolume', { level: percent(previewAudio.volume) }) : percent(previewAudio.volume)}
                  onChange={(event) => {
                    const volume = event.currentTarget.valueAsNumber / 100;
                    setPreviewAudio((current) => setPreviewVolume(current, volume));
                  }}
                />
                <output className="preview-volume-level">
                  {percent(previewAudio.volume)}
                </output>
              </div>
            </div>
          </section>
        </div>

        <div
          className="editor-splitter editor-splitter-horizontal"
          role="separator"
          aria-label={ui('resizeTimeline')}
          aria-orientation="horizontal"
          aria-valuemin={MIN_WORKSPACE_TIMELINE_HEIGHT}
          aria-valuemax={timelineMaxHeight}
          aria-valuenow={Math.round(timelineHeight)}
          tabIndex={0}
          onDoubleClick={() => rememberHeight(clampWorkspaceTimelineHeight(245, getMaximumTimelineHeight()))} onPointerDown={startHorizontalResize}
          onPointerMove={moveHorizontalResize}
          onPointerUp={stopHorizontalResize}
          onPointerCancel={stopHorizontalResize}
          onLostPointerCapture={() => {
            const pendingHeight = pendingTimelineHeightRef.current;
            horizontalDrag.current = null;
            pendingTimelineHeightRef.current = null;
            if (pendingHeight !== null) {
              const maxHeight = getMaximumTimelineHeight();
              setTimelineMaxHeight((current) => current === maxHeight ? current : maxHeight);
              const boundedHeight = clamp(pendingHeight, MIN_WORKSPACE_TIMELINE_HEIGHT, maxHeight);
              rememberHeight(boundedHeight);
            }
            setActiveSplitter(null);
          }}
          onKeyDown={handleHorizontalKeyDown}
        >
          <span />
        </div>

        <section
          className="editor-timeline"
          ref={timelineSectionRef}
          style={{ height: `${timelineHeight}px` }}
        >
          {project && session && closeProtectionStatus === 'ready' && <ProjectTimeline
            key={session.session_id}
            project={project}
            sessionId={session.session_id}
            controlsRef={projectTimelineRef}
            onProjectChanged={onProjectChanged}
            onSelectMedia={selectTimelineMedia}
            onSelectClip={selectTimelineClip}
            canEdit={canEditTimeline}
            disabled={!timelineCanEdit}
            shortcutsEnabled={analysisMode === null && !display.full && !relink && !toolsOpen && !showExportDialog && !showAbout && !showApplicationSettings && !showCloseConfirmation}
            onAddTrack={addTimelineTrack}
            workspaceMode={timelineLayoutMode}
            onWorkspaceModeChange={changeTimelineMode}
            onPlayheadChange={changeTimelinePlayhead}
            onScrubbingChange={changeTimelineScrubbing}
            transportPlaying={transportPlaying}
          />}
        </section>
      </div>

      {montageAgentVisible && <div className="amv-agent-dock" ref={setMontageAgentHost}>
        {!AnalysisWorkspace && <p role="status">{ui('opening')}</p>}
      </div>}
      </div>
      {analysisMode === 'shots' && <div className="derush-editor-host" ref={onDerushHost} />}
      {analysisMode === 'automatic' && !AnalysisWorkspace && <div className="analysis-workspace" role="status"
        style={{ alignItems: 'center', justifyContent: 'center', gap: 12 }}>
        <span>{ui('studioWorkspace')} — {ui('opening')}</span>
        <progress aria-label={ui('studioWorkspace')} />
      </div>}
      {workspaceSession && project && AnalysisWorkspace && <AnalysisWorkspace key={workspaceSession.session_id}
        studioPathsRef={studioPathsRef}
        studioSelectionRef={studioSelectionRef}
        mode={analysisMode === 'shots' ? null : analysisMode} sessionId={workspaceSession.session_id} projectPath={session?.path} media={media} fps={project.fps}
        mediaDependencies={mediaDependencies}
        direction={project.studio_direction} onDirection={(direction) => {
          const current = analysisContext.current;
          if (current.project && current.session?.session_id === workspaceSession.session_id) {
            if (activeMediaOperation.current === 'save') directionDuringSave.current = { value: direction };
            onProjectChanged({ ...current.project, studio_direction: direction });
          }
        }}
        onSave={handleSave}
        onNavigate={navigateEditorWorkspace} onApply={applyAutomaticMontage}
        project={project} agentOpen={agentOpen} montageAgentHost={montageAgentHost} agentSelectedClip={agentSelectedClip} onAgentOpen={setAgentOpen}
        onAgentLocate={(clip, time) => {
          if (analysisMode) navigateEditorWorkspace(null);
          setPreviewModeSafely('montage');
          const reveal = () => {
            if (analysisContext.current.project !== project) return;
            projectTimelineRef.current?.revealClip(clip, time, !!analysisMode);
            seekMontageTo(time);
          };
          if (analysisMode) requestAnimationFrame(reveal);
          else reveal();
        }}
        onAgentTimeline={(base, next) => {
          const current = analysisContext.current;
          const timeline = projectTimelineRef.current;
          if (!timeline || !current.project || current.session?.session_id !== workspaceSession.session_id) return false;
          return publishMontageAgentEdit(base, next, current.project, timeline.commitExternalChange);
        }}
        onOpenEngineSettings={setShowApplicationSettings} settingsOpen={Boolean(showApplicationSettings)} />}
      </div>
      {showExportDialog && <div className="editor-modal-backdrop" onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeExportDialog();
      }}>
        <section
          className="editor-export-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="editor-export-title"
        >
          <header className="editor-dialog-heading">
            <h2 id="editor-export-title">{exportText('title')}</h2>
            <button type="button" onClick={closeExportDialog} disabled={exporting || choosingExportPath} aria-label={exportText('close')} title={exportText('close')} autoFocus>×</button>
          </header>
          <div className="export-output-switch" role="group" aria-label={exportText('exportType')}>
            <button type="button" aria-pressed={!editable} disabled={exporting || choosingExportPath}
              onClick={() => { if (editable) changeExportFormat('mp4'); }}>{exportText('render')}</button>
            <button type="button" aria-pressed={editable} disabled={exporting || choosingExportPath}
              onClick={() => { if (!editable) changeExportFormat('xml'); }}>{exportText('editable')}</button>
          </div>
          <div className="editor-export-content" key={outputFormat}>
            {analysisMode === 'automatic' && <p className="editor-export-studio">{exportText('studioTimeline')}</p>}
            {editable ? <>
              <div className="editor-export-settings">
                <div><span>{exportText('durationLabel')}</span><strong>{exportDuration(montageDuration)}</strong></div>
                <div><span>{exportText('tracksLabel')}</span><strong>{project?.timeline.tracks.length ?? 0}</strong></div>
                <div><span>{exportText('clipsLabel')}</span><strong>{project?.timeline.tracks.reduce((n, track) => n + track.clips.length, 0) ?? 0}</strong></div>
                <div><span>{exportText('marksLabel')}</span><strong>{project?.timeline.markers?.length ?? 0}</strong></div>
              </div>
              <div className="editor-export-video-settings">
                <label className="editor-export-label">{exportText('exchangeFormat')}
                  <select id="exchange-format" value={outputFormat} disabled={exporting || choosingExportPath}
                    onChange={event => changeExportFormat(event.target.value as EditableTimelineFormat)}>
                    <option value="xml">{exportText('xmlFormat')}</option>
                    <option value="otio">{exportText('otioFormat')}</option>
                  </select>
                </label>
              </div>
              <p className="editor-export-note">{exportText('exchangeHint')}</p>
              <p className="editor-export-studio">{exportText(outputFormat === 'xml' ? 'xmlHint' : 'otioHint')}</p>
              <p className="editor-export-note">{exportText('exchangeCaveat')}</p>
            </> : <>
              <div className="editor-export-settings">
                <div><span>{exportText('timelineDuration')}</span><strong>{exportDuration(exportReview?.duration ?? montageDuration)}</strong></div>
                <div><span>{exportText('resolution')}</span><strong>{exportDimensionsValid ? exportText('dimensions', exportDimensions) : '—'}</strong></div>
                <div><span>{exportText('frameRate')}</span><strong>{selectedCadence ? exportText('fps', { rate: exportLanguage.preciseNumber(selectedCadence) }) : '—'}</strong></div>
                <div><span>{exportText('format')}</span><strong>{exportAudioEnabled ? 'MP4 · H.264 + AAC' : 'MP4 · H.264'}</strong></div>
              </div>
              {exportReview && (exportReview.noPicture || firstBlackFrame) && (
                <div className="editor-export-review" data-trimmed={exportReview.stopAtLastPicture && !exportReview.firstGap}>
                  {exportReview.noPicture && <span>{exportText('noPicture')}</span>}
                  {exportReview.firstGap && <span>{exportLanguage.count('gap', 'gaps', exportReview.gaps, {
                    start: exportDuration(exportReview.firstGap.time), end: exportDuration(exportReview.firstGap.end),
                  })}</span>}
                  {exportReview.tail && <>
                    <span>{exportText(exportReview.stopAtLastPicture ? 'trimmedEnd' : 'blackEnd', {
                      time: exportDuration(exportReview.tail.time),
                    })}</span>
                    <label>
                      <input type="checkbox" checked={exportReview.stopAtLastPicture} disabled={exporting || choosingExportPath}
                        onChange={(event) => setStopAtLastPicture(event.target.checked)} />
                      {exportText('trimEnd')}
                    </label>
                  </>}
                  {firstBlackFrame && <button type="button" className="editor-export-locate"
                    disabled={exporting || choosingExportPath} onClick={() => showExportPosition(firstBlackFrame)}>
                    {exportText('showInTimeline')}
                  </button>}
                </div>
              )}
              <div className="editor-export-video-settings">
                <label className="editor-export-label">{exportText('outputResolution')}
                  <select id="export-resolution" value={exportResolution} disabled={exporting} onChange={(event) => setExportResolution(event.target.value)}>
                    <option value="project">{exportText('useProjectResolution')}</option>
                    {['480p', '720p', '1080p', '1440p', '2160p', '4320p'].map((value) => <option key={value} value={value}>{value === '2160p' ? '2160p (4K)' : value === '4320p' ? '4320p (8K)' : value}</option>)}
                    <option value="custom">{exportText('customResolution')}</option>
                  </select>
                </label>
                <label className="editor-export-label">{exportText('outputFrameRate')}
                  <select value={exportCadence} disabled={exporting} onChange={(event) => setExportCadence(event.target.value)}>
                    <option value="">{exportText('useProjectFrameRate')}</option>
                    {EXPORT_CADENCES.map(([value, rate]) => <option key={value} value={value}>{exportText('fps', { rate: exportLanguage.preciseNumber(rate) })}</option>)}
                  </select>
                </label>
              </div>
              {exportResolution === 'custom' && <div className="editor-export-video-settings">
                <label className="editor-export-label">{exportText('width')}
                  <input type="number" min="2" max="8192" step="2" value={exportWidth} disabled={exporting} onChange={(event) => setExportWidth(event.target.value)} />
                </label>
                <label className="editor-export-label">{exportText('height')}
                  <input type="number" min="2" max="8192" step="2" value={exportHeight} disabled={exporting} onChange={(event) => setExportHeight(event.target.value)} />
                </label>
              </div>}
              {!exportDimensionsValid && <p className="editor-export-error" role="alert">{exportText('invalidDimensions')}</p>}
              <div className="editor-export-video-settings">
                <label className="editor-export-label">{exportText('quality')}
                  <select id="export-quality" value={fixedQuality ? 'bitrate' : effectiveQuality} disabled={exporting || fixedQuality} onChange={(event) => setExportQuality(event.target.value as ExportVideoQuality)}>
                    {fixedQuality && <option value="bitrate">{exportText('bitrateQuality')}</option>}
                    {(['low', 'standard', 'high', 'maximum'] as const).map((quality) => <option key={quality} value={quality} disabled={amfLimit && quality === 'maximum'}>{exportText(quality)}</option>)}
                  </select>
                </label>
                <label className="editor-export-label">{exportText('audio')}
                  <select value={exportAudioEnabled ? 'aac' : 'none'} disabled={exporting} onChange={(event) => setExportAudioEnabled(event.target.value === 'aac')}>
                    <option value="aac">AAC</option>
                    <option value="none">{exportText('noAudio')}</option>
                  </select>
                </label>
              </div>
              {(fixedQuality || amfLimit) && <p className="editor-export-note">{exportText(fixedQuality ? 'vaapiQuality' : 'amfQuality')}</p>}
              {!fixedQuality && effectiveQuality === 'maximum' && <p className="editor-export-note">{exportText('maximumNote')}</p>}
              <button type="button" className="export-advanced-toggle" aria-expanded={advancedExport}
                aria-controls="export-advanced" onClick={() => setAdvancedExport(open => !open)}>
                <span>{exportText('advanced')}</span>
                <span>{exportText(advancedChanged ? 'advancedChanged' : 'advancedHint')}</span>
              </button>
              {!advancedExport && !exportBitrateValid && <p className="editor-export-error" role="alert">{exportText('invalidBitrate')}</p>}
              <div id="export-advanced" hidden={!advancedExport}>
                <div className="editor-export-video-settings">
                  <label className="editor-export-label">{exportText('videoBitrate')}
                    <select value={exportBitrateMode} disabled={exporting} onChange={(event) => setExportBitrateMode(event.target.value)}>
                      <option value="auto">{exportText('automatic')}</option>
                      <option value="custom">{exportText('customBitrate')}</option>
                    </select>
                  </label>
                  {exportBitrateMode === 'custom' && <label className="editor-export-label">{exportText('videoBitrateTarget')}
                    <input type="number" min="0.1" max="300" step="any" value={exportBitrate} disabled={exporting} aria-invalid={!exportBitrateValid} onChange={(event) => setExportBitrate(event.target.value)} />
                  </label>}
                </div>
                {!exportBitrateValid && <p className="editor-export-error" role="alert">{exportText('invalidBitrate')}</p>}
                {exportAudioEnabled && <div className="editor-export-video-settings">
                  <label className="editor-export-label">{exportText('aacBitrate')}
                    <select value={exportAudioBitrate} disabled={exporting} onChange={(event) => setExportAudioBitrate(Number(event.target.value))}>
                      {[96, 128, 160, 192, 256, 320].map((value) => <option key={value} value={value}>{exportText('kilobits', { rate: value })}</option>)}
                    </select>
                  </label>
                  <label className="editor-export-label">{exportText('sampleRate')}
                    <select value={exportAudioRate} disabled={exporting} onChange={(event) => setExportAudioRate(Number(event.target.value))}>
                      {[44100, 48000].map((value) => <option key={value} value={value}>{exportText('kilohertz', { rate: value / 1000 })}</option>)}
                    </select>
                  </label>
                </div>}
                <div className="editor-export-encoder-row">
                  <label className="editor-export-label" htmlFor="editor-export-encoder">{exportText('encoder')}</label>
                  <select id="editor-export-encoder" value={exportEncoder} disabled={exporting} onChange={(event) => setExportEncoder(event.target.value as H264EncoderChoice)}>
                    <option value="auto">{exportText('autoEncoder')}</option>
                    <option value="libx264">CPU · libx264</option>
                    {(['nvenc', 'amf', 'qsv', 'vaapi'] as const).map((encoder) => {
                      const detected = availableExportEncoders.find((item) => item.encoder === `h264_${encoder}`);
                      const name = { nvenc: 'NVIDIA NVENC', amf: 'AMD AMF', qsv: 'Intel QSV', vaapi: 'VAAPI' }[encoder];
                      return <option key={encoder} value={encoder} disabled={!detected || encoderDetectionLoading}>
                        {detected?.device ? `${name} · ${detected.device}` : detected ? name : exportText('unavailable', { name })}
                      </option>;
                    })}
                  </select>
                  <button type="button" onClick={() => void refreshExportEncoders(true)} disabled={encoderDetectionLoading || exporting} title={exportText('runEncoderProbe')}>{exportText(encoderDetectionLoading ? 'encoderProbe' : 'refresh')}</button>
                </div>
                {encoderDetectionError && <details className="editor-export-diagnostics">
                  <summary>{exportText('probeFailed')}</summary><pre>{encoderDetectionError}</pre>
                </details>}
                {advancedChanged && <button className="export-advanced-reset" type="button"
                  disabled={exporting || choosingExportPath} onClick={resetAdvanced}>{exportText('defaults')}</button>}
              </div>
            </>}
            <div className="editor-export-feedback" ref={exportFeedback}>
              {exporting && <ExportProgressStatus locale={locale} phase={exportPhase} progress={exportProgress} timing={exportTimes.current} />}
              {exportPhase === 'cancelled' && <p className="editor-export-note" role="status">{exportText('cancelled')}</p>}
              {exportErrorPresentation && <>
                <p className="editor-export-error" role="alert">{exportErrorPresentation.summary}</p>
                {exportErrorPresentation.details && <details className="editor-export-diagnostics">
                  <summary>{exportText('details')}</summary>
                  <pre>{exportErrorPresentation.details}</pre>
                  <button type="button" onClick={() => void copyExportDiagnostics()}>{exportText('copyDetails')}</button>
                  {exportDiagnosticsNotice && <span role="status">{exportDiagnosticsNotice}</span>}
                </details>}
              </>}
              {exchangeResult && <div className="editor-export-success" role="status">
                <strong>{exportText('exchangeDone')}</strong>
                <span>{exportText('exchangeSummary', { clips: exchangeResult.clips, sources: exchangeResult.sources })}</span>
                <span className="editor-export-result-path" title={readablePath(exchangeResult.outputPath)}>{readablePath(exchangeResult.outputPath)}</span>
              </div>}
              {exportResult && <div className="editor-export-success" role="status">
                <strong>{exportText('success')}</strong>
                <span>{exportText('dimensions', { width: exportResult.width, height: exportResult.height })} · {exportText('fps', {
                  rate: exportLanguage.preciseNumber(exportResult.fpsNumerator / exportResult.fpsDenominator),
                })} · {exportDuration(exportResult.durationSeconds)}</span>
                <span>{exportText('encoderUsed', { encoder: exportResult.encoderUsed })}</span>
                {exportResult.fallbackReason && <details className="editor-export-diagnostics">
                  <summary>{exportText('cpuFallback')}</summary><pre>{exportResult.fallbackReason}</pre>
                </details>}
                <span className="editor-export-result-path" title={readablePath(exportResult.outputPath)}>{readablePath(exportResult.outputPath)}</span>
              </div>}
            </div>
          </div>
          <footer className="editor-export-actions">
            {exportBlocked ? <p className="editor-export-error" role="alert">{exportBlocked}
              {session && missingInput && <>
                <button type="button" className="editor-export-locate" disabled={exporting || choosingExportPath}
                  onClick={() => showExportPosition(missingInput)}>{exportText('showMissingClip')}</button>
                <button type="button" className="editor-export-locate" disabled={exporting || choosingExportPath || checkingMedia}
                  onClick={locateExportMedia}>{ui('relinkTitle')}</button>
              </>}
            </p>
              : <div className="editor-export-destination">
                <span className="editor-export-label" id="editor-export-destination-label">{exportText('outputPath')}</span>
                {exportPath ? <div className="editor-export-path-row">
                  <input id="editor-export-path" readOnly aria-labelledby="editor-export-destination-label"
                    value={readablePath(exportPath)} title={readablePath(exportPath)} ref={exportPathInput} />
                  {!needsExportPath && <button type="button" onClick={() => void chooseExportPath()} disabled={choosingExportPath || exporting}>{exportText('browse')}</button>}
                </div> : <p className="editor-export-note">{exportText('noPath')}</p>}
              </div>}
            {exporting
              ? <button type="button" onClick={() => void requestCancelExport()} disabled={exportPhase === 'cancelling' || exportPhase === 'finalizing'}>{exportText('cancel')}</button>
              : <button type="button" onClick={closeExportDialog} disabled={choosingExportPath}>{exportText('close')}</button>}
            <button key={needsExportPath ? 'choose' : 'render'} type="button" className="primary" onClick={() => void startExport()}
              disabled={!project || Boolean(exportBlocked) || exportInvalid || exporting || choosingExportPath}>
              {exporting || choosingExportPath ? exportText(exporting ? 'exporting' : 'choosingFile')
                : editable ? needsExportPath ? exportText('exchangeChoose', { format: outputFormat.toUpperCase() }) : exportText('exchangeStart')
                : exportText(needsExportPath ? 'chooseFile' : 'start')}
            </button>
          </footer>
        </section>
      </div>}

      {relink && RelinkDialog && relink.sessionId === session?.session_id && <RelinkDialog
        studioPathsRef={studioPathsRef}
        project={relink.project} sessionId={relink.sessionId} projectPath={session.path} extensions={[...SUPPORTED_MEDIA_EXTENSIONS]}
        onClose={() => setRelink(undefined)}
        onApply={next => {
          if (analysisContext.current.project !== relink.project || activeMediaOperation.current || getAnalysisTask()
              || !projectTimelineRef.current?.commitExternalChange(next)) return false;
          setRelink(undefined);
          publishAnalysisNotice({ state: 'completed', message: ui('relinkDone') }, 5500);
          return true;
        }}
      />}
      {showKeyboardShortcuts && <ShortcutEditor close={() => setShowKeyboardShortcuts(false)} />}
      {paletteOpen && <CommandPalette items={paletteItems} close={() => setPaletteOpen(false)} />}
      {activityOpen && <ActivityCenter close={() => setActivityOpen(false)} settings={() => setShowApplicationSettings(true)} />}

      {showAbout && <div className="editor-modal-backdrop" onMouseDown={(event) => {
        if (event.target === event.currentTarget) setShowAbout(false);
      }}>
        <section className="editor-about-dialog" role="dialog" aria-modal="true" aria-labelledby="editor-about-title">
          <button type="button" className="editor-about-close" onClick={() => setShowAbout(false)} aria-label={ui('close')}>×</button>
          <img className="editor-about-logo" src={amvFullLogo} alt="" />
          <h2 id="editor-about-title">{ui('about')}</h2>
          <p>{ui('aboutDescription')}</p>
          <small>MADE BY YUMERUW</small>
        </section>
      </div>}

      {showSettings && <ProjectCreation name={name} busy={loading || importing} error={showCloseConfirmation ? null : error}
        onName={setName} onSubmit={handleCreate} onClose={() => setShowSettings(false)} />}

      {showCloseConfirmation && (
        <ProjectDialog alert titleId="close-project-title" busy={loading || importing} onClose={keepEditing}>
          <section className="project-close-confirmation">
            <h2 id="close-project-title">{ui('unsavedChanges')}</h2>
            <p>
              {pendingNavigationRef.current === 'exit'
                ? ui('confirmSaveBeforeExit')
                : pendingNavigationRef.current === 'open'
                  ? ui('confirmSaveBeforeOpen')
                  : pendingNavigationRef.current === 'new'
                    ? ui('confirmSaveBeforeCreate')
                    : session
                      ? ui('confirmSaveBeforeClose')
                      : ui('confirmSaveFreeSession')}
            </p>
            {error && <div className="error" role="alert"><OperationErrorContent error={error} fallback={ui('unexpectedError')} /></div>}
            <div className="setup-actions">
              <button
                type="button"
                onClick={keepEditing}
                disabled={loading || importing}
              >
                {pendingNavigationRef.current === 'exit' ? ui('keepEditing') : ui('cancel')}
              </button>
              <button type="button" onClick={handleDiscardAndClose} disabled={loading || importing}>
                {pendingNavigationRef.current === 'exit'
                  ? ui('quitWithoutSaving')
                  : pendingNavigationRef.current === 'open'
                    ? ui('continueWithoutSaving')
                    : pendingNavigationRef.current === 'new'
                      ? ui('createWithoutSaving')
                      : ui('homeWithoutSaving')}
              </button>
              <button type="button" onClick={() => void handleSaveAndClose()} disabled={loading || importing}>
                {loading
                  ? ui('saving')
                  : !session
                    ? pendingNavigationRef.current === 'exit'
                      ? ui('saveAsNewProject')
                      : ui('saveAsProject')
                    : pendingNavigationRef.current === 'exit'
                      ? ui('saveAndQuit')
                      : pendingNavigationRef.current === 'open'
                        ? ui('saveAndOpen')
                        : pendingNavigationRef.current === 'new'
                          ? ui('saveAndCreate')
                        : ui('saveAndGoHome')}
              </button>
            </div>
          </section>
        </ProjectDialog>
      )}
      </main>
      {projectContextMenu && session && createPortal(
        <div
          ref={projectContextMenuRef}
          className="editor-project-context-menu"
          role="menu"
          aria-label={ui('projectOptions')}
          style={{ left: projectContextMenu.left, top: projectContextMenu.top }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="editor-project-context-path" role="none" title={readablePath(session.path)}>
            <span>{ui('projectPath')}</span>
            <strong>{readablePath(session.path)}</strong>
          </div>
          <div className="editor-project-context-separator" role="separator" />
          <button type="button" role="menuitem" disabled={loading || importing} onClick={() => {
            setProjectContextMenu(null);
            void handleOpenProjectFolder();
          }}>{ui('openProjectFolder')}</button>
          <button type="button" role="menuitem" onClick={() => {
            setProjectContextMenu(null);
            void handleCopyProjectPath();
          }}>{ui('copyFullPath')}</button>
        </div>,
        document.body
      )}
      {mediaProxyContextMenu && mediaProxyContextItem && createPortal(
        <div
          ref={mediaProxyContextMenuRef}
          className="editor-project-context-menu editor-media-proxy-context-menu"
          role="menu"
          aria-label={ui('proxyFor', { value: mediaProxyContextItem.name })}
          style={{ left: mediaProxyContextMenu.left, top: mediaProxyContextMenu.top }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="editor-project-context-path" role="none" title={mediaProxyContextItem.name}>
            <span>{ui('videoPreview')}</span>
            <strong>{mediaProxyContextItem.name}</strong>
          </div>
          {mediaProxyContextState && <div className="editor-media-proxy-context-status" role="none">
            <span className={`media-proxy-indicator media-proxy-${mediaProxyContextState.status}${mediaProxyContextState.enabled ? ' active' : ''}`} aria-hidden="true"><i /></span>
            <span>{proxyStatusLabel(ui, mediaProxyContextState)}</span>
          </div>}
          <div className="editor-project-context-separator" role="separator" />
          {mediaProxyContextState?.status === 'pending'
            ? <button type="button" role="menuitem" onClick={() => {
              setMediaProxyContextMenu(null);
              cancelProxyGeneration(mediaProxyContextItem.id);
            }}>{ui('cancelProxyCreation')}</button>
            : mediaProxyContextState?.status === 'ready'
              ? <button type="button" role="menuitem" aria-pressed={Boolean(mediaProxyContextState.enabled)} onClick={() => {
                setMediaProxyContextMenu(null);
                switchProxy(mediaProxyContextItem.id, !mediaProxyContextState.enabled);
              }}>{mediaProxyContextState.enabled ? ui('disableProxy') : ui('enableProxy')}</button>
              : <button type="button" role="menuitem" disabled={!session || loading || importing} onClick={() => {
                setMediaProxyContextMenu(null);
                void prepareProxy(mediaProxyContextItem);
              }}>{mediaProxyContextState?.status === 'error' ? ui('retryProxy') : ui('createOrReuseProxy')}</button>}
        </div>,
        document.body
      )}
      {showApplicationSettings && (SettingsScreen ?
        <SettingsScreen variant="overlay" initialSection={typeof showApplicationSettings === 'string' ? showApplicationSettings : undefined}
          mediaDependencies={mediaDependencies}
          onBack={() => setShowApplicationSettings(false)} />
        : <div className="editor-modal-backdrop">
          <section className="project-close-confirmation" role="dialog" aria-modal="true" aria-label={ui('appSettings')}>
            <p role="status">{ui('opening')}</p>
            <button type="button" onClick={() => setShowApplicationSettings(false)}>{ui('cancel')}</button>
          </section>
        </div>
      )}
      {closeProtectionStatus !== 'ready' && (
        <div
          role={closeProtectionStatus === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 10000,
            display: 'grid',
            placeItems: 'center',
            padding: 24,
            background: 'rgba(12, 12, 16, 0.96)',
            color: '#f2f0f7',
          }}
        >
          <section
            style={{
              width: 'min(440px, 100%)',
              padding: 24,
              border: '1px solid #393541',
              borderRadius: 12,
              background: '#1b1a20',
              boxShadow: '0 20px 60px rgba(0, 0, 0, 0.4)',
            }}
          >
            <h2 style={{ margin: '0 0 10px', fontSize: 18 }}>
              {closeProtectionStatus === 'error'
                ? ui('closeGuardUnavailable')
                : ui('preparingEditor')}
            </h2>
            <p style={{ margin: '0 0 18px', color: '#b9b5c2', lineHeight: 1.5 }}>
              {closeProtectionStatus === 'error'
                ? ui('editorLocked', { value: presentOperationError(closeProtectionError, ui('closeProtectionDetails'), locale).summary })
                : ui('enablingCloseGuard')}
            </p>
            {closeProtectionStatus === 'error' && (
              <button
                type="button"
                onClick={() => setCloseProtectionAttempt((attempt) => attempt + 1)}
                style={{
                  padding: '9px 14px',
                  border: '1px solid #71658f',
                  borderRadius: 7,
                  background: '#655783',
                  color: '#fff',
                  font: 'inherit',
                  cursor: 'pointer',
                }}
              >
                {ui('retry')}
              </button>
            )}
          </section>
        </div>
      )}
    </>
  );
};

export default EditorScreen;
