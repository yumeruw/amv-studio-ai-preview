import OperationErrorContent from './OperationErrorContent';
import { presentOperationError } from './operationErrorPresentation';
import { FREE_SESSION_NAME } from './homeMessages';
import type { InterfaceText } from './interfaceMessages';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { getCurrentWindow } from '@tauri-apps/api/window';
import './EditorScreen.css';
import SettingsScreen from './SettingsScreen';
import { MediaDependencyControls, type MediaDependencyState } from './DependencySetup';
import { playableMediaUrl } from './playableMedia';
import AnalysisWorkspace, { AnalysisTaskIndicator, type AnalysisMode, type ShotRange } from './AnalysisWorkspace';
import { queueTimelineThumbnailTask } from './timelineThumbnailQueue';
import { transferStudioMontage, type MontagePlan } from './automaticMontage';
import { validateTimelineDocument } from './timelineEditorAdapter';
import amvMascotLogo from './assets/branding/amv-studio-mascot-ui.png';
import amvFullLogo from './assets/branding/amv-studio-logo.png';
import { presentExportError } from './exportErrorPresentation';
import { exportMessages } from './exportMessages';
import { analysisMessages } from './analysisMessages';
import { useInterfaceLocalizer, useInterfaceText, useLocale } from './LocaleProvider';
import { createLocalizer, type Locale } from './localization';
import { agentMessages } from './agentMessages';
import { publishMontageAgentEdit, type AgentSurface } from './agentWorkspace';
import { publishAnalysisNotice, setAnalysisTask } from './analysisTaskStatus';
import {
  allowVideoPreview,
  allowAudioPreview,
  allowImagePreview,
  createMediaReferences,
  generateProxyVideo,
  cancelProxyVideo,
  createProjectAtPath,
  createProjectFromDocumentAtPath,
  discardProjectRecovery,
  exportTimelineMp4,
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
  resolvePreviewShortcut,
  shouldIgnorePreviewShortcut,
  PREVIEW_PLAYBACK_RATES,
  previewHoldFrameStride,
  setPreviewVolume,
  togglePreviewMute,
} from './previewCommands';
import type { PreviewAudioState, PreviewCommand } from './previewCommands';
import ProjectTimeline, { type ProjectTimelineHandle } from './ProjectTimeline';
import { normalizeMediaPath, planMediaImport } from './mediaImport';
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
import { createTimelineMonitorClock } from './timelineMonitorClock';
import { fitPreviewFrame, samePreviewFrameSize } from './previewFrameLayout';
import type { PreviewFrameSize } from './previewFrameLayout';
import { editorShortcuts, filterEditorShortcuts, resolveEditorProjectShortcut } from './editorShortcuts';
import { addMediaAtTime, createTimelineTrack, countClipsForMedia, planMediaInsertion, removeMediaAndClips } from './timelineOperations';
import { clampTimelineTime, timelineCutTarget, timelineDurationSeconds, timelinePlaybackResumeTime, timelineSelectionSeekTarget, timelineTimeAtClock } from './timelinePlayback';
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
import { readTimelineWorkspacePreference, writeTimelineWorkspacePreference } from './timelineWorkspacePreference';
import {
  clampPreviewNavigation,
  fitPreviewNavigation,
  INITIAL_PREVIEW_NAVIGATION,
  panPreviewBy,
  resetPreviewNavigation,
  zoomPreviewAtPoint,
} from './previewNavigation';

interface Props {
  project: ProjectDocument | null;
  session: ProjectSessionInfo | null;
  startWithProjectDialog: boolean;
  mediaDependencies: MediaDependencyState;
  onProjectChanged: (project: ProjectDocument) => void;
  onProjectOpened: (session: ProjectSessionResponse) => Promise<void>;
  onSaved: () => void;
  recoveryId: string | null;
  recovered: boolean;
  recoveredSourceChanged: boolean;
  onRecoveryResolved: () => void;
  onBack: () => Promise<void>;
}

interface DragState {
  pointerId: number;
  startPosition: number;
  startSize: number;
}

type DropHoverTarget = 'media' | 'workspace' | null;
type EditorMenuId = 'file' | 'edit' | 'clip' | 'view' | 'help';
type ProxyItemState = { status: 'pending' | 'ready' | 'error'; requestId?: string; path?: string; enabled?: boolean; error?: string };
const proxyStatusLabel = (ui: InterfaceText, state?: ProxyItemState) => !state ? null
  : state.status === 'pending' ? ui('proxyPreparing')
    : state.status === 'error' ? ui('proxyUnavailable')
      : state.enabled ? ui('proxyActive') : ui('proxyAvailable');

interface EditorMenuItem {
  label: string;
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
  projectPath: string | null,
) => {
  const key = JSON.stringify([mediaType, projectPath, path]);
  const pending = mediaThumbnailRequests.get(key);
  if (pending) return pending;

  const request = queueTimelineThumbnailTask(() => mediaType === 'image'
    ? getImageThumbnail(path, projectPath ?? undefined)
    : getVideoThumbnail(path, projectPath ?? undefined), () => -1).then(convertFileSrc);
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
  projectPath: string | null;
  view: 'grid' | 'list';
}

const MediaThumbnail = ({ media, projectPath, view }: MediaThumbnailProps) => {
  const ui = useInterfaceText();
  const thumbnailElementRef = useRef<HTMLDivElement | HTMLImageElement>(null);
  const [thumbnailUrl, setThumbnailUrl] = useState<string | null>(null);
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const supportsThumbnail = media.media_type === 'image' || media.media_type === 'video';
  const setThumbnailElement = (element: HTMLDivElement | HTMLImageElement | null) => {
    thumbnailElementRef.current = element;
  };

  useEffect(() => {
    if (!supportsThumbnail || media.missing || !thumbnailElementRef.current) return;
    let active = true;
    let requested = false;
    const loadThumbnail = () => {
      if (requested) return;
      requested = true;
      const thumbnailRequest = media.media_type === 'image'
        ? requestMediaThumbnailUrl('image', media.path, projectPath)
        : requestMediaThumbnailUrl('video', media.path, projectPath);
      void thumbnailRequest
        .then((url) => {
          if (active) setThumbnailUrl(url);
        })
        .catch(() => {
          if (active) setThumbnailFailed(true);
        });
    };

    const element = thumbnailElementRef.current;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        loadThumbnail();
      }
    }, { rootMargin: '120px' });
    observer.observe(element);

    return () => {
      active = false;
      observer.disconnect();
    };
  }, [media.media_type, media.missing, media.path, projectPath, supportsThumbnail]);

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
};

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

const getProjectAspectRatio = (resolution: string | undefined) => {
  const dimensions = resolution?.match(/^(\d+)\s*[x×:]\s*(\d+)$/);
  const width = Number(dimensions?.[1]);
  const height = Number(dimensions?.[2]);

  return width > 0 && height > 0
    ? { width, height }
    : { width: 16, height: 9 };
};

const getSavedProjectSnapshot = (document: ProjectDocument | null) => {
  if (!document) return null;
  return JSON.stringify({
    ...document,
    media: document.media.map(({ missing: _missing, ...reference }) => reference),
  });
};

type ExportPhase = 'idle' | 'preparing' | 'mixingAudio' | 'encoding' | 'verifying' | 'cancelling' | 'cancelled';
type ExportTiming = { started: number; encodingStarted: number; advanced: number };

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
  const displayedProgress = Math.min(0.99, progress);

  return <div className="editor-export-progress" role="status" aria-live="polite">
    <div><span>{t(phase === 'idle' || phase === 'cancelled' ? 'preparing' : phase)}</span>
      {phase === 'encoding' && <strong>{percent(displayedProgress)}</strong>}
    </div>
    <progress max={100} value={phase === 'encoding' ? Math.round(displayedProgress * 100) : undefined} aria-label={t('progress')} />
    <div aria-live="off">
      <span>{t('elapsed', { duration: duration(elapsed) })}</span>
      {remaining !== null && <span>{t('remaining', { duration: duration(remaining) })}</span>}
    </div>
    {phase === 'encoding' && sampleAge >= 60 && <p className="editor-export-note">{t('stalled')}</p>}
  </div>;
}

const EditorScreen = ({
  project,
  session: workspaceSession,
  mediaDependencies,
  startWithProjectDialog,
  onProjectChanged,
  onProjectOpened,
  onSaved,
  recoveryId,
  recovered,
  recoveredSourceChanged,
  onRecoveryResolved,
  onBack,
}: Props) => {
  const session = workspaceSession?.path ? workspaceSession : null;
  const { t: ui, count: uiCount, percent, preciseNumber, seconds } = useInterfaceLocalizer();
  const { locale } = useLocale();
  const exportLanguage = useMemo(() => createLocalizer(locale, exportMessages), [locale]);
  const { count: mediaCount } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const { t: agentText } = useMemo(() => createLocalizer(locale, agentMessages), [locale]);
  const { t: exportText } = exportLanguage;
  const [name, setName] = useState('');

  const [showSettings, setShowSettings] = useState(startWithProjectDialog);
  const [showApplicationSettings, setShowApplicationSettings] = useState<boolean | 'cuts'>(false);
  const [openEditorMenu, setOpenEditorMenu] = useState<EditorMenuId | null>(null);
  const [showKeyboardShortcuts, setShowKeyboardShortcuts] = useState(false);
  const [keyboardShortcutSearch, setKeyboardShortcutSearch] = useState('');
  const [showAbout, setShowAbout] = useState(false);
  const [showExportDialog, setShowExportDialog] = useState(false);
  const [projectContextMenu, setProjectContextMenu] = useState<{ left: number; top: number } | null>(null);
  const [mediaProxyContextMenu, setMediaProxyContextMenu] = useState<{ mediaId: string; left: number; top: number } | null>(null);
  const [analysisMode, setAnalysisMode] = useState<AnalysisMode | null>(null);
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
  const [exportPath, setExportPath] = useState<string | null>(null);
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

  const savedSnapshotRef = useRef(recovered ? null : getSavedProjectSnapshot(project));
  const recoveryIdRef = useRef<string | null>(recoveryId);
  const [recoveryStatus, setRecoveryStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoverySourceConflict, setRecoverySourceConflict] = useState(recoveredSourceChanged);
  const recoveryWriteInFlightRef = useRef(false);
  const recoveryWritePromiseRef = useRef<Promise<void> | null>(null);
  const recoveryGenerationRef = useRef(new RecoveryGeneration());
  const queuedRecoveryRef = useRef<{ document: ProjectDocument; sessionId?: string; generation: number } | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [dropHoverTarget, setDropHoverTarget] = useState<DropHoverTarget>(null);
  const [mediaView, setMediaView] = useState<MediaLibraryPreferences['view']>(DEFAULT_MEDIA_LIBRARY_PREFERENCES.view);
  const [mediaTypeFilter, setMediaTypeFilter] = useState<MediaLibraryTypeFilter>('all');
  const [mediaUsageFilter, setMediaUsageFilter] = useState<MediaLibraryUsageFilter>('all');
  const [mediaThumbnailScale, setMediaThumbnailScale] = useState(100);
  const [mediaSearch, setMediaSearch] = useState('');
  const [mediaFolders, setMediaFolders] = useState<string[]>([]);
  const [mediaFolderById, setMediaFolderById] = useState<Record<string, string>>({});
  const [collapsedMediaFolders, setCollapsedMediaFolders] = useState<string[]>([]);
  const [selectedLibraryMediaIds, setSelectedLibraryMediaIds] = useState<string[]>([]);
  const [selectedMediaId, setSelectedMediaId] = useState<string | null>(null);
  const [timelineSourceMediaId, setTimelineSourceMediaId] = useState<string | null>(null);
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
  const activeMediaOperation = useRef<'create' | 'import' | 'open' | 'save' | null>(null);
  const markProjectSaved = (document: ProjectDocument) => {
    savedSnapshotRef.current = getSavedProjectSnapshot(document);
    setSaveError(null);
  };
  const clearRecoveryBinding = () => {
    recoveryGenerationRef.current.clearBinding();
    queuedRecoveryRef.current = null;
    recoveryIdRef.current = null;
    setRecoveryStatus('idle');
    setRecoverySourceConflict(false);
    onRecoveryResolved();
  };
  const hasUnsavedChanges = getSavedProjectSnapshot(project) !== savedSnapshotRef.current;
  const recoveryCurrentRef = useRef({ project, session, hasUnsavedChanges });
  recoveryCurrentRef.current = { project, session, hasUnsavedChanges };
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
  const shortcutsSearchRef = useRef<HTMLInputElement>(null);
  const shortcutsHelpTriggerRef = useRef<HTMLButtonElement>(null);

  const [mediaWidth, setMediaWidth] = useState(270);
  const [timelineHeight, setTimelineHeight] = useState(245);
  const [timelineMaxHeight, setTimelineMaxHeight] = useState(NORMAL_WORKSPACE_TIMELINE_MAX_HEIGHT);
  const [timelineLayoutMode, setTimelineLayoutMode] = useState<TimelineWorkspaceMode>(() =>
    readTimelineWorkspacePreference(),
  );
  const restoredTimelineHeightRef = useRef(245);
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
  const previewAspectRatio = getProjectAspectRatio(project?.resolution);
  const commitTimelineProjectChange = (next: ProjectDocument) => {
    const timeline = projectTimelineRef.current;
    if (timeline) timeline.commitExternalChange(next);
    else onProjectChanged(next);
  };
  const insertAnalyzedShot = async (path: string, scene: ShotRange) => {
    const sessionId = workspaceSession?.session_id;
    const findMedia = (document: ProjectDocument) => document.media.find((item) =>
      normalizeMediaPath(item.path) === normalizeMediaPath(path));
    const imported = project && findMedia(project) ? undefined : (await createMediaReferences([path]))[0];
    const current = analysisContext.current;
    if (!sessionId || current.session?.session_id !== sessionId || current.analysisMode !== 'shots' || !current.project) {
      throw new Error(ui('destinationChanged'));
    }
    const media = findMedia(current.project) ?? imported;
    if (!media || media.media_type !== 'video') throw new Error(ui('originalAddFailed'));
    const next = planMediaImport(current.project, [media]).document;
    const micros = (value: number) => ({ value, timebase_num: 1, timebase_den: 1_000_000 });
    commitTimelineProjectChange(addMediaAtTime(next, media, montageTimeRef.current, true, 'video', undefined, undefined,
      { start: micros(scene.start_us), end: micros(scene.end_us) }));
  };

  const applyAutomaticMontage = async (plan: MontagePlan, signal: AbortSignal, sources: string[]) => {
    if (!workspaceSession || !project || !canEditTimeline() || plan.fps !== project.fps) {
      throw new Error(ui('proposalProjectChanged'));
    }
    const paths = [...new Set([plan.music, ...plan.cuts.map(({ source }) => source)])];
    const find = (document: ProjectDocument, path: string) => document.media.find((entry) =>
      normalizeMediaPath(entry.path) === normalizeMediaPath(path));
    const missing = paths.filter((path) => !find(project, path));
    const imported = missing.length ? await createMediaReferences(missing) : [];
    signal.throwIfAborted();
    const current = analysisContext.current;
    if (current.session?.session_id !== workspaceSession.session_id || current.project !== project
      || current.analysisMode !== 'automatic' || !canEditTimeline()) {
      throw new Error(ui('verificationProjectChanged'));
    }
    const generated = transferStudioMontage(project, plan, imported, sources);
    if (!generated) throw new Error(ui('analyzedMediaAddFailed'));
    const validation = validateTimelineDocument(generated, project);
    if (!validation.valid) throw new Error(validation.error ?? ui('invalidProposal'));
    const timeline = projectTimelineRef.current;
    if (!timeline) throw new Error(ui('timelineUnavailable'));
    if (!timeline.commitExternalChange(generated)) throw new Error(ui('verificationProjectChanged'));
    navigateEditorWorkspace(null);
  };

  const persistRecoveryRef = useRef<(document: ProjectDocument, sessionId?: string) => void>(() => undefined);
  persistRecoveryRef.current = (document, sessionId) => {
    if (recoveryGenerationRef.current.isSuspended() || activeMediaOperation.current === 'save') return;
    queuedRecoveryRef.current = { document, sessionId, generation: recoveryGenerationRef.current.current() };
    if (recoveryWriteInFlightRef.current) return;
    recoveryWriteInFlightRef.current = true;
    const recoveryWrite = (async () => {
      while (queuedRecoveryRef.current) {
        const next = queuedRecoveryRef.current;
        queuedRecoveryRef.current = null;
        if (recoveryGenerationRef.current.isCurrent(next.generation)) {
          setRecoveryStatus('saving');
          setRecoveryError(null);
        }
        try {
          const result = await saveProjectRecovery(
            next.document,
            next.sessionId,
            recoveryIdRef.current ?? undefined,
          );
          if (recoveryGenerationRef.current.isCurrent(next.generation)) {
            if (result) recoveryIdRef.current = result.recovery_id;
            setRecoveryStatus('saved');
          }
        } catch (cause) {
          if (recoveryGenerationRef.current.isCurrent(next.generation)) {
            setRecoveryStatus('error');
            setRecoveryError(errorMessage(cause, ui('recoveryUnavailable')));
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
    if (!project || !hasUnsavedChanges || loading || importing) return;
    const timer = window.setTimeout(() => {
      persistRecoveryRef.current(project, session?.session_id);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [project, session, hasUnsavedChanges, loading, importing]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const current = recoveryCurrentRef.current;
      if (current.project && current.hasUnsavedChanges) {
        persistRecoveryRef.current(current.project, current.session?.session_id);
      }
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

  const getEditorMainContentWidth = () => {
    const editorMain = editorMainRef.current;
    if (!editorMain) return 1200;

    const styles = window.getComputedStyle(editorMain);
    return (
      editorMain.clientWidth -
      Number.parseFloat(styles.paddingLeft) -
      Number.parseFloat(styles.paddingRight)
    );
  };

  const getMaximumMediaWidth = () =>
    Math.max(
      MIN_MEDIA_WIDTH,
      Math.min(
        MAX_MEDIA_WIDTH,
        getEditorMainContentWidth() - MIN_PREVIEW_WIDTH - SPLITTER_SIZE
      )
    );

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
    setTimelineHeight(getWorkspaceTimelineTargetHeight(mode, maximum, restoredTimelineHeightRef.current));
  };

  useEffect(() => {
    const editorBody = editorBodyRef.current;
    if (!editorBody) return;

    const updateTimelineBounds = () => {
      // Pointer resizing mutates only the timeline's DOM height until release.
      // Ignore observer notifications caused by that live preview; otherwise
      // its state writes can render over the pointer position on every move.
      if (horizontalDrag.current) return;
      const bodyHeight = editorBody.getBoundingClientRect().height;
      const maximumHeight = getWorkspaceTimelineMaxHeight(bodyHeight, timelineLayoutMode);
      setTimelineMaxHeight((current) => current === maximumHeight ? current : maximumHeight);
      // A ResizeObserver reports layout changes caused by dragging too. It may
      // clamp an out-of-range height, but must not re-apply the mode's entry
      // target: doing so fights the pointer and can feed another resize back
      // into this observer indefinitely.
      setTimelineHeight((current) => clampWorkspaceTimelineHeight(current, maximumHeight));
    };

    const resizeObserver = new ResizeObserver(updateTimelineBounds);
    resizeObserver.observe(editorBody);
    updateTimelineBounds();

    return () => resizeObserver.disconnect();
  }, [timelineLayoutMode]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const getDropTarget = (position: { x: number; y: number }): DropHoverTarget => {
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
      if (!disposed) {
        setImportError(errorMessage(cause, ui('dropEnableFailed')));
      }
    });

    return () => {
      disposed = true;
      unlisten?.();
      setDropHoverTarget(null);
    };
  }, []);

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
      const selectedFolder = await openDialog({
        multiple: false,
        directory: true,
        title: ui('chooseNewProjectFolder'),
      });
      const folder = Array.isArray(selectedFolder) ? selectedFolder[0] : selectedFolder;
      if (typeof folder !== 'string') return;

      const fileName = trimmedName.toLowerCase().endsWith('.amvproj')
        ? trimmedName
        : `${trimmedName}.amvproj`;
      const separator = folder.includes('\\') ? '\\' : '/';
      const projectPath = `${folder.replace(/[\\/]+$/, '')}${separator}${fileName}`;
      const result = await createProjectAtPath(projectPath, {
        name: trimmedName,
      });

      await onProjectOpened(result);
      markProjectSaved(result.document);
      clearRecoveryBinding();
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

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activeMediaOperation.current) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(ui('nameRequired'));
      return;
    }
    if (trimmedName.length > 255) {
      setError(ui('nameTooLong'));
      return;
    }
    if (/[<>:"/\\|?*\u0000-\u001f]/.test(trimmedName) || /[. ]$/.test(trimmedName)) {
      setError(ui('invalidProjectName'));
      return;
    }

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
    setImporting(true);
    setImportError(null);

    try {
      let selectedPaths = droppedPaths;
      if (!selectedPaths) {
        const selected = await openDialog({
          multiple: true,
          directory: false,
          title: ui('importMedia'),
          filters: [
            {
              name: ui('allMedia'),
              extensions: [
                ...VIDEO_EXTENSIONS,
                ...AUDIO_EXTENSIONS,
                ...IMAGE_EXTENSIONS,
              ],
            },
          ],
        });

        if (!selected) return;
        selectedPaths = Array.isArray(selected) ? selected : [selected];
      }

      if (!project) {
        setImportError(ui('importNeedsProject'));
        return;
      }

      const supportedPaths = selectedPaths.filter((path) =>
        SUPPORTED_MEDIA_EXTENSIONS.has(getPathExtension(path))
      );
      const unsupportedPaths = selectedPaths.filter((path) =>
        !SUPPORTED_MEDIA_EXTENSIONS.has(getPathExtension(path))
      );

      if (supportedPaths.length === 0) {
        setImportError(unsupportedPaths.length
          ? ui('unsupportedFormats', { value: unsupportedPaths.map(getFileName).join(', ') })
          : ui('nothingToImport'));
        return;
      }

      const importProjectId = project.id;
      const prepared = await createMediaReferences(supportedPaths);
      const currentProject = recoveryCurrentRef.current.project;
      if (closingRef.current || !currentProject || currentProject.id !== importProjectId) {
        throw new Error(ui('importProjectChanged'));
      }
      const importUpdate = planMediaImport(currentProject, prepared);
      if (importUpdate.importedCount > 0) {
        const committed = projectTimelineRef.current?.commitMediaImport(importUpdate.document) ?? false;
        if (!committed) throw new Error(ui('retryImport'));
      }
      const duplicateCount = importUpdate.duplicateCount;
      const messages = [
        prepared.some((media) => ['ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'flv', 'wmv', 'opus', 'aiff', 'aif', 'wma', 'tif', 'tiff', 'avif'].includes(getPathExtension(media.path)))
          ? ui('previewSupport')
          : null,
        unsupportedPaths.length
          ? ui('skippedFormats', { value: unsupportedPaths.map(getFileName).join(', ') })
          : null,
        duplicateCount > 0 ? uiCount('duplicateSkippedOne', 'duplicateSkippedOther', duplicateCount) : null,
      ].filter((message): message is string => message !== null);
      if (messages.length) setImportError(messages.join(' '));
    } catch (err: unknown) {
      if (import.meta.env.DEV) console.error('[AMV Studio AI] Échec de l’import média :', err);
      setImportError(errorMessage(err, ui('importFailed')));
    } finally {
      activeMediaOperation.current = null;
      setImporting(false);
      const queuedPaths = queuedDropPathsRef.current.splice(0);
      if (queuedPaths.length > 0) void handleImport(queuedPaths);
    }
  };
  handleImportRef.current = handleImport;

  const handleRemoveMedia = (path: string) => {
    if (activeMediaOperation.current) return;
    if (!project) return;
    const removedMedia = project.media.find((item) => item.path === path);
    if (!removedMedia) return;
    const relatedClips = countClipsForMedia(project, removedMedia.id);
    if (relatedClips > 0 && !window.confirm(uiCount('removeMediaWithClipsOne', 'removeMediaWithClipsOther', relatedClips))) return;
    if (removedMedia?.id === selectedMediaId) setSelectedMediaId(null);
    commitTimelineProjectChange(removeMediaAndClips(project, removedMedia.id));
  };

  const toggleLibraryMediaSelection = (id: string, selected: boolean) => {
    setSelectedLibraryMediaIds((current) => {
      const next = new Set(current);
      if (selected) next.add(id);
      else next.delete(id);
      return [...next];
    });
  };

  const handleCreateMediaFolder = () => {
    const name = window.prompt(ui('virtualFolderName'));
    const normalized = name?.trim();
    if (!normalized) return;
    setMediaFolders((current) => current.some((folder) => folder.localeCompare(normalized, undefined, { sensitivity: 'base' }) === 0)
      ? current
      : [...current, normalized].sort((left, right) => left.localeCompare(right, 'fr', { numeric: true, sensitivity: 'base' })));
  };

  const moveSelectedMediaToFolder = (folder: string) => {
    if (selectedLibraryMediaIds.length === 0) return;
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
    if (!project || selectedLibraryMediaIds.length === 0 || activeMediaOperation.current) return;
    const selected = new Set(selectedLibraryMediaIds);
    const clips = project.timeline.tracks.reduce((total, track) => total + track.clips.filter((clip) => selected.has(clip.media_id)).length, 0);
    const detail = clips > 0 ? uiCount('removeRelatedClipsOne', 'removeRelatedClipsOther', clips) : '';
    if (!window.confirm(uiCount('removeMediaOne', 'removeMediaOther', selected.size, { details: detail }))) return;
    const next = selectedLibraryMediaIds.reduce((document, id) => removeMediaAndClips(document, id), project);
    setSelectedLibraryMediaIds([]);
    commitTimelineProjectChange(next);
  };

  const toggleMediaFolder = (folder: string) => {
    setCollapsedMediaFolders((current) => current.includes(folder) ? current.filter((item) => item !== folder) : [...current, folder]);
  };

  const handleSaveAs = async (studioSources?: string[]): Promise<boolean> => {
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
        ? { ...project, studio_sources: studioSources.length ? [...new Set(studioSources)] : undefined }
        : project;
      const saved = await createProjectFromDocumentAtPath(
        projectPath, document, recoveryIdRef.current ?? undefined, session?.session_id,
      );
      await onProjectOpened(saved);
      markProjectSaved(saved.document);
      clearRecoveryBinding();
      setSaveError(null);
      onSaved();
      return true;
    } catch (cause) {
      const message = errorMessage(cause, ui('projectFileFailed'));
      setSaveError(message);
      setError(message);
      return false;
    } finally {
      activeMediaOperation.current = null;
      setLoading(false);
    }
  };

  const handleSave = async (studioSources?: string[]): Promise<boolean> => {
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
      await onProjectOpened(saved);
      markProjectSaved(saved.document);
      clearRecoveryBinding();
      setSaveError(null);
      onSaved();
      return true;
    } catch (cause) {
      const message = errorMessage(cause, ui('saveFailed'));
      setSaveError(message);
      setError(message);
      return false;
    } finally {
      activeMediaOperation.current = null;
      setLoading(false);
    }
  };

  const finishClose = async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    try {
      await onBack();
      setShowCloseConfirmation(false);
    } catch (cause) {
      setError(errorMessage(cause, ui('closeSessionFailed')));
    } finally {
      closingRef.current = false;
    }
  };

  const finishApplicationExit = async () => {
    if (closingRef.current || activeMediaOperation.current || exportRequestRef.current) return;
    closingRef.current = true;
    setLoading(true);
    setError(null);
    try {
      // Tauri releases the in-memory session registry when the application exits.
      // Keep the session usable unless the native window is actually destroyed.
      await getCurrentWindow().destroy();
    } catch (cause) {
      setError(errorMessage(cause, ui('exitFailed')));
    } finally {
      closingRef.current = false;
      setLoading(false);
    }
  };

  nativeCloseHandlerRef.current = () => {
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

  useEffect(() => {
    let active = true;
    setCloseProtectionStatus('pending');
    setCloseProtectionError(null);
    const subscription = subscribeToNativeClose(() => nativeCloseHandlerRef.current());
    subscription.ready.then(() => {
      if (active) setCloseProtectionStatus('ready');
    }).catch((cause: unknown) => {
      if (!active) return;
      setCloseProtectionError(
        errorMessage(cause, ui('closeGuardFailed')),
      );
      setCloseProtectionStatus('error');
    });
    return () => {
      active = false;
      subscription.dispose();
    };
  }, [closeProtectionAttempt]);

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
      await navigator.clipboard.writeText(session.path);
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
      const normalizePath = (value: string) => value.replace(/\\/g, '/').toLowerCase();
      if (session && normalizePath(path) === normalizePath(session.path)) return;

      const opened = await openProjectAtPath(path);
      await onProjectOpened(opened);
      markProjectSaved(opened.document);
      clearRecoveryBinding();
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
        await discardProjectRecovery(recoveryIdRef.current);
        recoveryIdRef.current = null;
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
    if (destination === 'close') void finishClose();
    else if (destination === 'open') void chooseAndOpenProject();
    else if (destination === 'new') void createProjectAfterValidation(name.trim());
    else if (destination === 'exit') void finishApplicationExit();
    setLoading(false);
  };

  const saveActionRef = useRef<() => void>(() => undefined);
  saveActionRef.current = () => {
    if (project) void handleSave();
  };

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (closeProtectionStatus !== 'ready' || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      const activeElement = document.activeElement instanceof Element ? document.activeElement : null;
      if (isTextEditingTarget(target) || isTextEditingTarget(activeElement)) return;
      if (resolveEditorProjectShortcut(event) === 'save') {
        event.preventDefault();
        saveActionRef.current();
      }
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [closeProtectionStatus]);

  useEffect(() => {
    if (!openEditorMenu) return;
    const activeMenu = openEditorMenu;
    const closeOnOutsideInteraction = (event: PointerEvent) => {
      if (!editorMenuRootRef.current?.contains(event.target as Node)) setOpenEditorMenu(null);
    };
    const closeOnOutsideFocus = (event: FocusEvent) => {
      if (!editorMenuRootRef.current?.contains(event.target as Node)) setOpenEditorMenu(null);
    };
    const handleMenuKeys = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpenEditorMenu(null);
        editorMenuTriggerRefs.current[activeMenu]?.focus();
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const ids: EditorMenuId[] = ['file', 'edit', 'clip', 'view', 'help'];
        const current = ids.indexOf(activeMenu);
        const direction = event.key === 'ArrowRight' ? 1 : -1;
        const next = ids[(current + direction + ids.length) % ids.length]!;
        event.preventDefault();
        event.stopPropagation();
        setOpenEditorMenu(next);
        requestAnimationFrame(() => editorMenuTriggerRefs.current[next]?.focus());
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
    requestAnimationFrame(() => editorMenuRootRef.current?.querySelector<HTMLButtonElement>(
      `[data-editor-menu="${activeMenu}"] [role="menuitem"]:not(:disabled)`
    )?.focus());
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideInteraction, true);
      document.removeEventListener('focusin', closeOnOutsideFocus);
      document.removeEventListener('keydown', handleMenuKeys, true);
    };
  }, [openEditorMenu]);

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
    setMediaWidth((current) =>
      clamp(
        current + direction * 20,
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
    setTimelineHeight((current) => current === boundedHeight ? current : boundedHeight);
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
    setTimelineHeight((current) =>
      clamp(
        current + direction * 20,
        MIN_WORKSPACE_TIMELINE_HEIGHT,
        getMaximumTimelineHeight()
      )
    );
  };

  const media: MediaReference[] = project?.media ?? [];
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
    if (!project?.id) return;
    const preferences = readMediaLibraryPreferences(project.id);
    setMediaView(preferences.view);
    setMediaTypeFilter(preferences.typeFilter);
    setMediaUsageFilter(preferences.usageFilter);
    setMediaThumbnailScale(preferences.thumbnailScale);
    setMediaFolders(preferences.virtualFolders);
    setMediaFolderById(preferences.folderByMediaId);
    setCollapsedMediaFolders(preferences.collapsedFolders);
    setSelectedLibraryMediaIds([]);
  }, [project?.id]);

  useEffect(() => {
    if (!project?.id) return;
    writeMediaLibraryPreferences(project.id, {
      view: mediaView,
      typeFilter: mediaTypeFilter,
      usageFilter: mediaUsageFilter,
      thumbnailScale: mediaThumbnailScale,
      virtualFolders: mediaFolders,
      folderByMediaId: mediaFolderById,
      collapsedFolders: collapsedMediaFolders,
    });
  }, [project?.id, mediaView, mediaTypeFilter, mediaUsageFilter, mediaThumbnailScale, mediaFolders, mediaFolderById, collapsedMediaFolders]);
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
      const source = await allowVideoPreview(item.path, session.path);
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
  const canEditTimeline = () => !activeMediaOperation.current && !closingRef.current
    && !showCloseConfirmation && !showSettings && !showApplicationSettings && closeProtectionStatus === 'ready';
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
  }, [project, onProjectChanged, showCloseConfirmation, showSettings, showApplicationSettings, closeProtectionStatus]);
  const previewIsReady = Boolean(previewUrl && !previewLoading && !previewError);
  const previewIsPlayable = Boolean(previewIsReady && (selectedVideo || selectedAudio));
  const montageDuration = project ? timelineDurationSeconds(project) : 0;

  useEffect(() => {
    if (montageTimeRef.current <= montageDuration) return;
    montageTimeRef.current = montageDuration;
    montageMonitorClock.setTime(montageDuration);
    setMontageTime(montageDuration);
    setMontageSeekRevision((revision) => revision + 1);
    projectTimelineRef.current?.setPlayhead(montageDuration);
    if (montagePlaying) montageClockRef.current = { baseTime: montageDuration, startedAt: performance.now() };
  }, [montageDuration, montagePlaying, montageMonitorClock]);

  useEffect(() => {
    previewRequestRef.current += 1;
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
  }, [project?.id, session?.path, montageMonitorClock]);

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

  useEffect(() => {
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

  const handleSelectMedia = async (item: MediaReference) => {
    setSelectedMediaId(item.id);
    if (selectedMediaId === item.id && previewUrl && !previewError) return;

    const requestId = ++previewRequestRef.current;
    setPreviewUrl(null);
    setPreviewError(null);
    setPreviewLoading(!item.missing);
    setPreviewPlaying(false);
    setPreviewCurrentTime(0);
    setPreviewDuration(null);
    setVideoResolution(null);
    setPreviewNavigation(resetPreviewNavigation());

    if (item.missing) {
      setPreviewLoading(false);
      setPreviewError(ui('missingPreviewMedia'));
      return;
    }

    try {
      const canonicalPath = item.media_type === 'video'
        ? await allowVideoPreview(item.path, session?.path)
        : item.media_type === 'audio'
          ? await allowAudioPreview(item.path, session?.path)
          : await allowImagePreview(item.path, session?.path);
      const url = item.media_type === 'image' ? convertFileSrc(canonicalPath) : await playableMediaUrl(canonicalPath);
      if (previewRequestRef.current === requestId) setPreviewUrl(url);
    } catch (cause) {
      if (previewRequestRef.current !== requestId) return;
      setPreviewLoading(false);
      setPreviewError(errorMessage(cause, ui('openPreviewFailed')));
    }
  };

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

  const seekMontageTo = (seconds: number) => {
    const target = clampTimelineTime(seconds, montageDuration);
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
  }, [montagePlaying, montageGateReady, montageDuration, montageSeekRevision, previewRate]);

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
    if (target !== null) seekMontageTo(target);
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
  const previewNavigationBlocked = Boolean(analysisMode) || showExportDialog || showSettings || showApplicationSettings || showKeyboardShortcuts || showAbout || showCloseConfirmation || Boolean(openEditorMenu)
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
    const command = resolvePreviewShortcut(
      event.key === 'Space' ? ' ' : event.key,
      event.shiftKey,
      event.ctrlKey || event.altKey || event.metaKey,
    );
    if (!command) return;
    const frameCommand = command === 'previous-frame' || command === 'next-frame';
    if (event.repeat && heldArrowRef.current?.key === event.key) { event.preventDefault(); return; }
    if (shouldIgnorePreviewShortcut({
      command,
      repeat: event.repeat,
      defaultPrevented: event.defaultPrevented,
      targetIsEditing: isTextEditingTarget(target),
      activeElementIsEditing: isTextEditingTarget(activeElement),
      targetIsInteractive: isInteractivePreviewTarget(target) && !(frameCommand && target?.closest('[data-prototype-action]')),
      activeElementIsInteractive: isInteractivePreviewTarget(activeElement) && !(frameCommand && activeElement?.closest('[data-prototype-action]')),
      targetInEditorScope: Boolean(target?.closest('[data-editor-playback-shortcut-scope]')),
      activeElementInEditorScope: Boolean(activeElement?.closest('[data-editor-playback-shortcut-scope]')),
      timelineGestureActive: command === 'toggle-playback'
        && (montageScrubbing || projectTimelineRef.current?.hasActivePointerInteraction() === true),
    })) return;
    if (frameCommand && (transportFrameDuration === null || projectTimelineRef.current?.hasActivePointerInteraction())) return;

    event.preventDefault();
    stopHeldArrow();
    executePreviewCommand(command);
    if (frameCommand) {
      const direction = command === 'next-frame' ? 1 : -1;
      const started = performance.now();
      let nextStep = started + 280;
      const held = { key: event.key, frame: 0 };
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
      if (event.key === heldArrowRef.current?.key) stopHeldArrow();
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

  const timelineCommandState = projectTimelineRef.current?.getCommandState() ?? {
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
    canSplitAtPlayhead: false,
  };
  const timelineCanEdit = Boolean(project) && canEditTimeline();
  const selectedCadence = EXPORT_CADENCES.find(([value]) => value === exportCadence)?.[1] ?? project?.fps;
  const exportDimensions = (() => {
    const ratio = getProjectAspectRatio(project?.resolution);
    if (exportResolution === 'custom') return { width: Number(exportWidth), height: Number(exportHeight) };
    const preset = exportResolution === 'project' ? project?.resolution ?? '1080p' : exportResolution;
    const pixels = Number.parseInt(preset, 10) || 1080;
    const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
    return ratio.width >= ratio.height
      ? { width: even(pixels * ratio.width / ratio.height), height: even(pixels) }
      : { width: even(pixels), height: even(pixels * ratio.height / ratio.width) };
  })();
  const exportDimensionsValid = [exportDimensions.width, exportDimensions.height].every((n) => Number.isInteger(n) && n >= 2 && n <= 8192 && n % 2 === 0);
  const customVideoBitrate = exportBitrateMode === 'custom' ? Number(exportBitrate) : undefined;
  const exportBitrateValid = customVideoBitrate === undefined || (customVideoBitrate >= 0.1 && customVideoBitrate <= 300);
  const exportErrorPresentation = useMemo(() => exportError ? presentExportError(exportError, locale) : null, [exportError, locale]);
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
    } catch (cause) {
      setEncoderDetectionError(errorMessage(cause, exportText('probeFailed')));
    } finally {
      detection.pending = null;
      setEncoderDetectionLoading(false);
    }
  }, [exportText]);
  useEffect(() => {
    if (showExportDialog) void refreshExportEncoders();
  }, [showExportDialog, refreshExportEncoders]);
  const openExportDialog = () => {
    setOpenEditorMenu(null);
    setExportPath(null);
    setExportProgress(0);
    setExportError(null);
    setExportDiagnosticsNotice(null);
    setExportResult(null);
    setExportPhase('idle');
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
    if (!session || exporting) return;
    try {
      const defaultPath = `${session.path.replace(/\.amvproj$/i, '')}.mp4`;
      const selectedPath = await saveDialog({
        title: exportText('title'),
        defaultPath,
        filters: [{ name: exportText('mp4Filter'), extensions: ['mp4'] }],
      });
      if (typeof selectedPath === 'string') {
        const outputPath = /\.mp4$/i.test(selectedPath) ? selectedPath : `${selectedPath}.mp4`;
        setExportPath(outputPath);
        setExportError(null);
        setExportResult(null);
        setExportProgress(0);
      }
    } catch (cause) {
      setExportError(errorMessage(cause, exportText('pathFailed')));
    }
  };

  const startExport = async () => {
    if (!project || !session || !exportPath || exportRequestRef.current || closingRef.current || activeMediaOperation.current) return;
    if (!exportDimensionsValid || !exportBitrateValid) return;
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
          if (payload.stage === 'encoding') {
            if (payload.progress === 0) exportTimes.current.encodingStarted = now;
            exportTimes.current.advanced = now;
            setExportProgress(Math.max(0, Math.min(1, payload.progress)));
          }
          setExportPhase(payload.stage);
        }
      });
      await prepareTimelineExport(requestId);
      request.registered = true;
      if (request.cancelling) {
        try {
          await cancelTimelineExport(request.id);
        } catch (cause) {
          request.cancelling = false;
          setExportPhase('preparing');
          setExportError(errorMessage(cause, exportText('cancelFailed')));
        }
      }
      const result = await exportTimelineMp4(
        project, session.path, exportPath, requestId, exportEncoder,
        exportDimensions.width, exportDimensions.height, exportQuality, customVideoBitrate,
        {
          frameRate: exportCadence || undefined,
          audioEnabled: exportAudioEnabled,
          audioBitrateKbps: exportAudioEnabled ? exportAudioBitrate : undefined,
          audioSampleRate: exportAudioEnabled ? exportAudioRate : undefined,
        },
      );
      setExportProgress(1);
      setExportError(null);
      setExportPhase('idle');
      setExportResult(result);
    } catch (cause) {
      if (request.registered) await cancelTimelineExport(request.id, true).catch(() => undefined);
      const message = errorMessage(cause, exportText('exportError'));
      if (message === 'EXPORT_CANCELLED') {
        setExportError(null);
        setExportPhase('cancelled');
      } else {
        setExportPhase('idle');
        setExportError(message);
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
    setExportPhase('cancelling');
    if (!request.registered) return;
    try {
      await cancelTimelineExport(request.id);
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
    if (exporting) return;
    setShowExportDialog(false);
  };
  useEffect(() => {
    if (!showExportDialog || exporting) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowExportDialog(false);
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
  const editorMenus: Record<EditorMenuId, { label: string; items: EditorMenuItem[] }> = {
    file: { label: ui('fileMenu'), items: [
      { label: ui('newProjectMenu'), disabled: loading || importing, onSelect: openNewProject },
      { label: ui('openMenu'), disabled: loading || importing, onSelect: handleOpenProjectFromMenu },
      { separator: true, label: '' },
      { label: session ? ui('save') : ui('saveAsProject'), shortcut: 'Ctrl + S', disabled: !project || loading || importing, onSelect: () => void handleSave() },
      { label: ui('saveAs'), disabled: !project || loading || importing, onSelect: () => void handleSaveAs() },
      { separator: true, label: '' },
      { label: exportText('menu'), disabled: !project || loading || importing || exporting, onSelect: openExportDialog },
      { separator: true, label: '' },
      { label: session ? ui('closeProject') : ui('returnHome'), disabled: !project || loading || importing, onSelect: handleClose },
    ] },
    edit: { label: ui('editMenu'), items: [
      { label: ui('undo'), shortcut: 'Ctrl + Z', disabled: !timelineCanEdit || !timelineCommandState.canUndo, onSelect: () => projectTimelineRef.current?.undo() },
      { label: ui('redo'), shortcut: 'Ctrl + Y / Ctrl + Maj + Z', disabled: !timelineCanEdit || !timelineCommandState.canRedo, onSelect: () => projectTimelineRef.current?.redo() },
      { separator: true, label: '' },
      { label: ui('cut'), shortcut: 'Ctrl + X', disabled: !timelineCanEdit || !timelineCommandState.hasSelection, onSelect: () => projectTimelineRef.current?.cut() },
      { label: ui('copy'), shortcut: 'Ctrl + C', disabled: !timelineCanEdit || !timelineCommandState.hasSelection, onSelect: () => projectTimelineRef.current?.copy() },
      { label: ui('paste'), shortcut: 'Ctrl + V', disabled: !timelineCanEdit || !timelineCommandState.hasClipboard, onSelect: () => projectTimelineRef.current?.paste() },
      { separator: true, label: '' },
      { label: ui('delete'), shortcut: ui('deleteKeys'), disabled: !timelineCanEdit || !timelineCommandState.hasSelection, onSelect: () => projectTimelineRef.current?.remove() },
      { label: ui('selectAll'), shortcut: 'Ctrl + A', disabled: !timelineCanEdit || !timelineCommandState.clipCount, onSelect: () => projectTimelineRef.current?.selectAll() },
    ] },
    clip: { label: 'Clip', items: [
      { label: ui('splitAtPlayhead'), shortcut: 'Ctrl + B', disabled: !timelineCanEdit || !timelineCommandState.canSplitAtPlayhead, onSelect: () => projectTimelineRef.current?.splitAtPlayhead() },
      { separator: true, label: '' },
      { label: timelineCommandState.exchangeMode ? ui('disableSwap') : ui('enableSwap'), shortcut: 'E', disabled: !timelineCanEdit, onSelect: () => projectTimelineRef.current?.toggleExchange() },
      { label: ui('duplicate'), shortcut: 'Ctrl + D', disabled: !timelineCanEdit || !timelineCommandState.hasSelection, onSelect: () => projectTimelineRef.current?.duplicate() },
      { separator: true, label: '' },
      { label: ui('addToTimeline'), disabled: !timelineCanEdit || !selectedMedia || selectedMedia.missing, onSelect: handleAddSelectedMediaToTimeline },
      { label: ui('showSourceMedia'), disabled: !projectTimelineRef.current?.getSelectedMedia(), onSelect: () => { projectTimelineRef.current?.revealSelectedMedia(); } },
    ] },
    view: { label: ui('viewMenu'), items: [
      { label: ui('montageMonitor'), disabled: !project, onSelect: () => setPreviewModeSafely('montage') },
      { label: ui('mediaMonitor'), disabled: !selectedMedia || selectedMedia.missing, onSelect: () => { if (selectedMedia) void handleSelectMedia(selectedMedia); } },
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
  const menuIds: EditorMenuId[] = ['file', 'edit', 'clip', 'view', 'help'];
  const saveStatus = saveError
    ? { label: ui('saveError'), className: 'save-error', title: presentOperationError(saveError, ui('saveFailed'), locale).summary }
    : activeMediaOperation.current === 'save'
      ? { label: ui('saving'), className: 'saving', title: ui('savingProject') }
      : !session
        ? { label: ui('unsavedSession'), className: 'unsaved', title: ui('sessionWithoutFile') }
        : hasUnsavedChanges
          ? { label: ui('unsavedChanges'), className: 'unsaved', title: ui('projectUnsaved') }
          : { label: ui('saved'), className: 'saved', title: ui('projectSaved') };

  useEffect(() => {
    if (!showKeyboardShortcuts) return;
    const focusFrame = requestAnimationFrame(() => shortcutsSearchRef.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setShowKeyboardShortcuts(false);
        shortcutsHelpTriggerRef.current?.focus();
        return;
      }
      if (event.key !== 'Tab') return;
      const root = event.currentTarget instanceof Document ? event.currentTarget : document;
      const focusable = Array.from(root.querySelectorAll<HTMLElement>(
        '.editor-shortcuts-dialog button:not(:disabled), .editor-shortcuts-dialog input:not(:disabled)'
      ));
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', onKeyDown, true);
      shortcutsHelpTriggerRef.current?.focus();
    };
  }, [showKeyboardShortcuts]);

  const projectDisplayName = project && !session && project.name === FREE_SESSION_NAME ? ui('freeSession') : project?.name;
  const filteredShortcuts = filterEditorShortcuts(keyboardShortcutSearch, locale);
  const shortcutCategories = [...new Set(editorShortcuts(locale).map((shortcut) => shortcut.category))];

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
            <span className="editor-brand-name"><img src={amvMascotLogo} alt="" /> AMV STUDIO AI</span>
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
            {recoveryStatus === 'error' && <span className="editor-recovery-status error" role="status" title={recoveryError ? presentOperationError(recoveryError, ui('recoveryUnavailable'), locale).summary : undefined}>{ui('recoveryStatusUnavailable')}</span>}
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
                {menu.items.map((item, index) => item.separator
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
            onClick={() => { setOpenEditorMenu(null); setKeyboardShortcutSearch(''); setShowKeyboardShortcuts(true); }}
            aria-label={ui('keyboardShortcuts')}
            title={ui('keyboardShortcuts')}
          ><span aria-hidden="true">⌨</span></button>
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

        <AnalysisTaskIndicator onNavigate={navigateEditorWorkspace} />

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

      {error && <div className="editor-save-error" role="alert"><OperationErrorContent error={error} fallback={ui('unexpectedError')} /></div>}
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
                title={ui('importMedia')}
              >
                {importing ? '…' : '+'}
              </button>
            </div>

            <div className="media-library">
              <div className="media-library-toolbar">
                <span className="media-library-count">{visibleMedia.length} / {media.length}</span>
                <div className="media-view-toggle" role="group" aria-label={ui('libraryView')}>
                  <button
                    type="button"
                    className={mediaView === 'grid' ? 'media-view-active' : ''}
                    aria-pressed={mediaView === 'grid'}
                    onClick={() => setMediaView('grid')}
                    title={ui('gridView')}
                  >
                    ▦
                  </button>
                  <button
                    type="button"
                    className={mediaView === 'list' ? 'media-view-active' : ''}
                    aria-pressed={mediaView === 'list'}
                    onClick={() => setMediaView('list')}
                    title={ui('listView')}
                  >
                    ☰
                  </button>
                </div>
                <span className="media-library-counts" title={ui('mediaCounts')}>
                  {mediaCount('videoOne', 'videoOther', mediaCounts.video)} · {mediaCount('audioOne', 'audioOther', mediaCounts.audio)} · {mediaCount('imageOne', 'imageOther', mediaCounts.image)}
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
                  <span>{selectedLibraryMediaIds.length ? ui('selectedMediaTotal', { value: selectedLibraryMediaIds.length }) : ui('organize')}</span>
                  <select
                    value=""
                    disabled={selectedLibraryMediaIds.length === 0}
                    onChange={(event) => moveSelectedMediaToFolder(event.currentTarget.value === '__root__' ? '' : event.currentTarget.value)}
                    aria-label={ui('moveSelection')}
                  >
                    <option value="" disabled>{ui('moveTo')}</option>
                    <option value="__root__">{ui('projectMedia')}</option>
                    {mediaFolders.map((folder) => <option key={folder} value={folder}>{folder}</option>)}
                  </select>
                </label>
                {selectedLibraryMediaIds.length > 0 && <button type="button" className="media-remove-selected" onClick={handleRemoveSelectedMedia} disabled={loading || importing}>
                  {ui('remove')}{' '}{selectedLibraryMediaIds.length}
                </button>}
              </div>

              {importError && (
                <div className="media-import-error" role="alert">
                  <OperationErrorContent error={importError} fallback={ui('importFailed')} />
                </div>
              )}

              {media.length === 0 ? (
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
                        <span>{group.name}</span>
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
                        checked={selectedLibraryMediaIds.includes(item.id)}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => event.stopPropagation()}
                        onChange={(event) => toggleLibraryMediaSelection(item.id, event.currentTarget.checked)}
                        title={ui('selectForOrganization')}
                      />
                      <button
                        type="button"
                        className={mediaView === 'grid' ? 'media-item-select media-card-select' : 'media-item-info media-item-select'}
                        aria-pressed={item.id === selectedMediaId}
                        onClick={() => { if (suppressMediaClickRef.current) return; setTimelineSourceMediaId(null); void handleSelectMedia(item); }}
                        onKeyDown={(event) => {
                          if ((event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))
                            || item.media_type !== 'video' || item.missing) return;
                          event.preventDefault();
                          const bounds = event.currentTarget.getBoundingClientRect();
                          openMediaProxyContextMenu(item, bounds.left, bounds.bottom + 4, event.currentTarget);
                        }}
                        title={item.media_type === 'video' ? ui('showInPreview') : ui('selectItem', { value: item.media_type === 'audio' ? ui('thisAudio') : ui('thisImage') })}
                      >
                        {mediaView === 'grid' && (
                          <MediaThumbnail media={item} projectPath={session?.path ?? null} view="grid" />
                        )}
                        {mediaView === 'list' && (
                          <MediaThumbnail media={item} projectPath={session?.path ?? null} view="list" />
                        )}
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
            onPointerDown={startVerticalResize}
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

          <section className="editor-preview">
            <div className="panel-heading">
              <div className="preview-mode-switch" role="group" aria-label={ui('monitorMode')}>
                <button type="button" className={previewMode === 'montage' ? 'active' : ''} aria-pressed={previewMode === 'montage'} onClick={() => setPreviewModeSafely('montage')}>{ui('montage')}</button>
                <button type="button" className={previewMode === 'media' ? 'active' : ''} aria-pressed={previewMode === 'media'} onClick={() => setPreviewModeSafely('media')}>{ui('media')}</button>
              </div>
              <span className="preview-resolution">{previewMode === 'montage' ? project?.resolution ?? ui('montage') : previewHeaderInfo}</span>
            </div>

            <div className="preview-screen" ref={previewScreenRef}>
              <div
                className={`preview-frame ${previewMode === 'montage' ? 'montage-preview-frame' : ''} ${previewMode === 'media' && previewNavigation.scale > 1 ? 'preview-frame-zoomed' : ''} ${previewMode === 'media' && previewPanning ? 'preview-frame-panning' : ''}`}
                ref={previewFrameRef}
                style={{
                  aspectRatio: `${previewAspectRatio.width} / ${previewAspectRatio.height}`,
                }}
              >
                {previewMode === 'montage' ? (
                  project ? <MontageMonitor
                    key={`${project.id}:${session?.session_id ?? ''}`}
                    project={project}
                    projectPath={session?.path}
                    timeClock={montageMonitorClock}
                    playing={montagePlaying && !montageScrubbing}
                    seekRevision={montageSeekRevision}
                    volume={previewAudio.volume}
                    playbackRate={previewRate}
                    muted={previewAudio.muted}
                    onPlaybackReady={handleMontagePlaybackReady}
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
                    onClick={() => setPreviewNavigation(fitPreviewNavigation())}
                    title={ui('fitImageToPreview')}
                    aria-label={ui('fitImage')}
                  >
                    {ui('fit')}
                  </button>
                  <span aria-live="polite">{percent(previewNavigation.scale)}</span>
                  <button
                    type="button"
                    onClick={() => setPreviewNavigation(resetPreviewNavigation())}
                    title={ui('resetFraming')}
                    aria-label={ui('resetFraming')}
                  >
                    ↺
                  </button>
                </div>
              )}
            </div>

            <div className="preview-controls">
              <span className="preview-time" aria-label={ui('currentTime')}>
                {formatPreviewTime(transportTime)}
              </span>
              <button
                type="button"
                onClick={() => stepTransportFrame(-1)}
                disabled={!transportPlayable || transportFrameDuration === null}
                title={transportFrameDuration === null ? ui('frameRateUnavailable') : ui('previousFrameHint')}
                aria-label={ui('previousFrame')}
                aria-keyshortcuts="ArrowLeft"
              >
                |◀
              </button>
              <button
                type="button"
                onClick={() => navigateTransportCut(-1)}
                disabled={!transportPlayable}
                title={previewMode === 'montage' ? ui('previousCutHint') : ui('backFiveSecondsHint')}
                aria-label={previewMode === 'montage' ? ui('previousCut') : ui('backFiveSeconds')}
              >
                {previewMode === 'montage' ? '⏮' : `−${seconds(5)}`}
              </button>
              <button
                type="button"
                onClick={toggleTransportPlayback}
                disabled={!transportPlayable}
                title={transportPlaying ? ui('pauseHint') : ui('playHint')}
                aria-label={transportPlaying ? ui('pause') : ui('play')}
                aria-keyshortcuts="Space K"
              >
                {transportPlaying ? 'Ⅱ' : '▶'}
              </button>
              <button
                type="button"
                onClick={() => navigateTransportCut(1)}
                disabled={!transportPlayable}
                title={previewMode === 'montage' ? ui('nextCut') : ui('forwardFiveSecondsHint')}
                aria-label={previewMode === 'montage' ? ui('nextCut') : ui('forwardFiveSeconds')}
              >
                {previewMode === 'montage' ? '⏭' : `+${seconds(5)}`}
              </button>
              <button
                type="button"
                onClick={() => stepTransportFrame(1)}
                disabled={!transportPlayable || transportFrameDuration === null}
                title={transportFrameDuration === null ? ui('frameRateUnavailable') : ui('nextFrameHint')}
                aria-label={ui('nextFrame')}
                aria-keyshortcuts="ArrowRight"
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
          onPointerDown={startHorizontalResize}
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
              setTimelineHeight((current) => current === boundedHeight ? current : boundedHeight);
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
          {project && <ProjectTimeline
            key={project.id}
            project={project}
            projectPath={session?.path ?? undefined}
            controlsRef={projectTimelineRef}
            onProjectChanged={onProjectChanged}
            onSelectMedia={(item) => { setTimelineSourceMediaId(item.id); if (!(previewMode === 'montage' ? montagePlaying : previewPlaying)) void handleSelectMedia(item); }}
            onSelectClip={handleTimelineClipSelected}
            canEdit={canEditTimeline}
            disabled={!canEditTimeline()}
            onAddTrack={(kind) => canEditTimeline() ? createTimelineTrack(project, kind) : undefined}
            workspaceMode={timelineLayoutMode}
            onWorkspaceModeChange={changeTimelineLayoutMode}
            onPlayheadChange={seekMontageTo}
            onScrubbingChange={handleTimelineScrubbingChange}
            transportPlaying={previewMode === 'montage' ? montagePlaying : previewPlaying}
          />}
        </section>
      </div>

      {montageAgentVisible && <div className="amv-agent-dock" ref={setMontageAgentHost} />}
      </div>
      {workspaceSession && project && <AnalysisWorkspace key={project.id}
        mode={analysisMode} sessionId={workspaceSession.session_id} projectPath={session?.path} media={media} fps={project.fps}
        mediaDependencies={mediaDependencies}
        direction={project.studio_direction} onDirection={(direction) => {
          const current = analysisContext.current;
          if (current.project && current.session?.session_id === workspaceSession.session_id) {
            onProjectChanged({ ...current.project, studio_direction: direction });
          }
        }}
        onSave={handleSave}
        onNavigate={navigateEditorWorkspace} onInsert={insertAnalyzedShot} onApply={applyAutomaticMontage}
        project={project} agentOpen={agentOpen} montageAgentHost={montageAgentHost} agentSelectedClip={agentSelectedClip} onAgentOpen={setAgentOpen}
        onAgentLocate={(clip, time) => {
          projectTimelineRef.current?.revealClip(clip, time);
          setPreviewModeSafely('montage');
          seekMontageTo(time);
        }}
        onAgentTimeline={(base, next) => {
          const current = analysisContext.current;
          const timeline = projectTimelineRef.current;
          if (!timeline || !current.project || current.session?.session_id !== workspaceSession.session_id) return false;
          return publishMontageAgentEdit(base, next, current.project, timeline.commitExternalChange);
        }}
        settingsOpen={Boolean(showApplicationSettings)} onOpenCutsSettings={() => setShowApplicationSettings('cuts')} />}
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
            <button type="button" onClick={closeExportDialog} disabled={exporting} aria-label={exportText('close')} title={exportText('close')} autoFocus>×</button>
          </header>
          <div className="editor-export-content">
            <div className="editor-export-settings">
              <div><span>{exportText('resolution')}</span><strong>{exportDimensionsValid ? exportText('dimensions', exportDimensions) : '—'}</strong></div>
              <div><span>{exportText('frameRate')}</span><strong>{selectedCadence ? exportText('fps', { rate: exportLanguage.preciseNumber(selectedCadence) }) : '—'}</strong></div>
              <div><span>{exportText('format')}</span><strong>{exportAudioEnabled ? 'MP4 · H.264 + AAC' : 'MP4 · H.264'}</strong></div>
            </div>
            <label className="editor-export-label" htmlFor="export-resolution">{exportText('outputResolution')}</label>
            <select id="export-resolution" value={exportResolution} disabled={exporting} onChange={(event) => setExportResolution(event.target.value)}>
              <option value="project">{exportText('useProjectResolution')}</option>
              {['480p', '720p', '1080p', '1440p', '2160p', '4320p'].map((value) => <option key={value} value={value}>{value === '2160p' ? '2160p (4K)' : value === '4320p' ? '4320p (8K)' : value}</option>)}
              <option value="custom">{exportText('customResolution')}</option>
            </select>
            {exportResolution === 'custom' && <div className="editor-export-path-row"><input aria-label={exportText('width')} type="number" min="2" max="8192" step="2" value={exportWidth} disabled={exporting} onChange={(event) => setExportWidth(event.target.value)} /><input aria-label={exportText('height')} type="number" min="2" max="8192" step="2" value={exportHeight} disabled={exporting} onChange={(event) => setExportHeight(event.target.value)} /></div>}
            {!exportDimensionsValid && <p className="editor-export-error" role="alert">{exportText('invalidDimensions')}</p>}
            <div className="editor-export-video-settings">
              <label className="editor-export-label">{exportText('outputFrameRate')}
                <select value={exportCadence} disabled={exporting} onChange={(event) => setExportCadence(event.target.value)}>
                  <option value="">{exportText('useProjectFrameRate')}</option>
                  {EXPORT_CADENCES.map(([value, rate]) => <option key={value} value={value}>{exportText('fps', { rate: exportLanguage.preciseNumber(rate) })}</option>)}
                </select>
              </label>
              <label className="editor-export-label">{exportText('quality')}
                <select value={exportQuality} disabled={exporting} onChange={(event) => setExportQuality(event.target.value as ExportVideoQuality)}>
                  {(['low', 'standard', 'high', 'maximum'] as const).map((quality) => <option key={quality} value={quality}>{exportText(quality)}</option>)}
                </select>
              </label>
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
            {exportQuality === 'maximum' && <p className="editor-export-note">{exportText('maximumNote')}</p>}
            <div className="editor-export-video-settings">
              <label className="editor-export-label">{exportText('audio')}
                <select value={exportAudioEnabled ? 'aac' : 'none'} disabled={exporting} onChange={(event) => setExportAudioEnabled(event.target.value === 'aac')}>
                  <option value="aac">AAC</option>
                  <option value="none">{exportText('noAudio')}</option>
                </select>
              </label>
              {exportAudioEnabled && <>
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
              </>}
            </div>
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
            {!session && <p className="editor-export-error" role="alert">{exportText('saveProjectFirst')}</p>}
            <label className="editor-export-label" htmlFor="editor-export-path">{exportText('outputPath')}</label>
            <div className="editor-export-path-row">
              <input id="editor-export-path" readOnly value={exportPath ?? ''} title={exportPath ?? undefined} placeholder={exportText('noPath')} />
              <button type="button" onClick={() => void chooseExportPath()} disabled={!session || exporting}>{exportText('browse')}</button>
            </div>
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
            {exportResult && <div className="editor-export-success" role="status">
              <strong>{exportText('success')}</strong>
              <span>{exportText('dimensions', { width: exportResult.width, height: exportResult.height })} · {exportText('fps', {
                rate: exportLanguage.preciseNumber(exportResult.fpsNumerator / exportResult.fpsDenominator),
              })} · {formatMediaDuration(ui, exportResult.durationSeconds)}</span>
              <span>{exportText('encoderUsed', { encoder: exportResult.encoderUsed })}</span>
              {exportResult.fallbackReason && <details className="editor-export-diagnostics">
                <summary>{exportText('cpuFallback')}</summary><pre>{exportResult.fallbackReason}</pre>
              </details>}
              <span className="editor-export-result-path" title={exportResult.outputPath}>{exportResult.outputPath}</span>
            </div>}
          </div>
          <footer className="editor-export-actions">
            {exporting
              ? <button type="button" onClick={() => void requestCancelExport()} disabled={exportPhase === 'cancelling'}>{exportText('cancel')}</button>
              : <button type="button" onClick={closeExportDialog}>{exportText('close')}</button>}
            <button type="button" className="primary" onClick={() => void startExport()} disabled={!project || !session || !exportPath || !exportDimensionsValid || !exportBitrateValid || exporting || Boolean(exportResult)}>
              {exportText(exporting ? 'exporting' : 'start')}
            </button>
          </footer>
        </section>
      </div>}

      {showKeyboardShortcuts && <div className="editor-modal-backdrop" onMouseDown={(event) => {
        if (event.target === event.currentTarget) setShowKeyboardShortcuts(false);
      }}>
        <section className="editor-shortcuts-dialog" role="dialog" aria-modal="true" aria-labelledby="editor-shortcuts-title">
          <header className="editor-dialog-heading">
            <div><span>AMV STUDIO AI</span><h2 id="editor-shortcuts-title">{ui('keyboardShortcuts')}</h2></div>
            <button type="button" onClick={() => setShowKeyboardShortcuts(false)} aria-label={ui('closeShortcuts')} title={ui('close')}>×</button>
          </header>
          <label className="editor-shortcuts-search">
            <span className="sr-only">{ui('shortcutSearchLabel')}</span>
            <span aria-hidden="true">⌕</span>
            <input
              ref={shortcutsSearchRef}
              type="search"
              value={keyboardShortcutSearch}
              onChange={(event) => setKeyboardShortcutSearch(event.target.value)}
              placeholder={ui('shortcutSearch')}
            />
            <kbd>{ui('escapeKey')}</kbd>
          </label>
          <div className="editor-shortcuts-list">
            {shortcutCategories.map((category) => {
              const items = filteredShortcuts.filter((shortcut) => shortcut.category === category);
              if (keyboardShortcutSearch.trim() && !items.length) return null;
              return <section className="editor-shortcut-category" key={category}>
                <h3>{category}</h3>
                {items.length ? items.map((shortcut) => <div className="editor-shortcut-row" key={`${shortcut.command}-${shortcut.keys}`}>
                  <span>{shortcut.command}</span><kbd>{shortcut.keys}</kbd>
                </div>) : <p>{ui('shortcutCategoryEmpty')}</p>}
              </section>;
            })}
            {keyboardShortcutSearch.trim() && filteredShortcuts.length === 0 && <p className="editor-shortcuts-empty">{ui('shortcutSearchEmpty')}</p>}
          </div>
        </section>
      </div>}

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

      {showSettings && (
        <div className="project-setup-backdrop">
          <form className="project-setup" onSubmit={handleCreate}>
            <div className="setup-heading">
              <div>
                <h2>{ui('newProject')}</h2>
                <p>{ui('enterProjectName')}</p>
              </div>

              <button
                type="button"
                onClick={() => setShowSettings(false)}
                disabled={loading || importing}
                aria-label={ui('close')}
              >
                ✕
              </button>
            </div>

            {error && <div className="error" role="alert"><OperationErrorContent error={error} fallback={ui('projectFileFailed')} /></div>}

            <label htmlFor="editor-project-name">
              {ui('projectName')}
            </label>

            <input
              id="editor-project-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={255}
              disabled={loading}
              autoFocus
            />

            <div className="setup-actions">
              <button
                type="button"
                onClick={() => setShowSettings(false)}
                disabled={loading || importing}
              >
                {ui('cancel')}
              </button>

              <button
                type="submit"
                disabled={loading || importing || !name.trim()}
              >
                {loading ? ui('creatingProject') : ui('createProject')}
              </button>
            </div>
          </form>
        </div>
      )}

      {showCloseConfirmation && (
        <div className="project-setup-backdrop">
          <section className="project-close-confirmation" role="alertdialog" aria-modal="true" aria-labelledby="close-project-title">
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
                onClick={() => {
                  pendingNavigationRef.current = null;
                  setShowCloseConfirmation(false);
                }}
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
        </div>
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
          <div className="editor-project-context-path" role="none" title={session.path}>
            <span>{ui('projectPath')}</span>
            <strong>{session.path}</strong>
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
      {showApplicationSettings && (
        <SettingsScreen variant="overlay" initialSection={showApplicationSettings === 'cuts' ? 'cuts' : undefined}
          mediaDependencies={mediaDependencies}
          onBack={() => setShowApplicationSettings(false)} />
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
