import { isIncompleteWav, presentOperationError } from './operationErrorPresentation';
import OperationErrorContent from './OperationErrorContent';
import { LibrosaControls, MediaDependencyControls, useLibrosa, type MediaDependencyState } from './DependencySetup';
import type { InterfaceText } from './interfaceMessages';
import { Component, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ErrorInfo, type MouseEvent, type ReactNode } from 'react';
import {
  allowAudioPreview, allowVideoPreview, analyzeMusic, analyzeVideoShots,
  authorizeDerushSources, relinkDerushSource, setDerushRetired,
  cancelMusicAnalysis, cancelVideoShots, checkBeatThisInstallation, createMediaReferences, errorMessage, removeIndexedSources,
  findRecoveredWaveCopy, listIndexedSources, pickSessionMedia, pickShotFolder, recoverWaveCopy, streamVideoThumbnails,
  cancelSemanticJob, runSemanticJob, semanticModelStatus, visualToolsStatus, wdTaggerStatus,
} from './projectApi';
import type { IndexedVideoSource, MediaReference, MusicAnalysis, ProjectDocument, SemanticMatch, SemanticProgress, ShotAnalysis, ShotProgress, VisualToolsStatus, WdVariant } from './projectApi';
import AgentPanel from './AgentPanel';
import { currentAgentFinding, type AgentFinding } from './agentShotReference';
import type { DraftChange } from './agentDraft';
import { describeAgentDraft } from './agentDraft';
import { agentMessages } from './agentMessages';
import { isAgentBaseCurrent, type AgentBase, type AgentSurface } from './agentWorkspace';
import { agentCompletion, agentFrames, composeSequenceImages, finishAgent, readAgentResources, startAgent, stopAgent,
  type AgentDevice, type AgentUsage } from './localAgentApi';
import { agentIntent, compactAgentHistory, confirmsLatestAgentDraft, runLocalEditingAgent, type AgentCheckpoint,
  type AgentResult, type AgentScene, type AgentTurn } from './localEditingAgent';
import type { SequenceObservation } from './agentSequence';
import { queueTimelineThumbnailTask } from './timelineThumbnailQueue';
import { planAutomaticMontage, type MontagePlan } from './automaticMontage';
import StudioMusicTimeline from './StudioMusicTimeline';
import StudioDirectionPanel from './StudioDirectionPanel';
import SourceExcerpt from './SourceExcerpt';
import { editStudioPlan, numberStudioSections, readStudioDirection, sameStudioCuts, studioPlanIsContiguous, studioSections,
  type CutContent, type StudioDirection, type StudioPlanEdit, type StudioTarget } from './studioDirection';
import { studioMessages } from './studioMessages';
import SemanticSearch from './SemanticSearch';
import { defaultMusicEngine, readStudioMusicEngine } from './studioPreferences';
import { readGlobalDerushState, readStudioProjectState, recordStudioHistory, stepStudioHistory, writeGlobalDerushState, writeStudioProjectState } from './studioProjectState';
import { catalogueSourcesRequiringConsent, indexedAgentSources, toggleStudioSources } from './studioSourceSelection';
import { normalizeMediaPath } from './mediaImport';
import { estimateBatchTime, estimateStageTime, needsContentAnalysis, needsVideoAnalysis, pathsRequiringShotIndex, shotEngine, shotEngineError, shotMethod, shotSensitivities, shotSourceKey, withoutShotSources, type ShotHardware, type ShotMethod } from './shotIndexProgress';
import { batchProgress, dismissAnalysisNotice, getAnalysisNotice, getAnalysisTask, publishAnalysisNotice, setAnalysisTask, subscribeAnalysisNotice, subscribeAnalysisTask } from './analysisTaskStatus';
import './AnalysisWorkspace.css';
import HelpTip from './HelpTip';
import { analysisMessages } from './analysisMessages';
import { useInterfaceLocalizer, useInterfaceText, useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';

export type AnalysisMode = 'shots' | 'automatic';
export type ShotRange = ShotAnalysis['scenes'][number];
const PAGE_SIZE = 8;
const VIDEO_EXTENSIONS = ['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v'];
const EMPTY_SOURCE_SELECTION: readonly string[] = [];
const AUDIO_EXTENSIONS = ['wav', 'mp3', 'flac', 'aac', 'm4a', 'ogg'];
const nameOf = (path: string) => path.split(/[\\/]/).pop() ?? path;
const sourceCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
type IndexedShot = ShotAnalysis & { threshold: number; originalPath: string };

type Job = { requestId?: string; cancelled: boolean; finished?: boolean; cancel?: (id: string) => Promise<boolean> };

async function indexVideoContent(
  ui: InterfaceText,
  source: string,
  sessionId: string,
  job: Job,
  onProgress: (progress: SemanticProgress) => void,
  variant?: WdVariant,
  frameBatch?: string,
) {
  const requestId = crypto.randomUUID();
  job.requestId = requestId;
  job.cancel = cancelSemanticJob;
  try {
    const operation = variant
      ? { kind: 'index_wd' as const, source, variant, frame_batch: frameBatch }
      : { kind: 'index' as const, source, frame_batch: frameBatch };
    const output = await runSemanticJob(requestId, operation, sessionId, (progress) => {
      if (job.requestId === requestId) onProgress(progress);
    });
    if (output.kind !== 'indexed') throw new Error(ui('invalidContentResult'));
    return output;
  } finally {
    if (job.requestId === requestId) job.requestId = undefined;
  }
}

async function requireSemanticModel(ui: InterfaceText) {
  if (!(await semanticModelStatus()).installed) {
    throw new Error(ui('installSemanticToAnalyze'));
  }
}

function semanticStage(ui: InterfaceText, progress?: SemanticProgress | null, tags = false) {
  if (tags && progress?.stage !== 'frames') return progress?.device
    ? ui('wdProgress', { value: progress.device === 'cuda' ? 'CUDA' : 'CPU' }) : ui('wdAnalysis');
  if (!progress) return ui('prepareContentAnalysis');
  if (progress.stage === 'frames') return ui(tags ? 'extractingWdFrames' : 'extractingSiglipFrames');
  return progress.device ? ui('semanticProgress', { value: progress.device === 'cuda' ? 'CUDA' : 'CPU' }) : ui('semanticAnalysis');
}

function AnalysisElapsed({ started }: { started: number }) {
  const { t: ui, duration } = useInterfaceLocalizer();
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(performance.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <small>{ui('elapsedTime')}{' '}{duration(Math.max(0, now - started) / 1000)}</small>;
}

class StudioErrorBoundary extends Component<{ children: ReactNode; onExit: () => void; ui: InterfaceText }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Le Studio IA a rencontré une erreur de rendu.', error, info.componentStack);
  }

  render() {
    if (this.state.failed) {
      return <div className="studio-render-error" role="alert">
        <h3>{this.props.ui('studioRenderFailed')}</h3>
        <p>{this.props.ui('studioRenderRecovery')}</p>
        <div className="analysis-controls">
          <button type="button" onClick={() => this.setState({ failed: false })}>{this.props.ui('retry')}</button>
          <button type="button" onClick={this.props.onExit}>{this.props.ui('returnToMontage')}</button>
        </div>
      </div>;
    }
    return this.props.children;
  }
}

export function AnalysisTaskIndicator({ onNavigate }: { onNavigate?: (mode: AnalysisMode | null) => void }) {
  const ui = useInterfaceText();
  const task = useSyncExternalStore(subscribeAnalysisTask, getAnalysisTask, getAnalysisTask);
  const notice = useSyncExternalStore(subscribeAnalysisNotice, getAnalysisNotice, getAnalysisNotice);
  if (!task && !notice) return null;
  return <div className="analysis-global-status" aria-live="polite">
    {task && <div className="analysis-task-indicator" role="status">
      {task.kind === 'proxy' || !onNavigate ? <div className="analysis-task-label"><span className="analysis-task-dot" aria-hidden="true" />
        {task.label}{task.total ? ui('analysisVideoCount', { completed: task.completed ?? 0, total: task.total }) : ''}</div>
        : <button type="button" title={ui('openActiveAnalysis')}
          onClick={() => onNavigate(task.kind === 'montage' ? null : task.kind === 'shots' ? 'shots' : 'automatic')}>
          <span className="analysis-task-dot" aria-hidden="true" />{task.label}{task.total ? ui('analysisVideoCount', { completed: task.completed ?? 0, total: task.total }) : ''}
        </button>}
      <progress value={task.ratio} max={1} aria-label={ui('taskProgress')} />
      {task.cancel && <button type="button" className="analysis-task-cancel" onClick={task.cancel}>{ui('cancel')}</button>}
    </div>}
    {notice && <div className={`analysis-task-notice is-${notice.state}`} role={notice.state === 'error' ? 'alert' : 'status'}>
      <span className="analysis-notice-dot" aria-hidden="true" />
      <span className="analysis-notice-message">{notice.message}</span>
      {notice.details && <details><summary>{ui('viewDetails')}</summary><pre>{notice.details}</pre></details>}
      <button type="button" className="analysis-notice-close" aria-label={ui('dismissNotice')}
        title={ui('close')} onClick={() => dismissAnalysisNotice(notice.id)}>×</button>
    </div>}
  </div>;
}

function requestCancellation(job: Job, cancel: (id: string) => Promise<boolean>) {
  const id = job.requestId;
  if (!id) return;
  cancel = job.cancel ?? cancel;
  void cancel(id).then((found) => {
    if (!found) window.setTimeout(() => {
      if (job.requestId === id) void cancel(id).catch(() => {});
    }, 100);
  }).catch(() => {});
}

function useAnalysisJob(cancel: (id: string) => Promise<boolean>) {
  const active = useRef<Job | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const stop = () => {
    if (!active.current) return;
    active.current.cancelled = true;
    setCancelling(true);
    requestCancellation(active.current, cancel);
  };
  useEffect(() => () => {
    if (!active.current) return;
    active.current.cancelled = true;
    requestCancellation(active.current, cancel);
  }, [cancel]);
  return {
    busy, cancelling, stop,
    begin() {
      if (active.current) return null;
      const job: Job = { cancelled: false, finished: false };
      active.current = job;
      setBusy(true);
      return job;
    },
    finish() {
      active.current = null;
      setBusy(false);
      setCancelling(false);
    },
  };
}

let catalogueVersion = 0;
const catalogueListeners = new Set<() => void>();
const getCatalogueVersion = () => catalogueVersion;
const subscribeCatalogue = (listener: () => void) => {
  catalogueListeners.add(listener);
  return () => { catalogueListeners.delete(listener); };
};
function refreshCatalogue() {
  catalogueVersion++;
  for (const listener of catalogueListeners) listener();
}

function useIndexCatalogue(sessionId: string, global: boolean, enabled: boolean, settingsOpen: boolean) {
  const ui = useInterfaceText();
  const version = useSyncExternalStore(subscribeCatalogue, getCatalogueVersion, getCatalogueVersion);
  const [shots, setShots] = useState<IndexedShot[]>([]);
  const [library, setLibrary] = useState<IndexedVideoSource[]>([]);
  const [libraryError, setLibraryError] = useState('');
  const [libraryLoaded, setLibraryLoaded] = useState(false);
  const revision = useRef(0);

  useEffect(() => {
    if (!enabled || settingsOpen) return;
    let current = true;
    setLibraryLoaded(false);
    const refresh = async () => {
      try {
        const previous = revision.current;
        const sources = await listIndexedSources(sessionId, global);
        if (!current) return;
        if (previous !== revision.current) {
          void refresh();
        } else {
          setLibrary(sources);
          setLibraryError('');
          setLibraryLoaded(true);
        }
      } catch (cause) {
        if (current) {
          setLibraryError(errorMessage(cause, ui('libraryUnavailable')));
          setLibraryLoaded(true);
        }
      }
    };
    void refresh();
    return () => { current = false; };
  }, [sessionId, global, version, enabled, settingsOpen, ui]);

  const onIndexed = (next: IndexedShot) => {
    revision.current++;
    const key = shotSourceKey(next.source);
    setShots((current) => [...current.filter((entry) => shotSourceKey(entry.source) !== key), next]);
    setLibrary((current) => {
      const previous = current.find((entry) => shotSourceKey(entry.source) === key);
      return [...current.filter((entry) => entry !== previous),
        { source: next.source, threshold: next.threshold, engine: next.engine, count: next.scenes.length,
          semantic_count: next.semantic_count, wd_count: next.scenes.filter(({ content }) => content).length,
          visual_ready: next.visual_ready, status: 'ready', authorized: true, retired: previous?.retired ?? false }];
    });
  };

  const onContentCount = (path: string, count: number, tags = false) => {
    revision.current++;
    const key = shotSourceKey(path);
    setLibrary((current) => current.map((entry) => shotSourceKey(entry.source) === key
      ? { ...entry, [tags ? 'wd_count' : 'semantic_count']: count } : entry));
    if (!tags) setShots((current) => current.map((entry) => shotSourceKey(entry.source) === key
      ? { ...entry, semantic_count: count } : entry));
  };

  const onAuthorized = (sources: string[]) => {
    const paths = new Set(sources.map(shotSourceKey));
    revision.current++;
    setLibrary((current) => current.map((entry) => !entry.authorized && paths.has(shotSourceKey(entry.source))
      ? { ...entry, authorized: true } : entry));
  };

  const onRemoved = (sources: string[]) => {
    const keys = new Set(sources.map(shotSourceKey));
    revision.current++;
    setLibrary((current) => current.filter((entry) => !keys.has(shotSourceKey(entry.source))));
    setShots((current) => current.filter((entry) => !keys.has(shotSourceKey(entry.source))));
  };
  return { shots, library, libraryError, libraryLoaded, onIndexed, onContentCount, onAuthorized, onRemoved };
}

export function DerushWorkspace({ enabled, sessionId, projectSessionId, projectPath, media, mediaDependencies,
  onInsert, onOpenCutsSettings }: {
  enabled: boolean;
  sessionId: string;
  projectSessionId?: string;
  projectPath?: string;
  media: MediaReference[];
  mediaDependencies: MediaDependencyState;
  onInsert?: (source: string, scene: ShotRange) => Promise<void>;
  onOpenCutsSettings: () => void;
}) {
  const ui = useInterfaceText();
  const catalogue = useIndexCatalogue(sessionId, true, enabled, false);
  return <section className="analysis-workspace" hidden={!enabled} role="region" aria-label={ui('shotWorkspace')}>
    <div className="analysis-workspace-content analysis-workspace-content-shots">
      <MediaDependencyControls status={mediaDependencies} onlyIfNeeded />
      {catalogue.libraryError && <AnalysisError message={catalogue.libraryError} />}
      <div><ShotWorkspace enabled={enabled} projectPath={projectPath} sessionId={sessionId} projectSessionId={projectSessionId}
        media={media} libraryLoaded={catalogue.libraryLoaded} onInsert={onInsert} indexed={catalogue.shots}
        library={catalogue.library} onAnalyzed={catalogue.onIndexed} onOpenCutsSettings={onOpenCutsSettings}
        settingsOpen={false} mediaVersion={mediaDependencies.value?.version}
        onLibraryRemoved={catalogue.onRemoved} onLibraryAuthorized={catalogue.onAuthorized}
        onSemanticCount={catalogue.onContentCount} onRefreshLibrary={refreshCatalogue} /></div>
    </div>
  </section>;
}

export default function AnalysisWorkspace({ mode, sessionId, projectPath, mediaDependencies, media, fps, direction, onDirection, onSave, onNavigate, onApply, settingsOpen,
  project, agentOpen, montageAgentHost, agentSelectedClip, onAgentOpen, onAgentTimeline, onAgentLocate }: {
  mode: AnalysisMode | null;
  sessionId: string;
  projectPath?: string;
  mediaDependencies: MediaDependencyState;
  media: MediaReference[];
  fps: number;
  direction?: StudioDirection;
  onDirection: (next: StudioDirection | undefined) => void;
  onSave: (sources: string[]) => Promise<boolean>;
  onNavigate: (mode: AnalysisMode | null) => void;
  onApply: (plan: MontagePlan, signal: AbortSignal, sources: string[]) => Promise<void>;
  settingsOpen: boolean;
  project: ProjectDocument;
  agentOpen: boolean;
  montageAgentHost: HTMLElement | null;
  agentSelectedClip?: string;
  onAgentOpen: (open: boolean) => void;
  onAgentTimeline: (base: ProjectDocument, next: ProjectDocument) => boolean;
  onAgentLocate: (clip: string, seconds: number) => void;
}) {
  const ui = useInterfaceText();
  const { shots, library, libraryLoaded, libraryError, onIndexed, onContentCount, onAuthorized } =
    useIndexCatalogue(sessionId, mode === 'automatic', true, settingsOpen);
  const activeLibrary = useMemo(() => library.filter((entry) =>
    !entry.retired && (mode === 'automatic' || entry.authorized)), [library, mode]);
  const [studioAgentHost, setStudioAgentHost] = useState<HTMLDivElement | null>(null);
  const studioAgentVisible = mode === 'automatic' && agentOpen && !settingsOpen;
  return <section className="analysis-workspace" hidden={!mode} role="region" aria-label={ui('studioWorkspace')}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onNavigate(null); }
    }}>
    <div className={studioAgentVisible ? 'amv-agent-layout amv-agent-layout-open' : 'amv-agent-layout'}>
    <div className="analysis-workspace-content analysis-workspace-content-studio">
      <MediaDependencyControls status={mediaDependencies} onlyIfNeeded />
      {libraryError && <AnalysisError message={libraryError} />}
      <div className="studio-host" hidden={mode !== 'automatic'}><StudioErrorBoundary ui={ui} onExit={() => onNavigate(null)}>
        <AutomaticWorkspace enabled={mode === 'automatic'} shots={shots} fps={fps} media={media} sessionId={sessionId}
          projectPath={projectPath} library={activeLibrary} libraryLoaded={libraryLoaded}
          settingsOpen={settingsOpen} onApply={onApply} onAnalyzed={onIndexed}
          projectDirection={direction} onDirection={onDirection} onSave={onSave} project={project}
          agentOpen={agentOpen} agentSelectedClip={agentSelectedClip} onAgentOpen={onAgentOpen}
          onAgentTimeline={onAgentTimeline} onAgentLocate={onAgentLocate}
          agentHost={mode === 'automatic' ? studioAgentHost : montageAgentHost}
          onSemanticCount={onContentCount} onLibraryAuthorized={onAuthorized} />
      </StudioErrorBoundary>
      </div>
    </div>
    {studioAgentVisible && <div className="amv-agent-dock" ref={setStudioAgentHost} />}
    </div>
  </section>;
}

function ShotWorkspace({ enabled, projectPath, sessionId, projectSessionId, media, libraryLoaded, onInsert, onAnalyzed, indexed, library, onLibraryRemoved, onLibraryAuthorized, onSemanticCount, onRefreshLibrary, onOpenCutsSettings, settingsOpen, mediaVersion }: {
  enabled: boolean; projectPath?: string; sessionId: string; projectSessionId?: string; media: MediaReference[]; libraryLoaded: boolean; onInsert?: (source: string, scene: ShotRange) => Promise<void>;
  mediaVersion?: string | null;
  onAnalyzed: (result: IndexedShot) => void;
  onRefreshLibrary: () => void;
  indexed: IndexedShot[];
  library: IndexedVideoSource[];
  onLibraryRemoved: (sources: string[]) => void;
  onLibraryAuthorized: (sources: string[]) => void;
  onSemanticCount: (source: string, count: number, tags?: boolean) => void;
  onOpenCutsSettings: () => void;
  settingsOpen: boolean;
}) {
  const { t: ui, count: uiCount, duration, number, seconds, percent } = useInterfaceLocalizer();
  const [saved] = useState(() => readGlobalDerushState(projectPath));
  const { locale } = useLocale();
  const { t, count } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const [showRetired, setShowRetired] = useState(false);
  const visibleLibrary = useMemo(() => library.filter((entry) => entry.retired === showRetired), [library, showRetired]);
  const libraryCounts = useMemo(() => {
    let shots = 0;
    let indexed = 0;
    for (const entry of visibleLibrary) {
      shots += entry.count;
      indexed += entry.semantic_count;
    }
    return { shots, indexed };
  }, [visibleLibrary]);
  const [paths, setPaths] = useState<string[]>(saved?.sources ?? []);
  const [batch, setBatch] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [librarySelection, setLibrarySelection] = useState<string[]>([]);
  const selectedLibraryPaths = useMemo(() => new Set(librarySelection), [librarySelection]);
  const [libraryMenu, setLibraryMenu] = useState<{ x: number; y: number; paths: string[] }>();
  const [semanticBusy, setSemanticBusy] = useState(false);
  const [semanticMessage, setSemanticMessage] = useState('');
  const semanticBatch = useRef<Job | null>(null);
  const [threshold, setThreshold] = useState(saved?.threshold ?? 10);
  const [method, setMethod] = useState(() => shotMethod(saved?.engine ?? 'ffmpeg_scdet'));
  const [hardware, setHardware] = useState<ShotHardware>(() => saved?.hardware === 'auto' || saved?.hardware === 'cpu' || saved?.hardware === 'nvidia'
    ? saved.hardware : saved?.engine ? saved.engine.endsWith('_nvdec') ? 'nvidia' : 'cpu' : 'auto');
  const [tools, setTools] = useState<VisualToolsStatus>();
  const [toolsError, setToolsError] = useState('');
  const [customProfile, setCustomProfile] = useState(false);
  const [cutSettingsChanged, setCutSettingsChanged] = useState(false);
  const [detectCuts, setDetectCuts] = useState(true);
  const [enrichVisual, setEnrichVisual] = useState(true);
  const [indexContent, setIndexContent] = useState(false);
  const [indexWd, setIndexWd] = useState(false);
  const engine = shotEngine(method, hardware, tools);
  const engineError = shotEngineError(engine, tools);
  const thresholds = shotSensitivities[method];
  const activePreset = customProfile ? -1 : thresholds.indexOf(threshold);
  const validThreshold = Number.isInteger(threshold) && threshold >= 1 && threshold <= 100;
  const [source, setSource] = useState(saved?.selectedSource ?? indexed[0]?.source ?? '');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<number | null>(saved?.selectedScene ?? null);
  const [openFolders, setOpenFolders] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem('amv-derush-open-folders:global') ?? '[]'); }
    catch { return []; }
  });
  const [thumbs, setThumbs] = useState<Array<string | null>>([]);
  const [progress, setProgress] = useState<{ index: number; data?: ShotProgress; semantic?: SemanticProgress | null; tags?: boolean; restoring?: boolean; eta?: number; device?: string; pass?: { position: number; total: number } }>();
  const [started, setStarted] = useState(0);
  const [batchReading, setBatchReading] = useState<{ completed: number; failed: number; eta?: number }>();
  const [errors, setErrors] = useState<{ source?: string; message: string; fallback: string }[]>([]);
  const [notice, setNotice] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [inserting, setInserting] = useState(false);
  const job = useAnalysisJob(cancelVideoShots);
  const restoreRequested = useRef(false);
  useEffect(() => { writeGlobalDerushState({
    sources: paths, threshold, engine, hardware, selectedSource: source, selectedScene: selected ?? 0,
  }); }, [paths, threshold, engine, hardware, source, selected]);
  useEffect(() => {
    if (!enabled || settingsOpen) return;
    let current = true;
    setToolsError('');
    void visualToolsStatus().then((status) => { if (current) setTools(status); })
      .catch((cause) => { if (current) setToolsError(errorMessage(cause, ui('shotToolsUnavailable'))); });
    return () => { current = false; };
  }, [enabled, settingsOpen, mediaVersion]);
  const projectVideos = media.filter((item) => item.media_type === 'video' && !item.missing
    && /^(?:[a-z]:[\\/]|[\\/])/i.test(item.path)
    && VIDEO_EXTENSIONS.includes(item.path.split('.').pop()?.toLowerCase() ?? ''));
  const result = indexed.find((entry) => entry.source === source);
  const selectedPaths = librarySelection.length ? librarySelection : paths;
  const pathsToIndex = useMemo(() => pathsRequiringShotIndex(selectedPaths, library, threshold, engine, cutSettingsChanged),
    [selectedPaths, library, threshold, engine, cutSettingsChanged]);
  const libraryByKey = useMemo(() => new Map(library.map((entry) => [shotSourceKey(entry.source), entry])), [library]);
  const relinkTarget = libraryMenu?.paths.length === 1 ? libraryMenu.paths[0] : undefined;
  const cutTargets = useMemo(() => new Set(pathsToIndex), [pathsToIndex]);
  const analysisTargets = selectedPaths.filter((path) => {
    const entry = libraryByKey.get(shotSourceKey(path));
    return entry?.status !== 'missing'
      && needsVideoAnalysis(entry, detectCuts && cutTargets.has(path), enrichVisual, indexContent, indexWd);
  });
  const needsCuts = detectCuts && analysisTargets.some((path) => cutTargets.has(path));
  const withoutCuts = !detectCuts ? selectedPaths.filter((path) => libraryByKey.get(shotSourceKey(path))?.status !== 'ready').length : 0;
  const visible = useMemo(() => result?.scenes.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE) ?? [], [result, page]);
  const scene = selected === null ? undefined : result?.scenes[selected];

  useEffect(() => () => {
    const batch = semanticBatch.current;
    if (!batch) return;
    batch.cancelled = true;
    requestCancellation(batch, cancelSemanticJob);
  }, []);

  useEffect(() => {
    if (!libraryMenu) return;
    const dismiss = () => setLibraryMenu(undefined);
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') dismiss(); };
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('keydown', escape);
    };
  }, [libraryMenu]);

  const authorizeLibrarySelection = async (targets: string[]) => {
    const projectPaths = new Set(projectVideos.map(({ path }) => shotSourceKey(path)));
    const registered = [...new Set(targets.flatMap((path) => {
      const key = shotSourceKey(path);
      const entry = libraryByKey.get(key);
      if (entry && entry.status !== 'missing') return [entry.source];
      return projectPaths.has(key) ? [path] : [];
    }))];
    if (!registered.length) return true;
    const approved = await authorizeDerushSources(sessionId, registered, locale, projectSessionId);
    if (approved && registered.some((path) => !libraryByKey.get(shotSourceKey(path))?.authorized)) {
      restoreRequested.current = true;
      onLibraryAuthorized(registered);
    }
    return approved;
  };

  const indexSemanticSources = async (requested: string[]) => {
    if (semanticBatch.current || job.busy) return;
    const ready = [...new Set(requested)].filter((path) => libraryByKey.get(shotSourceKey(path))?.status === 'ready');
    if (!ready.length) {
      setSemanticMessage(ui('noValidSources'));
      return;
    }
    const targets = ready.filter((path) => needsContentAnalysis(libraryByKey.get(shotSourceKey(path))));
    if (!targets.length) {
      setSemanticMessage(t('semanticAlreadyIndexed'));
      return;
    }
    const unavailable = requested.length - ready.length;
    const batch: Job = { cancelled: false };
    semanticBatch.current = batch;
    setSemanticBusy(true);
    setSemanticMessage('');
    const failures: string[] = [];
    let completed = 0;
    try {
      if (!await authorizeLibrarySelection(targets)) batch.cancelled = true;
    } catch (cause) {
      failures.push(presentOperationError(errorMessage(cause, ''), ui('semanticAnalysisFailed'), locale).summary);
      batch.cancelled = true;
    }
    for (const [index, path] of targets.entries()) {
      if (batch.cancelled) break;
      const publishProgress = (progress?: SemanticProgress) => {
        if (batch.cancelled || batch.finished) return;
        setAnalysisTask('semantic-library', {
          kind: 'shots',
          label: `${semanticStage(ui, progress)} · ${nameOf(path)}`,
          completed: index,
          total: targets.length,
          cancel: () => {
            batch.cancelled = true;
            requestCancellation(batch, cancelSemanticJob);
          },
        });
      };
      publishProgress();
      try {
        const authorized = await allowVideoPreview(path, sessionId);
        if (batch.cancelled) break;
        const output = await indexVideoContent(ui, authorized, sessionId, batch, publishProgress);
        completed++;
        onSemanticCount(authorized, output.count);
      } catch (cause) {
        if (!batch.cancelled) failures.push(`${nameOf(path)} — ${errorMessage(cause, ui('semanticAnalysisFailed'))}`);
      }
    }
    const wasCancelled = batch.cancelled && !failures.length;
    batch.finished = true;
    semanticBatch.current = null;
    setSemanticBusy(false);
    setAnalysisTask('semantic-library', null);
    const skipped = unavailable ? ui('skippedSources', { count: unavailable }) : '';
    const message = wasCancelled ? ui('semanticCancelledSummary', { value1: completed, value2: targets.length, value3: skipped })
      : failures.length ? ui('semanticPartialSummary', { value1: completed, value2: targets.length, value3: failures.length, value4: skipped })
        : ui('semanticCompleteSummary', { value1: completed, value2: skipped });
    setSemanticMessage(message);
    if (wasCancelled) publishAnalysisNotice({ state: 'cancelled', message }, 4500);
    else if (failures.length) publishAnalysisNotice({ state: 'error', message, details: failures.join('\n') });
    else publishAnalysisNotice({ state: 'completed', message }, 5000);
  };

  const openLibraryMenu = (event: MouseEvent, targets: string[], folder = false) => {
    event.preventDefault();
    event.stopPropagation();
    const [target] = targets;
    const selectedTargets = folder ? targets.filter((path) => selectedLibraryPaths.has(path))
      : target && selectedLibraryPaths.has(target) ? librarySelection : [];
    setLibraryMenu({ x: Math.max(8, Math.min(event.clientX, window.innerWidth - 250)), y: Math.max(8, Math.min(event.clientY, window.innerHeight - 236)), paths: selectedTargets.length ? selectedTargets : targets });
  };

  const changeLibrarySources = async (targets: string[], action: 'retire' | 'restore' | 'trash') => {
    setLibraryMenu(undefined);
    setChoosing(true);
    try {
      let removed = targets;
      if (action === 'trash') {
        const result = await removeIndexedSources(targets, locale);
        removed = result.removed_sources;
        if (!removed.length) return;
        onLibraryRemoved(removed);
        setSemanticMessage(ui('removedIndexedSummary', { count: result.removed, details: '' }));
      } else {
        await setDerushRetired(targets, action === 'retire');
        setSemanticMessage(ui(action === 'retire' ? 'derushRetiredStatus' : 'derushRestoredStatus'));
      }
      setLibrarySelection((current) => withoutShotSources(current, removed));
      if (action !== 'restore') {
        setPaths((current) => withoutShotSources(current, removed));
        if (!withoutShotSources([source], removed).length) { setSource(''); setSelected(null); }
      }
    } catch (cause) {
      setErrors((current) => [...current, { message: errorMessage(cause, ''), fallback: ui('removeAnalysisFailed') }]);
    } finally {
      setChoosing(false);
      onRefreshLibrary();
    }
  };

  const relinkLibrarySource = async (previous: string) => {
    setLibraryMenu(undefined);
    setChoosing(true);
    try {
      const [replacement] = await pickSessionMedia(sessionId, ui('derushRelink'), ui('videos'), VIDEO_EXTENSIONS, false);
      if (!replacement) return;
      await relinkDerushSource(sessionId, previous, replacement);
      setPaths((current) => current.map((path) => shotSourceKey(path) === shotSourceKey(previous) ? replacement : path));
      setLibrarySelection([]);
      setSemanticMessage(ui('derushRelinkedStatus'));
    } catch (cause) {
      setErrors((current) => [...current, { message: errorMessage(cause, ''), fallback: ui('analysisFailed') }]);
    } finally {
      setChoosing(false);
      onRefreshLibrary();
    }
  };

  useEffect(() => { setThumbs([]); }, [source, visible]);

  useEffect(() => {
    if (!enabled || job.busy || !source || !visible.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      void queueTimelineThumbnailTask(() => streamVideoThumbnails(source,
        visible.map((item) => (item.start_us + (item.end_us - item.start_us) / 2) / 1e6),
        sessionId, (index, path) => setThumbs((images) => {
          if (signal.aborted) return images;
          const next = [...images];
          next[index] = path;
          return next;
        }), signal), () => 1, signal)
        .then((images) => { if (!signal.aborted) setThumbs(images); })
        .catch(() => { if (!signal.aborted) setThumbs((images) => visible.map((_, index) => images[index] ?? null)); });
    }, 120);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [enabled, job.busy, source, visible]);

  const choose = async (folder: boolean) => {
    setChoosing(true);
    try {
      const picked = folder ? await pickShotFolder(ui('pickFolderDialog'), sessionId)
        : await pickSessionMedia(sessionId, ui('pickVideosDialog'), ui('videos'), VIDEO_EXTENSIONS, true);
      if (picked.length) stageSources([...selectedPaths, ...picked]);
    } catch (cause) { setErrors([{ message: errorMessage(cause, ''), fallback: ui('selectionFailed') }]); }
    finally { setChoosing(false); }
  };

  const stageSources = (sources: string[]) => {
    setPaths([...new Map(sources.map((path) => [shotSourceKey(path), path])).values()]);
    setLibrarySelection([]);
  };

  const analyze = async (sources: string[], sensitivity = threshold, libraryOnly = false, startUs?: number, restoreSavedScene = false, force = false, combined = false) => {
    if (semanticBatch.current) return;
    const task = job.begin();
    if (!task) return;
    setErrors([]); setNotice(''); setThumbs([]); setSelected(null); setPage(0);
    setStarted(performance.now());
    setBatch(sources);
    setBatchReading(undefined);
    const failures: string[] = [];
    const estimateBatch = estimateBatchTime();
    type ContentTarget = { path: string; authorized: string; index: number; count: number };
    const wdTargets: ContentTarget[] = [];
    const semanticTargets: ContentTarget[] = [];
    const failedSources = new Set<string>();
    let completed = 0;
    let succeeded = 0;
    let previewSource = source;
    let frameBatch: string | undefined;
    const reportBatch = (eta?: number) => {
      if (!libraryOnly) setBatchReading({ completed: succeeded, failed: failedSources.size, eta });
    };
    const settle = (path: string, eta?: number) => {
      completed++;
      if (!failedSources.has(path)) succeeded++;
      reportBatch(eta);
    };
    const record = (path: string, message: string, fallback: string) => {
      failedSources.add(path);
      failures.push(`${nameOf(path)} — ${message || fallback}`);
      setErrors((current) => [...current, { source: nameOf(path), message, fallback }]);
      reportBatch();
    };
    const recordFailure = (path: string, cause: unknown, fallback: string) => {
      const code = errorMessage(cause, '');
      const message = code === 'wdTooManyShots' || code === 'wdNoFrames' || code === 'wdSourceChanged'
        || code === 'wdCacheFull' || code === 'wdModelMissing' ? ui(code) : code;
      record(path, message, fallback);
    };
    try {
      if (!restoreSavedScene && !await authorizeLibrarySelection(sources)) {
        task.cancelled = true;
        return;
      }
      const needsNewCuts = (path: string) => detectCuts && cutTargets.has(path);
      const needsSemanticPass = combined && indexContent && sources.some((path) => needsNewCuts(path)
        || needsContentAnalysis(libraryByKey.get(shotSourceKey(path))));
      if (needsSemanticPass) await requireSemanticModel(ui);
      let wdVariant: WdVariant | undefined;
      if (combined && indexWd && sources.some((path) => needsVideoAnalysis(
        libraryByKey.get(shotSourceKey(path)), needsNewCuts(path), false, false, true,
      ))) {
        const status = await wdTaggerStatus();
        if (!status.selected || !status.models.some(({ variant, installed }) => variant === status.selected && installed)) {
          throw new Error(ui('wdModelMissing'));
        }
        wdVariant = status.selected;
      }
      for (const [index, path] of sources.entries()) {
        if (task.cancelled) break;
        const videoStarted = performance.now();
        const newCuts = !combined || needsNewCuts(path);
        const previous = !newCuts || libraryOnly ? libraryByKey.get(shotSourceKey(path)) : undefined;
        const pathThreshold = previous?.threshold ?? sensitivity;
        const detector = previous?.engine ?? engine;
        const estimate = estimateStageTime();
        setProgress({ index, restoring: libraryOnly });
        if (!libraryOnly) setAnalysisTask('shots', { kind: 'shots', label: ui('indexingSource', { name: nameOf(path) }), completed, total: sources.length,
          ratio: combined ? undefined : batchProgress(index, undefined, sources.length), cancel: job.stop });
        let contentQueued = false;
        try {
          const authorized = await allowVideoPreview(path, sessionId);
          if (task.cancelled) break;
          let next: ShotAnalysis | undefined;
          if (newCuts || (enrichVisual && !previous?.visual_ready)) {
            task.cancel = cancelVideoShots;
            task.requestId = crypto.randomUUID();
            next = await analyzeVideoShots(authorized, sessionId, task.requestId, (data) => {
              if (task.cancelled || task.finished) return;
              const countingCuts = !data.visual && data.analyzed_us < data.end_us;
              const eta = estimate(data.visual ? 'visual' : 'cuts', data.analyzed_us, data.end_us, performance.now());
              setProgress({ index, data, eta, restoring: libraryOnly,
                device: data.cpu_fallback ? ui('cpuDecodeFallback') : countingCuts
                  ? (detector.endsWith('_nvdec') ? (detector.includes('hybrid') ? ui('cudaAndNvdec') : 'NVDEC') : 'CPU') : undefined });
              if (!libraryOnly) setAnalysisTask('shots', { kind: 'shots', label: `${ui(data.metadata ? 'readingVideoMetadata' : data.visual ? 'motionAnalysis' : 'shotDetection')} · ${nameOf(path)}`,
                completed, total: sources.length, cancel: job.stop,
                ratio: combined || data.visual ? undefined : batchProgress(index, data.end_us > 0 ? data.analyzed_us / data.end_us : undefined, sources.length) });
            }, detector, pathThreshold, libraryOnly, force,
            combined ? { enrich: enrichVisual, existingCuts: !newCuts } : undefined);
            task.requestId = undefined;
            onAnalyzed({ ...next, threshold: pathThreshold, originalPath: path });
            if (task.cancelled) break;
            setThumbs([]);
            setSource(next.source);
            previewSource = next.source;
            const restoredIndex = startUs !== undefined ? Math.max(0, next.scenes.findIndex((scene) => scene.start_us === startUs))
              : restoreSavedScene && path === saved?.selectedSource
                ? Math.min(saved.selectedScene, next.scenes.length - 1) : 0;
            setPage(Math.floor(restoredIndex / PAGE_SIZE));
            setSelected(restoredIndex);
            if (combined && enrichVisual && !next.visual_ready) {
              record(path, next.visual_warning ?? '', ui('visualMetricsUnavailable'));
            }
          }
          const count = next?.scenes.length ?? previous?.count ?? 0;
          const target = { path, authorized, index, count };
          if (wdVariant && (next ? next.scenes.filter(({ content }) => content).length : previous?.wd_count ?? 0) < count) {
            wdTargets.push(target);
            contentQueued = true;
          }
          if (combined && indexContent && (next?.semantic_count ?? previous?.semantic_count ?? 0) < count) {
            semanticTargets.push(target);
            contentQueued = true;
          }
        } catch (cause) {
          if (!task.cancelled) recordFailure(path, cause, ui('analysisFailed'));
        } finally { task.requestId = undefined; }
        if (!task.cancelled && !contentQueued) {
          const eta = !wdVariant && !(combined && indexContent) ? estimateBatch(
            failedSources.has(path) ? NaN : performance.now() - videoStarted, sources.length - index - 1,
          ) : undefined;
          settle(path, eta);
        }
      }

      // Run each model in a pass so workers can be reused within the existing VRAM policy.
      const needsSemantic = new Set(semanticTargets.map(({ path }) => path));
      const needsBoth = new Set(wdTargets.map(({ path }) => path).filter((path) => needsSemantic.has(path)));
      if (needsBoth.size > 0) frameBatch = crypto.randomUUID();
      for (const [targets, variant] of [[wdTargets, wdVariant], [semanticTargets, undefined]] as const) {
        const tags = variant !== undefined;
        for (const [position, { path, authorized, index, count }] of targets.entries()) {
          if (task.cancelled) break;
          const estimate = estimateStageTime();
          const report = (data?: SemanticProgress) => {
            if (task.cancelled || task.finished) return;
            const eta = data ? estimate(data.stage, data.completed, data.total, performance.now()) : undefined;
            setProgress({ index, semantic: data ?? null, tags, eta, pass: { position: position + 1, total: targets.length } });
            setAnalysisTask('shots', { kind: 'shots', label: `${semanticStage(ui, data, tags)} · ${nameOf(path)}`,
              completed, total: sources.length, ratio: batchProgress(completed, undefined, sources.length), cancel: job.stop });
          };
          report();
          try {
            const output = await indexVideoContent(ui, authorized, sessionId, task, report, variant,
              needsBoth.has(path) ? frameBatch : undefined);
            if (task.cancelled) break;
            onSemanticCount(authorized, output.count, tags);
            if (output.count < count) {
              const message = ui(tags ? 'wdIncomplete' : 'usableSemanticShots',
                { value1: nameOf(path), value2: output.count, value3: count });
              failedSources.add(path);
              failures.push(message);
              setErrors((current) => [...current, { message, fallback: message }]);
              reportBatch();
            }
          } catch (cause) {
            if (!task.cancelled) recordFailure(path, cause, ui('analysisFailed'));
          }
          if (!task.cancelled && (!tags || !needsSemantic.has(path))) settle(path);
        }
      }

      const preview = wdTargets.find(({ authorized }) => shotSourceKey(authorized) === shotSourceKey(previewSource));
      if (preview && !task.cancelled) {
        const entry = libraryByKey.get(shotSourceKey(preview.path));
        const reindexed = detectCuts && cutTargets.has(preview.path);
        const previewThreshold = reindexed ? sensitivity : entry?.threshold ?? sensitivity;
        const previewEngine = reindexed ? engine : entry?.engine ?? engine;
        setProgress({ index: preview.index, restoring: true });
        task.requestId = crypto.randomUUID();
        task.cancel = cancelVideoShots;
        const restored = await analyzeVideoShots(preview.authorized, sessionId, task.requestId, () => {},
          previewEngine, previewThreshold, true);
        if (!task.cancelled) onAnalyzed({ ...restored, threshold: previewThreshold, originalPath: preview.path });
      }
    } catch (cause) {
      if (!task.cancelled) {
        const failure = errorMessage(cause, ui('indexingFailed'));
        failures.push(failure);
        setErrors((current) => [...current, { message: failure, fallback: ui('indexingFailed') }]);
      }
    } finally {
      task.requestId = undefined;
      task.finished = true;
      if (frameBatch) {
        await runSemanticJob(crypto.randomUUID(), { kind: 'release_frames', frame_batch: frameBatch }, sessionId)
          .catch(() => undefined);
      }
      setNotice(task.cancelled ? ui('operationInterrupted') : libraryOnly ? ''
        : failures.length ? ui('analysisFinishedWithErrors') : ui('analysisFinished'));
      if (!libraryOnly && sources.length) {
        onRefreshLibrary();
        if (combined && detectCuts && !task.cancelled && !failures.length) setCutSettingsChanged(false);
        if (task.cancelled) {
          publishAnalysisNotice({ state: 'cancelled', message: ui('analysisCancelledSummary', { value1: completed, value2: sources.length }) }, 4500);
        }
        else if (failures.length) publishAnalysisNotice({
          state: 'error',
          message: failedSources.size ? ui('analysisBatchOutcome', { done: succeeded, failed: failedSources.size })
            : ui('analysisPartialSummary', { value: failures.length }),
          details: failures.join('\n'),
        });
        else publishAnalysisNotice({ state: 'completed', message: ui('analysisCompleteSummary', { value: completed }) }, 5000);
      }
      setProgress(undefined);
      if (!libraryOnly) setAnalysisTask('shots', null);
      job.finish();
    }
  };

  useEffect(() => {
    if (!enabled || !library.length || restoreRequested.current) return;
    const ready = library.filter((entry) => entry.status === 'ready' && entry.authorized && !entry.retired);
    const entry = saved?.selectedSource
      ? ready.find((item) => shotSourceKey(item.source) === shotSourceKey(saved.selectedSource))
      : ready[0];
    if (!entry) return;
    restoreRequested.current = true;
    void analyze([entry.source], entry.threshold, true, undefined, true);
  // The first valid index is restored once after the persistent catalogue loads.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, library]);

  const insert = async () => {
    if (!scene || !result || !onInsert) return;
    setInserting(true);
    setNotice('');
    try {
      await onInsert(result.originalPath, scene);
      setNotice(ui('shotInserted'));
    } catch (cause) { setNotice(errorMessage(cause, ui('insertFailed'))); }
    finally { setInserting(false); }
  };
  const pageCount = Math.max(1, Math.ceil((result?.scenes.length ?? 0) / PAGE_SIZE));
  const filesPreview = selectedPaths.slice(0, 8);
  const go = (next: number) => { setThumbs([]); setPage(next); setSelected(null); };
  const selectScene = (index: number) => {
    const nextPage = Math.floor(index / PAGE_SIZE);
    if (nextPage !== page) { setThumbs([]); setPage(nextPage); }
    setSelected(index);
  };

  const sortedFolders = useMemo(() => {
    const folders = new Map<string, IndexedVideoSource[]>();
    const query = filter.trim().toLowerCase();
    for (const entry of visibleLibrary) {
      if (!entry.source.toLowerCase().includes(query)) continue;
      const folder = entry.source.replace(/[\\/][^\\/]*$/, '');
      const group = folders.get(folder);
      if (group) group.push(entry);
      else folders.set(folder, [entry]);
    }
    for (const entries of folders.values()) entries.sort((a, b) => sourceCollator.compare(nameOf(a.source), nameOf(b.source)));
    return [...folders].sort(([a], [b]) => sourceCollator.compare(nameOf(a), nameOf(b)));
  }, [filter, visibleLibrary]);
  const setGroupSelection = (paths: string[], checked: boolean) => setLibrarySelection((current) => toggleStudioSources(current, paths, checked));
  const toggleFolder = (folder: string) => setOpenFolders((current) => {
    const next = current.includes(folder) ? current.filter((item) => item !== folder) : [...current, folder];
    try { localStorage.setItem('amv-derush-open-folders:global', JSON.stringify(next)); } catch { /* Optional UI preference. */ }
    return next;
  });
  return <div className="derush-library">
    <aside aria-label={ui('librarySources')}>
      <h3>{ui('library')}</h3>
      <p>{count('sourceOne', 'sourceOther', visibleLibrary.length)} · {count('shotOne', 'shotOther', libraryCounts.shots)} · {count('indexedShotOne', 'indexedShotOther', libraryCounts.indexed)}</p>
      <label><input type="checkbox" checked={showRetired} onChange={(event) => {
        setShowRetired(event.currentTarget.checked);
        setLibrarySelection([]);
        setLibraryMenu(undefined);
      }} /> {ui('derushShowRetired')}</label>
      {showRetired && !visibleLibrary.length && <p>{ui('derushNoRetired')}</p>}
      <input aria-label={ui('filterSources')} placeholder={ui('searchFolderOrEpisode')}
        value={filter} onChange={(event) => setFilter(event.currentTarget.value)} />
      {!!librarySelection.length && <p className="derush-selection-count" aria-live="polite">{count('selectedSourceOne', 'selectedSourceOther', librarySelection.length)}</p>}
      {sortedFolders.map(([folder, entries]) => {
        const folderSources = entries.map((entry) => entry.source);
        const checked = folderSources.every((path) => selectedLibraryPaths.has(path));
        const mixed = !checked && folderSources.some((path) => selectedLibraryPaths.has(path));
        const expanded = Boolean(filter) || openFolders.includes(folder);
        return <section key={folder} className="derush-source-group" onContextMenu={(event) => openLibraryMenu(event, folderSources, true)}>
          <div className="derush-source-group-header">
            <input type="checkbox" aria-label={ui('selectFolderSources', { value: nameOf(folder) })} checked={checked}
              ref={(element) => { if (element) element.indeterminate = mixed; }}
              onChange={(event) => setGroupSelection(folderSources, event.currentTarget.checked)} />
            <button type="button" className="derush-folder-toggle" aria-expanded={expanded} title={folder}
              disabled={Boolean(filter)}
              onClick={() => toggleFolder(folder)}>{expanded ? '▾' : '▸'} {nameOf(folder) || folder} · {count('sourceOne', 'sourceOther', entries.length)} · {count('shotOne', 'shotOther', entries.reduce((sum, entry) => sum + entry.count, 0))}</button>
            <button type="button" className="derush-source-menu-trigger" aria-label={ui('actionsFor', { value: nameOf(folder) })}
              title={ui('folderActions')} onClick={(event) => openLibraryMenu(event, folderSources, true)}>⋯</button>
          </div>
          {expanded && entries.map((entry) => <div key={entry.source}
            className="derush-source-row" onContextMenu={(event) => openLibraryMenu(event, [entry.source])}>
            <input type="checkbox" aria-label={ui('selectItem', { value: nameOf(entry.source) })} checked={selectedLibraryPaths.has(entry.source)}
              onChange={(event) => setGroupSelection([entry.source], event.currentTarget.checked)} />
            <button type="button" className="derush-source-open" aria-pressed={entry.source === source}
              title={ui('semanticShotsSummary', { value1: entry.source, value2: entry.semantic_count, value3: entry.count })}
              disabled={job.busy || choosing || entry.status !== 'ready' || entry.retired} onClick={() => void analyze([entry.source], entry.threshold, true)}>
              {nameOf(entry.source)} · {entry.status === 'missing' ? ui('sourceMissing') : entry.status === 'stale' ? ui('needsReindex') : `${count('shotOne', 'shotOther', entry.count)} · ${ui('semanticShotCount', { count: entry.semantic_count })}`}
              {entry.status === 'ready' && !!entry.wd_count && ` · ${ui('wdShotCount', { count: entry.wd_count })}`}
            </button>
            <button type="button" className="derush-source-menu-trigger" aria-label={ui('actionsFor', { value: nameOf(entry.source) })}
              title={ui('sourceActions')} onClick={(event) => openLibraryMenu(event, [entry.source])}>⋯</button>
          </div>)}
        </section>;
      })}
      {libraryMenu && <div className="derush-library-context-menu" role="menu" style={{ left: libraryMenu.x, top: libraryMenu.y }}
        onPointerDown={(event) => event.stopPropagation()} onContextMenu={(event) => event.preventDefault()}>
        <p>{count('sourceOne', 'sourceOther', libraryMenu.paths.length)}</p>
        {!showRetired && <>
          <button type="button" role="menuitem" disabled={semanticBusy || job.busy || choosing}
            onClick={() => { const targets = libraryMenu.paths; setLibraryMenu(undefined); void indexSemanticSources(targets); }}>{ui('analyzeWithSiglip')}</button>
          <button type="button" role="menuitem" disabled={job.busy || choosing || Boolean(engineError) || !validThreshold || libraryMenu.paths.every((path) => libraryByKey.get(shotSourceKey(path))?.status === 'missing')}
            onClick={() => { const targets = libraryMenu.paths.filter((path) => libraryByKey.get(shotSourceKey(path))?.status !== 'missing'); setLibraryMenu(undefined); void analyze(targets, threshold, false, undefined, false, true); }}>{ui('reindexCurrentSettings')}</button>
        </>}
        {relinkTarget && libraryByKey.get(shotSourceKey(relinkTarget))?.status === 'missing' &&
          <button type="button" role="menuitem" disabled={job.busy || semanticBusy || choosing}
            onClick={() => void relinkLibrarySource(relinkTarget)}>{ui('derushRelink')}</button>}
        <button type="button" role="menuitem" disabled={job.busy || semanticBusy || choosing}
          onClick={() => void changeLibrarySources(libraryMenu.paths, showRetired ? 'restore' : 'retire')}>{ui(showRetired ? 'derushRestore' : 'derushRetire')}</button>
        <button type="button" role="menuitem" disabled={job.busy || semanticBusy || choosing}
          onClick={() => void changeLibrarySources(libraryMenu.paths, 'trash')}>{ui('derushTrash')}</button>
      </div>}
    </aside>
    <div className="derush-content">
    <SemanticSearch sessionId={sessionId} source={result?.source} startUs={scene?.start_us} disabled={job.busy || choosing}
      indexing={semanticBusy} library={library.filter((entry) => entry.authorized && !entry.retired)} onIndexSources={indexSemanticSources}
      onSelect={(path, startUs) => {
        if (path === source && result) {
          const index = result.scenes.findIndex((item) => item.start_us === startUs);
          if (index >= 0) { selectScene(index); return; }
        }
        const entry = library.find((item) => item.source === path && item.status === 'ready');
        if (entry) void analyze([path], entry.threshold, true, startUs);
      }} />
    {semanticMessage && <p role="status">{semanticMessage}</p>}
    <div className="analysis-controls">
      <button disabled={job.busy || choosing} onClick={() => void choose(false)}>{ui('addVideos')}</button>
      <button disabled={job.busy || choosing} onClick={() => void choose(true)}>{ui('addFolderDialog')}</button>
      {!showRetired && librarySelection.length > 0 && <button type="button" disabled={job.busy || semanticBusy || choosing}
        onClick={() => stageSources(librarySelection)}>
        {ui('useLibrarySelection')}
      </button>}
      {!!projectVideos.length && <button disabled={job.busy || choosing}
        onClick={() => stageSources([...selectedPaths, ...projectVideos.map((item) => item.path)])}>
        {ui('addProjectVideos')}
      </button>}
      <button disabled={job.busy || choosing || !selectedPaths.length} onClick={() => { setPaths([]); setLibrarySelection([]); }}>{ui('clearSelection')}</button>
      <button disabled={job.busy || semanticBusy || choosing || !libraryLoaded || !analysisTargets.length || (needsCuts && (Boolean(engineError) || !validThreshold))}
        title={needsCuts && engineError ? presentOperationError(engineError, ui('shotToolsUnavailable'), locale).summary : undefined}
        onClick={() => void analyze(analysisTargets, threshold, false, undefined, false, false, true)}>{ui('startAnalysis')}</button>
      {job.busy && <button disabled={job.cancelling} onClick={job.stop}>{ui('cancel')}</button>}
    </div>
    <fieldset className="analysis-controls analysis-stage-options" disabled={job.busy || semanticBusy}>
      <legend>{ui('analysisStages')}</legend>
      <label><input type="checkbox" checked={detectCuts} onChange={(event) => setDetectCuts(event.currentTarget.checked)} />{' '}{ui('detectShots')}</label>
      <label><input type="checkbox" checked={enrichVisual} onChange={(event) => setEnrichVisual(event.currentTarget.checked)} />{' '}{ui('motionAndIntensity')}</label>
      <label><input type="checkbox" checked={indexContent} onChange={(event) => setIndexContent(event.currentTarget.checked)} />{' '}{ui('contentSiglip')}</label>
      <label><input type="checkbox" checked={indexWd} onChange={(event) => setIndexWd(event.currentTarget.checked)} />{' '}{ui('contentWd')}</label>
    </fieldset>
    {!job.busy && <p role="status">{count('selectedVideoOne', 'selectedVideoOther', selectedPaths.length)} · {libraryLoaded ? t('queued', { count: analysisTargets.length }) : t('libraryChecking')}
      {withoutCuts > 0 && ui('missingShotIndex', { value: withoutCuts })}</p>}
    {(toolsError || (tools && engineError)) && <div role="status"><OperationErrorContent error={toolsError || engineError || ''} fallback={ui('shotToolsUnavailable')} /> <button onClick={onOpenCutsSettings}>{ui('openCutsSettings')}</button></div>}
    <details>
      <summary title={ui('shotDetectorOverview')}>{ui('advancedSettings')}</summary>
      <div className="analysis-controls">
        <label>{ui('detector')}{' '}<HelpTip text={ui('shotDetectorHelp')}/><select value={method} disabled={job.busy} onChange={(event) => {
          const next = event.currentTarget.value as ShotMethod;
          setCutSettingsChanged(next !== method || cutSettingsChanged);
          setThreshold(shotSensitivities[next][activePreset < 0 ? 1 : activePreset] ?? shotSensitivities[next][1]);
          setCustomProfile(false);
          setMethod(next);
        }}>
          <option value="ffmpeg">FFmpeg</option>
          <option value="advanced">{ui('advancedClassic')}{tools?.visual_error ? ui('moduleRequired') : ''}</option>
          {(tools?.hybrid_supported || method === 'hybrid') && <option value="hybrid">{ui('hybridTransnet')}{tools?.weights_error ? ui('weightsRequired') : ''}</option>}
        </select></label>
        <label>{ui('hardware')}{' '}<HelpTip text={ui('cudaNvdecHelp')}/><select value={method === 'ffmpeg' ? 'cpu' : hardware} disabled={job.busy || method === 'ffmpeg'}
          onChange={(event) => {
            const next = event.currentTarget.value as ShotHardware;
            setCutSettingsChanged(next !== hardware || cutSettingsChanged);
            setHardware(next);
          }}>
          <option value="auto">{ui('automatic')}</option>
          <option value="cpu">CPU</option>
          <option value="nvidia" disabled={!tools || Boolean(tools.nvdec_error) || (method === 'hybrid' && Boolean(tools.cuda_error))}>
            NVIDIA {method === 'hybrid' ? ui('cudaAndNvdec') : 'NVDEC'}
          </option>
        </select></label>
        <label>{ui('profile')}{' '}<HelpTip text={ui('profileHelp')}/><select value={activePreset} disabled={job.busy} onChange={(event) => {
          const value = thresholds[Number(event.currentTarget.value)];
          setCustomProfile(value === undefined);
          if (value !== undefined) {
            setCutSettingsChanged(value !== threshold || cutSettingsChanged);
            setThreshold(value);
          }
        }}>
          <option value={0}>{ui('fastProfile')}</option><option value={1}>{ui('balancedProfile')}</option>
          <option value={2}>{ui('preciseProfile')}</option><option value={3}>Maximum</option><option value={-1}>{ui('customProfile')}</option>
        </select></label>
        <button type="button" onClick={onOpenCutsSettings}>{ui('componentsAndHardware')}</button>
      </div>
      {method !== 'ffmpeg' && !engineError && <p>{ui('selectedHardware')}{' '}{engine.endsWith('_nvdec') ? 'NVIDIA' : 'CPU'}{ui('nvdecChromaHelp')}</p>}
      <label>{ui('cutThreshold')}{' '}<HelpTip text={ui('cutThresholdHelp')}/><input type="number" min={1} max={100} value={threshold} disabled={job.busy}
        onChange={(event) => {
          setCustomProfile(true);
          setCutSettingsChanged(true);
          setThreshold(event.currentTarget.valueAsNumber || 0);
        }} /></label>
      <p>{ui('lowThresholdHelp')}</p>
    </details>
    {!!filesPreview.length && <details>
      <summary>{ui('selectedFiles')}</summary>
      <ul>{filesPreview.map((path) => <li key={path} title={path}>{nameOf(path)}</li>)}</ul>
      {selectedPaths.length > filesPreview.length && <p>{uiCount('moreFilesOne', 'moreFilesOther', selectedPaths.length - filesPreview.length)}</p>}
    </details>}
    {job.busy && <div role="status" aria-busy="true">
      {job.cancelling ? ui('cancelling') : progress?.restoring ? ui('restoringIndex', { value: nameOf(batch[progress.index] ?? '') })
        : progress ? ui('videoProgress', { value1: progress.semantic !== undefined ? semanticStage(ui, progress.semantic, progress.tags) : ui(progress.data?.metadata ? 'readingVideoMetadata' : progress.data?.visual ? 'motionAnalysis' : 'shotDetection'), value2: progress.pass?.position ?? progress.index + 1, value3: progress.pass?.total ?? batch.length, value4: nameOf(batch[progress.index] ?? '') }) : ui('prepareAnalysis')}
      {!progress?.restoring && <div className="analysis-controls">
        {progress?.semantic?.total ? <>
          <progress value={progress.semantic.completed} max={progress.semantic.total} aria-label={ui('stageProgress')} />
          <small>{progress.semantic.completed}/{progress.semantic.total} {progress.semantic.stage === 'frames' || progress.tags ? ui('shotsChecked') : ui('framesAnalyzed')}</small>
        </> : progress?.data && !progress.data.visual && progress.data.end_us > 0
          ? <progress value={progress.data.analyzed_us} max={progress.data.end_us} aria-label={ui('detectionProgress')} />
          : <progress aria-label={ui('analysisInProgress')} />}
        <AnalysisElapsed started={started} />
        {!!batch.length && <small>{ui('analysisBatchOutcome', { done: batchReading?.completed ?? 0, failed: batchReading?.failed ?? 0 })}</small>}
        {!job.cancelling && progress?.device && <small>{progress.device}</small>}
        {!job.cancelling && (progress?.eta !== undefined
          ? <small>{ui('stageTimeRemaining')}{' '}{duration(progress.eta)}</small>
          : batchReading?.eta === undefined && <small>{ui('estimating')}</small>)}
        {!job.cancelling && batchReading?.eta !== undefined &&
          <small>{ui('batchTimeRemaining')}{' '}{duration(batchReading.eta)}</small>}
      </div>}
    </div>}
    {notice && <div role="status"><OperationErrorContent error={notice} fallback={ui('insertFailed')} /></div>}
    {!!errors.length && <ul role="alert">{errors.map(({ source, message, fallback }, index) => <li key={index}>
      {source && <>{source} · </>}<OperationErrorContent error={message} fallback={fallback} />
    </li>)}</ul>}
    {!!indexed.length && <div className="analysis-controls">
      <label>{ui('source')}{' '}<select value={source} onChange={(event) => { setSource(event.currentTarget.value); go(0); }}>
        {indexed.map((entry) => <option key={entry.source} value={entry.source}>{nameOf(entry.source)} · {count('shotOne', 'shotOther', entry.scenes.length)}</option>)}
      </select></label>
      <button onClick={() => go(page - 1)} disabled={page === 0}>{ui('previousPage')}</button>
      <span>{ui('pageCounter', { page: page + 1, total: pageCount })}</span>
      <button onClick={() => go(page + 1)} disabled={page + 1 >= pageCount}>{ui('nextPage')}</button>
    </div>}
    {enabled && scene && <div className="derush-player">
      <SourceExcerpt key={source} source={source} sessionId={sessionId} start={scene.start_us / 1e6} end={scene.end_us / 1e6}
        error={ui('originalFormatUnsupported')} />
      <div className="analysis-controls">
        <button disabled={!selected} onClick={() => selectScene(selected! - 1)}>{ui('previousShot')}</button>
        <span>{ui('range', { start: seconds(scene.start_us / 1_000_000), end: seconds(scene.end_us / 1_000_000) })}</span>
        {scene.visual?.intensity != null && <span title={ui('intensityHelp')}>{ui('intensity')}{' '}{percent(scene.visual.intensity)}</span>}
        {scene.visual?.palette && <span className="derush-palette" title={ui('dominantColorSummary', { value: scene.visual.palette_device === 'cuda' ? 'CUDA' : 'CPU' })}
          aria-label={ui('dominantColors', { value: scene.visual.palette.map(([color]) => color).join(', ') })}>
          {scene.visual.palette.map(([color, share], index) => <span key={index} title={`${color} · ${percent(share)}`} style={{ backgroundColor: color }} />)}
        </span>}
        <button disabled={selected === result!.scenes.length - 1} onClick={() => selectScene(selected! + 1)}>{ui('nextShot')}</button>
        {onInsert && <button disabled={inserting} onClick={() => void insert()}>{ui('addShotToMontage')}</button>}
      </div>
      <input type="range" aria-label={ui('shotInVideo')} min={1} max={result!.scenes.length}
        value={selected! + 1} onChange={(event) => selectScene(event.currentTarget.valueAsNumber - 1)} />
    </div>}
    {result?.visual_warning && <OperationErrorContent error={result.visual_warning} fallback={ui('visualMetricsUnavailable')} />}
    {result && <div className="analysis-shot-grid">
      {visible.map((item, i) => {
        const index = page * PAGE_SIZE + i;
        return <button key={item.start_us} aria-pressed={selected === index} onClick={() => setSelected(index)}>
          {thumbs[i] ? <img alt="" src={thumbs[i]} onError={() => {
            const failed = thumbs[i];
            setThumbs((images) => images[i] === failed
              ? images.map((path, index) => index === i ? null : path) : images);
          }} /> : <span className="analysis-thumbnail-placeholder" aria-hidden={thumbs[i] !== null}>
            {thumbs[i] === null && ui('previewUnavailable')}
          </span>}
          <strong>{ui('shot')}{' '}{number(index + 1)} · {seconds((item.end_us - item.start_us) / 1_000_000)}</strong>
          <span>{seconds((item.start_us) / 1_000_000)} – {seconds((item.end_us) / 1_000_000)}</span>
        </button>;
      })}
    </div>}
    </div>
  </div>;
}

type StudioSnapshot = { plan?: MontagePlan; direction?: StudioDirection };
type StudioRun = 'analyze' | 'generate' | 'apply' | 'completeContent' | 'variant' | 'regenerate' | 'alternatives' | 'swap' | 'rate' | 'save' | 'agent';
type AgentReview = { result: AgentResult; base: AgentBase; turn: number };

function useAgentConversation() {
  const [agentBrief, setAgentBrief] = useState('');
  const [agentTurns, setAgentTurns] = useState<AgentTurn[]>([]);
  const [agentVisibleFrom, setAgentVisibleFrom] = useState(0);
  const [agentScenes, setAgentScenes] = useState<AgentScene[]>([]);
  const [agentError, setAgentError] = useState<string>();
  const [agentReview, setAgentReview] = useState<AgentReview>();
  const [agentCheckpoint, setAgentCheckpoint] = useState<{ base: AgentBase; checkpoint: AgentCheckpoint }>();
  const agentObservations = useRef(new Map<string, SequenceObservation>());
  const agentHistoryScope = useRef<{ base: AgentBase; start: number }>(undefined);
  const agentChat = useRef({ start: 0, contextFrom: 0, notes: '' });
  const [agentUsage, setAgentUsage] = useState<(AgentUsage & { limit: number })>();
  const [agentCompacted, setAgentCompacted] = useState(false);
  return { agentBrief, setAgentBrief, agentTurns, setAgentTurns, agentScenes, setAgentScenes, agentError, setAgentError,
    agentReview, setAgentReview, agentCheckpoint, setAgentCheckpoint, agentObservations, agentHistoryScope,
    agentChat, agentUsage, setAgentUsage, agentCompacted, setAgentCompacted, agentVisibleFrom, setAgentVisibleFrom };
}

function AutomaticWorkspace({ enabled, shots, fps, media, sessionId, projectPath, projectDirection, onDirection, onSave, onApply, onAnalyzed, onSemanticCount, onLibraryAuthorized, library, libraryLoaded, settingsOpen,
  project, agentOpen, agentHost, agentSelectedClip, onAgentOpen, onAgentTimeline, onAgentLocate }: {
  enabled: boolean;
  shots: IndexedShot[]; fps: number; media: MediaReference[];
  sessionId: string; projectPath?: string;
  onApply: (plan: MontagePlan, signal: AbortSignal, sources: string[]) => Promise<void>;
  onAnalyzed: (result: IndexedShot) => void;
  onSemanticCount: (path: string, count: number, tags?: boolean) => void;
  onLibraryAuthorized: (sources: string[]) => void;
  libraryLoaded: boolean;
  library: IndexedVideoSource[];
  settingsOpen: boolean;
  projectDirection?: StudioDirection;
  onDirection: (next: StudioDirection | undefined) => void;
  onSave: (sources: string[]) => Promise<boolean>;
  project: ProjectDocument;
  agentOpen: boolean;
  agentHost: HTMLElement | null;
  agentSelectedClip?: string;
  onAgentOpen: (open: boolean) => void;
  onAgentTimeline: (base: ProjectDocument, next: ProjectDocument) => boolean;
  onAgentLocate: (clip: string, seconds: number) => void;
}) {
  const { t: ui, duration, seconds } = useInterfaceLocalizer();
  const { locale } = useLocale();
  const { t, count } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const { t: studioText } = useMemo(() => createLocalizer(locale, studioMessages), [locale]);
  const { t: agentText, seconds: agentSeconds, count: agentCount } = useMemo(() => createLocalizer(locale, agentMessages), [locale]);
  const montageChat = useAgentConversation();
  const studioChat = useAgentConversation();
  const surface: AgentSurface = enabled ? 'studio' : 'montage';
  const { agentBrief, setAgentBrief, agentTurns, setAgentTurns, agentScenes, setAgentScenes, agentError, setAgentError,
    agentReview, setAgentReview, agentCheckpoint, setAgentCheckpoint, agentObservations, agentHistoryScope,
    agentChat, agentUsage, setAgentUsage, agentCompacted, setAgentCompacted,
    agentVisibleFrom, setAgentVisibleFrom } = enabled ? studioChat : montageChat;
  const [agentWork, setAgentWork] = useState<{ surface: AgentSurface; phase: 'indexing' | 'loading' | 'reasoning' }>();
  const audioMedia = useMemo(() => media.filter((entry) => entry.media_type === 'audio' && !entry.missing), [media]);
  const [saved] = useState(() => projectPath ? readStudioProjectState(projectPath, fps) : undefined);
  const [song, setSong] = useState(saved?.song ?? audioMedia[0]?.path ?? '');
  const [paths, setPaths] = useState<string[]>(project.studio_sources ?? saved?.sources ?? []);
  const [sourceFilter, setSourceFilter] = useState('');
  const [openSourceGroups, setOpenSourceGroups] = useState<string[]>([]);
  const validatedDirection = useMemo(() => readStudioDirection(projectDirection), [projectDirection]);
  const direction = validatedDirection?.music === song ? validatedDirection : {
    music: song, global: song === saved?.song ? (saved.intent ?? '') : '', density: saved?.density ?? 50, sections: {},
    excluded: validatedDirection?.excluded, globalAvoid: validatedDirection?.globalAvoid,
    story: validatedDirection?.story, replacementRates: validatedDirection?.replacementRates,
  };
  const { density, global: intent } = direction;
  const [selectedEngine, setEngine] = useState(saved?.engineAutomatic === true ? undefined : saved?.engine);
  const [analyzedWith, setAnalyzedWith] = useState(saved?.plan ? saved.engine : undefined);
  const librosa = useLibrosa(enabled && !settingsOpen);
  const checkingLibrosa = !librosa.value && librosa.error === undefined;
  const engine = selectedEngine ?? analyzedWith ?? defaultMusicEngine(readStudioMusicEngine(),
    librosa.error !== undefined ? false : librosa.value?.ready);
  const [beatThisAvailable, setBeatThisAvailable] = useState<boolean>();
  const musicEngineReady = engine === 'rust' || (engine === 'beat_this' ? beatThisAvailable === true : librosa.value?.ready === true);
  const [musicError, setMusicError] = useState(false);
  const [analysis, setAnalysis] = useState<{ source: string; result: MusicAnalysis }>();
  const analysisAttempt = useRef<{ song: string; engine: typeof engine }>(undefined);
  const [plan, setPlan] = useState<MontagePlan | undefined>(() => saved?.sources.length === paths.length
    && saved.sources.every((source, index) => source === paths[index]) ? saved.plan : undefined);
  const [selection, setSelection] = useState<StudioTarget>();
  const montageSources = project.studio_sources ?? saved?.sources ?? EMPTY_SOURCE_SELECTION;
  const agentBases: Record<AgentSurface, AgentBase> = {
    montage: { surface: 'montage', project, sources: montageSources, removed: EMPTY_SOURCE_SELECTION },
    studio: { surface: 'studio', project, sources: paths, plan, song, engine, removed: EMPTY_SOURCE_SELECTION },
  };
  const agentBase = agentBases[surface];
  const currentAgentBases = useRef(agentBases);
  currentAgentBases.current = agentBases;
  const [inspector, setInspector] = useState<'videos' | 'direction' | 'shot'>('videos');
  const [seekRequest, setSeekRequest] = useState<{ frame: number; preview?: boolean }>();
  const inspectorBody = useRef<HTMLDivElement>(null);
  const [swapFrom, setSwapFrom] = useState<number>();
  const [alternatives, setAlternatives] = useState<CutContent[]>([]);
  const [audition, setAudition] = useState<CutContent>();
  const [saveNotice, setSaveNotice] = useState(false);
  const [history, setHistory] = useState<{ undo: StudioSnapshot[]; redo: StudioSnapshot[] }>({ undo: [], redo: [] });
  const variant = useRef(0);
  const prepared = useRef<{ paths: string[]; library: IndexedVideoSource[]; sources: ShotAnalysis[]; wide?: boolean;
    scores: Map<string, { scenes: SemanticMatch[]; indexed_sources: number }> }>(null);
  const sections = useMemo(() => analysis ? numberStudioSections(studioSections(analysis.result, fps)) : [], [analysis, fps]);
  const clearChoices = () => { setAlternatives([]); setAudition(undefined); };
  const recordEdit = () => setHistory((state) => recordStudioHistory(state, { plan, direction: projectDirection }));
  const commitPlan = (next: MontagePlan) => { recordEdit(); setPlan(next); clearChoices(); };
  const commitDirection = (next: StudioDirection) => { recordEdit(); onDirection(next); clearChoices(); setSaveNotice(false); };
  const isCurrentAgentBase = (base: AgentBase) => isAgentBaseCurrent(base, currentAgentBases.current[base.surface]);
  const updateAgentTurn = (turn: number, patch: (entry: AgentTurn) => AgentTurn) => {
    setAgentTurns((entries) => entries.map((entry, index) => index === turn ? patch(entry) : entry));
  };
  const publishAgentReview = ({ result, base }: AgentReview) => {
    if (!isCurrentAgentBase(base) || (result.project && !onAgentTimeline(base.project, result.project))) return false;
    if (result.direction || result.plan) {
      recordEdit();
      if (result.direction) onDirection(result.direction);
      if (result.plan) setPlan(result.plan);
      clearChoices();
      setSaveNotice(false);
    }
    return true;
  };
  const stepHistory = (step: 'undo' | 'redo') => {
    const next = stepStudioHistory(history, step, { plan, direction: projectDirection });
    if (!next) return;
    setHistory(next.history);
    setPlan(next.snapshot.plan);
    onDirection(next.snapshot.direction);
    setSaveNotice(false);
    clearChoices();
    setSwapFrom(undefined);
  };
  useEffect(() => {
    setHistory({ undo: [], redo: [] });
    setSelection(undefined);
    setSeekRequest(undefined);
    setSwapFrom(undefined);
    clearChoices();
  }, [song, engine, paths]);
  const [visualWarnings, setVisualWarnings] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<{ label: string; ratio?: number; completed?: number; total?: number; eta?: number; stageDetail?: string; saving?: boolean }>();
  const [started, setStarted] = useState(0);
  const [choosing, setChoosing] = useState(false);
  const [recoveryNotice, setRecoveryNotice] = useState('');
  const [recoveredLabel, setRecoveredLabel] = useState('');
  const active = useRef<{ controller: AbortController; job: Job } | null>(null);
  const selectedSources = useMemo(() => new Set(paths), [paths]);
  const libraryBySource = useMemo(() => new Map(library.map((entry) => [entry.source, entry])), [library]);
  const studioLibraryByKey = useMemo(() => new Map(library.map((entry) => [shotSourceKey(entry.source), entry])), [library]);
  const contentTargets = useMemo(() => paths.filter((path) => needsContentAnalysis(studioLibraryByKey.get(shotSourceKey(path)))), [paths, studioLibraryByKey]);
  useEffect(() => {
    if (!enabled || settingsOpen) return;
    let active = true;
    void checkBeatThisInstallation().then(
      () => { if (active) setBeatThisAvailable(true); },
      () => { if (active) setBeatThisAvailable(false); },
    );
    return () => { active = false; };
  }, [enabled, settingsOpen]);
  useEffect(() => { if (projectPath) writeStudioProjectState(projectPath, {
    song, sources: paths, density, engine, engineAutomatic: selectedEngine === undefined, intent, plan,
    planInputs: plan ? { song, sources: paths, density, engine, fps, intent } : undefined,
  }); }, [projectPath, song, paths, density, engine, selectedEngine, intent, plan, fps]);
  useEffect(() => {
    const kind = agentWork?.surface ?? 'studio';
    setAnalysisTask('studio', progress ? { kind, label: ui(kind === 'montage' ? 'montageProgress' : 'studioProgress', { value: progress.label }), ratio: progress.ratio,
      completed: progress.completed, total: progress.total,
      cancel: progress.saving ? undefined : () => {
        const task = active.current;
        if (!task || task.controller.signal.aborted) return;
        task.controller.abort();
        requestCancellation(task.job, cancelMusicAnalysis);
      } } : null);
  }, [progress, agentWork?.surface, ui]);
  useEffect(() => () => setAnalysisTask('studio', null), []);
  const groups = useMemo(() => {
    const folders = new Map<string, string[]>();
    for (const entry of library) {
      if (entry.status === 'missing') continue;
      const folder = entry.source.replace(/[\\/][^\\/]*$/, '');
      const sources = folders.get(folder);
      if (sources) sources.push(entry.source);
      else folders.set(folder, [entry.source]);
    }
    return new Map([...folders].sort(([a], [b]) => sourceCollator.compare(nameOf(a), nameOf(b)))
      .map(([folder, sources]) => [folder, sources.sort((a, b) => sourceCollator.compare(nameOf(a), nameOf(b)))]));
  }, [library]);
  const toggleSourceGroup = (folder: string) => {
    setOpenSourceGroups((current) => current.includes(folder)
      ? current.filter((item) => item !== folder) : [...current, folder]);
  };
  const matchingGroups = useMemo(() => {
    const query = sourceFilter.trim().toLocaleLowerCase();
    return [...groups].map(([folder, sources]) => [folder, sources.filter((path) =>
      !query || `${folder} ${path}`.toLocaleLowerCase().includes(query))] as const)
      .filter(([, sources]) => sources.length > 0);
  }, [groups, sourceFilter]);
  const toggleGroup = (sources: string[], checked: boolean) => {
    setPaths((current) => toggleStudioSources(current, sources, checked));
    setPlan(undefined);
  };
  const stop = () => {
    const task = active.current;
    if (!task || task.controller.signal.aborted) return;
    task.controller.abort();
    requestCancellation(task.job, cancelMusicAnalysis);
  };
  useEffect(() => stop, []);
  const addSources = (sources: string[]) => {
    setPaths((current) => [...new Set([...current, ...sources])]);
    setPlan(undefined);
  };
  const selectSong = (next: string) => {
    analysisAttempt.current = undefined;
    setAnalyzedWith(undefined);
    setSong(next);
    setAnalysis(undefined);
    setPlan(undefined);
    setRecoveryNotice('');
    setRecoveredLabel('');
  };
  const choose = async (kind: 'audio' | 'video' | 'folder') => {
    setChoosing(true);
    setError('');
    setMusicError(kind === 'audio');
    try {
      if (kind === 'folder') { addSources(await pickShotFolder(ui('pickFolderDialog'), sessionId)); return; }
      const picked = await pickSessionMedia(sessionId, ui(kind === 'audio' ? 'pickAudioDialog' : 'pickVideosDialog'),
        kind === 'audio' ? 'Audio' : ui('videos'), kind === 'audio' ? AUDIO_EXTENSIONS : VIDEO_EXTENSIONS, kind === 'video');
      if (kind === 'audio' && picked[0]) selectSong(picked[0]);
      else if (kind === 'video' && picked.length) addSources(picked);
    } catch (cause) { setError(errorMessage(cause, ui('selectionFailed'))); }
    finally { setChoosing(false); }
  };
  const run = async (action: StudioRun, target?: StudioTarget, other?: number, request?: { brief: string; device: AgentDevice; resume?: boolean; allowApply?: boolean; visualAvailable?: boolean; sharedCuda?: boolean },
    directionOverride?: StudioDirection) => {
    if (active.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    const job: Job = { cancelled: false };
    active.current = { controller, job };
    if (action !== 'agent') {
      setStarted(performance.now());
      setError('');
    }
    const turn = agentTurns.length;
    if (action === 'agent' && request) {
      setAgentBrief('');
      setAgentError(undefined);
      setAgentCompacted(false);
      if (!request.resume) setAgentCheckpoint(undefined);
      setAgentTurns((turns) => [...turns, { request: request.brief, events: [] }]);
      setAgentWork({ surface, phase: 'indexing' });
      setProgress({ label: agentText('indexing') });
    }
    let failureMessage = '';
    let interruptedWork: AgentCheckpoint | undefined;
    try {
      if (action === 'save') {
        setSaveNotice(false);
        setProgress({ label: studioText('savingProject'), saving: true });
        if (!await onSave(paths)) throw new Error('saveFailed');
        setSaveNotice(true);
        return;
      }
      if (action === 'apply') {
        setProgress({ label: ui('checkingMedia') });
        if (plan) await onApply(plan, signal, paths);
        return;
      }
      if (action === 'analyze') {
        setAnalyzedWith(engine);
        setMusicError(false);
        analysisAttempt.current = { song, engine };
        setAnalysis(undefined);
        setProgress({ label: ui('prepareMusicAnalysis') });
        let source = await allowAudioPreview(song, sessionId);
        if (/\.wav$/i.test(source)) {
          const approvedCopy = await findRecoveredWaveCopy(source, sessionId).catch(() => null);
          if (approvedCopy) {
            source = approvedCopy.path;
            setRecoveredLabel(ui('recoveredCopy', { value: nameOf(song) }));
          }
        }
        signal.throwIfAborted();
        job.requestId = crypto.randomUUID();
        job.cancel = cancelMusicAnalysis;
        const result = await analyzeMusic(source, sessionId, job.requestId, { engine }, ({ stage }) => {
          if (signal.aborted || stage === 'complete') return;
          setProgress({ label: t(stage === 'decode' ? 'decodingMusic' : stage === 'librosa' ? 'librosaProgress'
            : stage === 'beat_this' ? 'beatThisProgress' : 'analyzingMusic') });
        });
        signal.throwIfAborted();
        setAnalysis({ source, result });
        return;
      }
      if (action === 'completeContent') {
        setProgress({ label: ui('checkingSiglip') });
        await requireSemanticModel(ui);
        signal.throwIfAborted();
      } else if (!analysis && action !== 'agent') return;
      if (action !== 'agent') setVisualWarnings([]);
      const indexed = new Map<string, ShotAnalysis>();
      const readPaths = new Set<string>();
      const warnings = new Set<string>();
      const agentSelection = agentBase.sources;
      const wide = target?.kind === 'cut' && (action === 'alternatives' || action === 'regenerate' || action === 'swap');
      const selectedCut = target?.kind === 'cut' ? plan?.cuts.find((cut) => cut.startFrame === target.start) : undefined;
      const effectiveDirection = directionOverride ?? direction;
      const agentLibrary = action === 'agent' || wide ? indexedAgentSources(agentSelection, media, library, surface) : [];
      const readyPaths = agentLibrary.map(({ source }) => source);
      const indexedByPath = new Map(readyPaths.map((path) => [normalizeMediaPath(path), path]));
      const agentPaths = [...new Set([...readyPaths, ...(enabled ? [...paths, ...(plan?.cuts.map(({ source }) => source) ?? [])]
        : media.filter((entry) => entry.media_type === 'video' && !entry.missing).map((entry) => entry.path))])];
      const reusable = action !== 'completeContent' && action !== 'agent'
        && prepared.current?.paths === paths && prepared.current.library === library && prepared.current.wide === wide
        ? prepared.current : undefined;
      for (const source of reusable?.sources ?? []) {
        indexed.set(source.source, source);
        if (source.visual_warning) warnings.add(source.visual_warning);
      }
      const candidates = reusable || action === 'agent' || wide || action === 'rate' ? [] : action === 'completeContent' ? contentTargets : paths;
      const needsAgentSources = action === 'agent' && request
        && (request.resume || confirmsLatestAgentDraft(request.brief, agentTurns) || agentIntent(request.brief, surface) !== 'conversation');
      const requestedSources = action === 'agent' ? needsAgentSources ? agentPaths : []
        : wide ? agentPaths : action === 'rate' ? selectedCut ? [selectedCut.source] : []
        : [...candidates, ...(['generate', 'variant', 'regenerate'].includes(action) ? plan?.cuts.map(({ source }) => source) ?? [] : [])];
      const consent = catalogueSourcesRequiringConsent(requestedSources, library);
      if (consent.length) {
        if (!await authorizeDerushSources(sessionId, consent, locale)) {
          controller.abort();
          signal.throwIfAborted();
        }
        signal.throwIfAborted();
        onLibraryAuthorized(consent);
      }
      const readSelectedSources = async (candidates: string[], tolerateFailure = false, cachedOnly = false) => {
        for (const [index, path] of candidates.entries()) {
          signal.throwIfAborted();
          const key = normalizeMediaPath(path);
          if (cachedOnly && readPaths.has(key)) continue;
          if (cachedOnly) readPaths.add(key);
          const label = ui('checkingShots', { value: nameOf(path) });
          setProgress({ label, completed: index, total: candidates.length });
          try {
            const source = await allowVideoPreview(path, sessionId);
            signal.throwIfAborted();
            if (indexed.has(source)) {
              readPaths.add(key);
              continue;
            }
            job.requestId = crypto.randomUUID();
            job.cancel = cancelVideoShots;
            const stored = studioLibraryByKey.get(shotSourceKey(source));
            const previous = shots.find((entry) => entry.source === source);
            const threshold = stored?.threshold ?? previous?.threshold ?? 10;
            const alreadyIndexed = stored?.status === 'ready';
            const readOnly = cachedOnly || (alreadyIndexed && (action !== 'generate' || stored.visual_ready));
            const result = await analyzeVideoShots(source, sessionId, job.requestId, (data) => {
              if (!signal.aborted) setProgress({
                label: data.visual ? ui('motionAnalysisSource', { value: nameOf(path) }) : label, completed: index, total: candidates.length,
                ratio: action === 'completeContent' || data.visual ? undefined
                  : batchProgress(index, data.end_us > 0 ? data.analyzed_us / data.end_us : undefined, candidates.length) });
            }, stored?.engine ?? previous?.engine ?? 'ffmpeg_scdet', threshold,
            readOnly, false, {
              enrich: action === 'generate', existingCuts: alreadyIndexed, narrative: action !== 'rate' && action !== 'completeContent',
            });
            job.requestId = undefined;
            signal.throwIfAborted();
            indexed.set(source, result);
            readPaths.add(key);
            if (result.visual_warning) warnings.add(result.visual_warning);
            if (!cachedOnly && (!alreadyIndexed || result.visual_ready !== stored.visual_ready)) onAnalyzed({ ...result, threshold, originalPath: path });
          } catch (error) {
            signal.throwIfAborted();
            if (!tolerateFailure) throw error;
          } finally {
            job.requestId = undefined;
          }
        }
      };
      await readSelectedSources(candidates);
      signal.throwIfAborted();
      if (action === 'completeContent') {
        const targets = [...indexed.values()].filter((entry) => entry.semantic_count < entry.scenes.length);
        const failures: string[] = [];
        for (const [index, entry] of targets.entries()) {
          signal.throwIfAborted();
          const estimate = estimateStageTime();
          const report = (data?: SemanticProgress) => {
            if (signal.aborted) return;
            setProgress({
              label: `${semanticStage(ui, data)} · ${nameOf(entry.source)}`,
              completed: index, total: targets.length,
              eta: data ? estimate(data.stage, data.completed, data.total, performance.now()) : undefined,
              stageDetail: data?.total ? `${data.completed}/${data.total} ${data.stage === 'frames' ? ui('shotsChecked') : ui('framesAnalyzed')}` : undefined,
            });
          };
          report();
          try {
            const output = await indexVideoContent(ui, entry.source, sessionId, job, report);
            onSemanticCount(entry.source, output.count);
            if (output.count < entry.scenes.length) {
              failures.push(ui('usableShots', { value1: nameOf(entry.source), value2: output.count, value3: entry.scenes.length }));
            }
          } catch (cause) {
            signal.throwIfAborted();
            failures.push(`${nameOf(entry.source)} — ${errorMessage(cause, ui('contentAnalysisFailed'))}`);
          }
        }
        if (failures.length) throw new Error(failures.join('\n'));
        return;
      }
      const index = reusable ?? { paths, library, sources: [...indexed.values()], scores: new Map(), wide };
      const collectAgentSources = async (paths: string[]) => {
        await readSelectedSources(paths, true, true);
        for (const source of indexed.values()) {
          if (!index.sources.includes(source)) index.sources.push(source);
        }
      };
      const loadAgentSource = async (source: string) => {
        const key = normalizeMediaPath(source);
        const selected = indexedByPath.get(key);
        const original = !selected && enabled && plan?.cuts.some((cut) => normalizeMediaPath(cut.source) === key)
          ? studioLibraryByKey.get(shotSourceKey(source)) : undefined;
        const path = selected ?? (original?.status === 'ready' ? original.source : undefined);
        if (path && !index.sources.some((entry) => normalizeMediaPath(entry.source) === key)) await collectAgentSources([path]);
      };
      let studioSources: Promise<void> | undefined;
      const prepareStudioSources = () => studioSources ??= collectAgentSources(readyPaths);
      if (wide && !reusable) await collectAgentSources([...new Set([...readyPaths, ...paths, ...(plan?.cuts.map(({ source }) => source) ?? [])])]);
      if (action === 'rate' && plan && selectedCut && other !== undefined) {
        await collectAgentSources([selectedCut.source]);
        const result = editStudioPlan(plan, { kind: 'rate', start: selectedCut.startFrame, value: other }, index.sources);
        if (!result.ok) throw new Error(result.reason);
        commitPlan(result.plan);
        return;
      }
      if (!wide && plan && ['generate', 'variant', 'regenerate'].includes(action)) {
        await collectAgentSources(plan.cuts.map(({ source }) => source));
      }
      if (action !== 'agent') prepared.current = index;
      if (action === 'swap' && target?.kind === 'cut' && plan && other !== undefined) {
        const result = editStudioPlan(plan, { kind: 'swap', start: target.start, other }, index.sources);
        if (!result.ok) throw new Error(result.reason);
        commitPlan(result.plan);
        return;
      }
      const cutDescription = selectedCut ? effectiveDirection.cuts?.[selectedCut.startFrame]?.trim() : undefined;
      let semanticAvailable: Promise<boolean> | undefined;
      let yieldAgentGpu: (() => Promise<void>) | undefined;
      const fetchScores = async (query: string, searchPaths?: readonly string[], includeContent = true, minSeconds?: number) => {
        const tagsOnly = () => {
          warnings.add(studioText('tagsOnlyCoverage'));
          return [];
        };
        const checkSemantic = () => semanticAvailable ??= semanticModelStatus().then(({ installed }) => installed);
        if (searchPaths) {
          const eligible = new Set(searchPaths.map(normalizeMediaPath));
          const scope = agentLibrary.filter(({ source }) => eligible.has(normalizeMediaPath(source)));
          if (!includeContent && !(await checkSemantic())) {
            if (scope.some(({ wd_count }) => (wd_count ?? 0) > 0)) return tagsOnly();
            throw new Error('missingIndex');
          }
          const sources = scope.filter(({ semantic_count, wd_count }) => semantic_count > 0 || includeContent && (wd_count ?? 0) > 0)
            .map(({ source }) => source);
          if (!sources.length) throw new Error('missingIndex');
          const cacheKey = JSON.stringify([query, sources]);
          const cached = includeContent ? undefined : index.scores.get(cacheKey);
          if (cached) return cached.scenes;
          setProgress({ label: studioText('findingScenes') });
          await yieldAgentGpu?.();
          job.requestId = crypto.randomUUID();
          job.cancel = cancelSemanticJob;
          try {
            const output = await runSemanticJob(job.requestId, { kind: 'text', query, sources, with_content: includeContent,
              filters: minSeconds === undefined ? undefined : { min_seconds: minSeconds } }, sessionId);
            if (output.kind !== 'matches' || output.indexed_sources === 0) throw new Error('missingIndex');
            if (includeContent && output.reason) throw new Error(output.reason);
            if (!includeContent) {
              const rows = [...index.scores.values()].reduce((total, result) => total + result.scenes.length, 0);
              if (index.scores.size < 12 && rows + output.scenes.length <= 40_000) index.scores.set(cacheKey, output);
            }
            return output.scenes;
          } finally { job.requestId = undefined; }
        }
        let matches = index.scores.get(query);
        if (!matches) {
          if (action === 'agent' && enabled) await prepareStudioSources();
          if (!index.sources.some((source) => source.semantic_count > 0) || !(await checkSemantic())) {
            if (index.sources.some(({ scenes }) => scenes.some(({ content }) => content))) return tagsOnly();
            throw new Error('missingIndex');
          }
          setProgress({ label: studioText('findingScenes') });
          await yieldAgentGpu?.();
          job.requestId = crypto.randomUUID();
          job.cancel = cancelSemanticJob;
          const output = await runSemanticJob(job.requestId, { kind: 'text', query, sources: [...indexed.keys()] }, sessionId);
          job.requestId = undefined;
          signal.throwIfAborted();
          if (output.kind !== 'matches' || !output.scenes.length) throw new Error('missingIndex');
          matches = output;
          const cachedRows = [...index.scores.values()].reduce((total, result) => total + result.scenes.length, 0);
          if (index.scores.size < 12 && cachedRows + output.scenes.length <= 40_000) index.scores.set(query, output);
        }
        if (matches.indexed_sources < indexed.size) warnings.add(studioText('partialIndex'));
        return matches.scenes;
      };
      const fetchPlanningScores = async (query: string, scope?: readonly string[]) => {
        try { return await fetchScores(query, scope, false); }
        catch (cause) {
          signal.throwIfAborted();
          if (errorMessage(cause, '') !== 'missingIndex') throw cause;
          warnings.add(studioText('partialIndex'));
          return [];
        }
      };
      if (action === 'agent' && request) {
        let id = crypto.randomUUID();
        const resume = request.resume && agentCheckpoint && isCurrentAgentBase(agentCheckpoint.base) ? agentCheckpoint.checkpoint : undefined;
        if (request.resume && !resume) throw new Error('stale');
        const pending = !resume && agentReview && isCurrentAgentBase(agentReview.base) ? agentReview.result : undefined;
        const chat = agentChat.current;
        const chatHistory = agentTurns.slice(chat.start);
        const confirmsDraft = Boolean(pending && confirmsLatestAgentDraft(request.brief, chatHistory));
        const modelSources = request.resume || confirmsDraft || agentIntent(request.brief, surface) !== 'conversation' ? agentPaths : [];
        const sameHistoryScope = agentHistoryScope.current && isCurrentAgentBase(agentHistoryScope.current.base);
        if (!sameHistoryScope || !agentHistoryScope.current) {
          agentHistoryScope.current = { base: agentBase, start: agentTurns.length };
        }
        const historyStart = agentHistoryScope.current.start;
        const stopModel = () => { void stopAgent(id).catch(() => undefined); };
        const resources = readAgentResources();
        let modelStart: Promise<number> | undefined;
        let runtimeRetry = false;
        let contextLimit = resources.contextTokens ?? agentUsage?.limit;
        let measured = agentUsage ? agentUsage.promptTokens + agentUsage.completionTokens : undefined;
        const restartModel = async () => {
          if (!modelStart) return;
          await stopAgent(id);
          signal.throwIfAborted();
          modelStart = undefined;
          id = crypto.randomUUID();
        };
        if (request.sharedCuda && resources.mode !== 'keep') yieldAgentGpu = restartModel;
        const ensureModel = async () => {
          signal.throwIfAborted();
          if (!modelStart) {
            signal.addEventListener('abort', stopModel, { once: true });
            setAgentWork({ surface, phase: 'loading' }); setProgress({ label: agentText('loading') });
            modelStart = startAgent(id, request.device, sessionId, project.id, modelSources, resources);
          }
          contextLimit = await modelStart;
          signal.throwIfAborted();
          setAgentWork({ surface, phase: 'reasoning' }); setProgress({ label: agentText('reasoning') });
        };
        const rankAgent = async (direction: StudioDirection, existing?: MontagePlan, target?: StudioTarget,
          allowed?: readonly string[], alternatives?: (choices: CutContent[]) => void, recentAlternatives?: readonly CutContent[]) => {
          if (!enabled || !analysis) throw new Error('musicMissing');
          const eligible = allowed && new Set(allowed.map(normalizeMediaPath));
          if (eligible) await collectAgentSources(readyPaths.filter((path) => eligible.has(normalizeMediaPath(path))));
          else await prepareStudioSources();
          await collectAgentSources([...new Set(existing?.cuts.map(({ source }) => source) ?? [])]);
          return planAutomaticMontage(fps, analysis.source, analysis.result, index.sources, direction.density, signal,
            () => undefined, [], { direction, existing, target, query: index.sources.some(({ semantic_count }) => semantic_count > 0)
              ? (query) => fetchPlanningScores(query, allowed) : undefined, candidateSources: eligible, alternatives, recentAlternatives });
        };
        try {
          signal.throwIfAborted();
          setAgentWork({ surface, phase: 'reasoning' }); setProgress({ label: agentText('reasoning') });
          const previewSources = new Map<string, Promise<string>>();
          const authorizePreview = (source: string) => {
            if (!agentPaths.some((path) => normalizeMediaPath(path) === normalizeMediaPath(source))) throw new Error('sourceUnavailable');
            let result = previewSources.get(source);
            if (!result) { result = allowVideoPreview(source, sessionId); previewSources.set(source, result); }
            return result;
          };
          const result = await runLocalEditingAgent(request.brief, {
            surface, project, direction: enabled ? direction : validatedDirection ?? { music: '', global: '', sections: {}, density: 50 },
            plan: enabled ? plan : undefined, sections: enabled || validatedDirection?.music === song ? sections : [], sources: index.sources,
            history: confirmsDraft ? chatHistory : agentTurns.slice(chat.contextFrom).map((entry, index) =>
              chat.contextFrom + index < historyStart ? { request: entry.request, events: [] } : entry),
            conversationNotes: chat.notes,
            contextBudget: () => ({ limit: contextLimit, used: measured, compactAt: resources.autoCompact ? resources.compactAt : undefined }),
            onCompact: () => setAgentCompacted(true),
            onCheckpoint: (checkpoint) => { interruptedWork = checkpoint; },
            previousScenes: sameHistoryScope ? agentScenes : [], selection: enabled ? selection : undefined,
            selectedClip: enabled ? undefined : agentSelectedClip,
            selectedSources: enabled ? paths.length : readyPaths.length, authorizedSources: readyPaths,
            sourceSelection: enabled ? paths : readyPaths, sourceCatalog: agentLibrary,
            loadSource: loadAgentSource,
            loadDraftSources: enabled && plan ? async () => {
              const originals = new Map<string, string>();
              for (const { source } of plan.cuts) {
                const key = normalizeMediaPath(source);
                const original = studioLibraryByKey.get(shotSourceKey(source));
                const path = indexedByPath.get(key) ?? (original?.status === 'ready' ? original.source : undefined);
                if (path) originals.set(key, path);
              }
              await collectAgentSources([...originals.values()]);
            } : undefined,
            loadSources: async (offset, searchPaths = readyPaths) => {
              const batch = searchPaths.slice(offset, offset + 12);
              await collectAgentSources(batch);
              const keys = new Set(batch.map(normalizeMediaPath));
              return { sources: index.sources.filter(({ source }) => keys.has(normalizeMediaPath(source))),
                nextOffset: offset + 12 < searchPaths.length ? offset + 12 : undefined };
            },
            referenceMedia: async (source) => {
              const path = indexedByPath.get(normalizeMediaPath(source));
              if (!path) throw new Error('sourceUnavailable');
              const [media] = await createMediaReferences([path], sessionId, locale);
              signal.throwIfAborted();
              return media;
            },
            pending, resume, allowApply: request.allowApply, visualAvailable: request.visualAvailable, locale, sequenceCache: agentObservations.current,
            analysis: enabled ? analysis?.result : undefined, signal,
            query: (query, scope, minSeconds) => fetchScores(query, scope ?? readyPaths, true, minSeconds),
            inspect: async (source, timestamps) => {
              await ensureModel();
              return (await agentFrames(id, sessionId, project.id, await authorizePreview(source), timestamps)).images;
            },
            composeSequence: composeSequenceImages,
            sourceRevision: async (source) => {
              await ensureModel();
              return (await agentFrames(id, sessionId, project.id, await authorizePreview(source), [])).revision;
            },
            complete: async (messages, tools, schema) => {
              const infer = async () => {
                await ensureModel();
                return agentCompletion(id, sessionId, project.id, messages, tools, schema);
              };
              let reply;
              try { reply = await infer(); }
              catch (cause) {
                signal.throwIfAborted();
                const code = errorMessage(cause, '');
                if (runtimeRetry || !/^(?:runtimeFailed|runtimeMissing|llama\.cpp HTTP 50[0234])$/.test(code)) throw cause;
                runtimeRetry = true;
                await restartModel();
                reply = await infer();
              }
              signal.throwIfAborted();
              if (!schema && reply.usage && contextLimit) {
                measured = reply.usage.promptTokens + reply.usage.completionTokens;
                setAgentUsage({ ...reply.usage, limit: contextLimit });
              }
              return reply.message;
            },
            onEvent: (event) => updateAgentTurn(turn, (entry) => ({ ...entry, events: [...entry.events, event] })),
            rank: rankAgent,
            rankAlternatives: async (direction, existing, target, allowed, recent) => {
              let choices: CutContent[] = [];
              await rankAgent(direction, existing, target, allowed, (found) => { choices = found; }, recent);
              return choices;
            },
          });
          signal.throwIfAborted();
          if (!isCurrentAgentBase(agentBase)) throw new Error('stale');
          setAgentScenes(result.scenes);
          if (result.issue) {
            setAgentError(result.issue);
            updateAgentTurn(turn, (entry) => ({ ...entry, facts: result.facts, status: 'failed' }));
            return;
          }
          if (result.pause) {
            setAgentCheckpoint({ base: agentBase, checkpoint: result.pause.checkpoint });
            setAgentError(result.pause.reason);
            updateAgentTurn(turn, (entry) => ({ ...entry, diagnostic: result.pause?.diagnostic,
              facts: result.facts, status: 'paused' }));
            return;
          }
          if (resume) setAgentCheckpoint(undefined);
          const review = { result, base: agentBase, turn };
          const changed = result.project || result.plan || result.direction;
          let status: AgentTurn['status'] = 'readOnly';
          if (changed) {
            if (result.apply && (confirmsDraft || request.allowApply)) {
              const applied = publishAgentReview(review);
              status = applied ? 'applied' : 'failed';
              if (!applied) setAgentError('stale');
              if (agentReview) updateAgentTurn(agentReview.turn, (entry) => ({ ...entry, reply: undefined,
                status: confirmsDraft && applied ? 'applied' : 'discarded' }));
              setAgentReview(undefined);
            } else {
              if (agentReview) updateAgentTurn(agentReview.turn, (entry) => ({ ...entry, reply: undefined, status: 'discarded' }));
              status = 'draft';
              setAgentReview(review);
            }
          }
          const appliedChanges = status === 'applied' ? describeAgentDraft(agentBase, result).length : 0;
          const reply = result.timelineSummary?.videoOnly ? agentCount('shotCountOne', 'shotCountOther', result.timelineSummary.clips)
            : result.timelineSummary ? agentCount('timelineSummaryOne', 'timelineSummaryOther', result.timelineSummary.clips, {
            duration: duration(result.timelineSummary.duration),
          })
            : result.replacement && (status === 'draft' || status === 'applied') ? agentText('replacementSummary', {
              start: agentSeconds(result.replacement.start), duration: agentSeconds(result.replacement.duration), media: result.replacement.media,
            }) : appliedChanges ? agentCount('draftCountOne', 'draftCountOther', appliedChanges)
              : status === 'applied' && confirmsDraft ? agentText('draftConfirmed') : result.message || undefined;
          const coverage = result.auditCoverage;
          const notes = [result.replacement && !result.checkedContent ? agentText('draftTimingOnly') : undefined,
            coverage ? agentText('auditCoverage', {
              total: coverage.total, indexed: coverage.indexed, tagged: coverage.tagged, measured: coverage.measured,
            }) : undefined,
            coverage && !coverage.music ? agentText('auditMusicMissing') : undefined,
            coverage && !result.findings?.length && !reply ? agentText('auditNoFinding') : undefined,
            result.remainingFindings?.length ? agentText('draftRemaining', {
              windows: result.remainingFindings.map(agentSeconds).join(', '),
            }) : undefined];
          updateAgentTurn(turn, (entry) => ({ ...entry, reply: [reply, ...notes].filter(Boolean).join('\n\n') || undefined,
            facts: result.facts, status, findings: result.findings }));
        } finally {
          signal.removeEventListener('abort', stopModel);
          if (modelStart) {
            await (signal.aborted ? stopAgent(id) : finishAgent(id)).catch(() => undefined);
          }
        }
        return;
      }
      if (!analysis) return;
      setProgress({ label: studioText('planning'), completed: paths.length, total: paths.length });
      let found: CutContent[] = [];
      const next = await planAutomaticMontage(fps, analysis.source, analysis.result, index.sources, density, signal,
        (ratio) => setProgress({ label: studioText('planning'), completed: paths.length, total: paths.length,
          ratio: Math.min(0.99, Math.max(0, ratio)) }), [], {
          direction: effectiveDirection, query: (query) => fetchPlanningScores(query, wide ? readyPaths : undefined), existing: action === 'generate' && plan &&
            (!studioPlanIsContiguous(plan) || plan.music !== analysis.source || plan.fps !== fps) ? undefined : plan, target, cutDescription,
          variant: action === 'variant' ? ++variant.current : undefined,
          recentAlternatives: action === 'alternatives' ? alternatives : undefined,
          alternatives: action === 'alternatives' ? (choices) => { found = choices; } : undefined,
          candidateSources: new Set((wide ? [...paths, ...readyPaths] : paths).map(normalizeMediaPath)),
        });
      signal.throwIfAborted();
      setVisualWarnings([...warnings]);
      if (action === 'alternatives') { setAlternatives(found); return; }
      if (action === 'variant' && plan && sameStudioCuts(next, plan)) throw new Error('noVariant');
      commitPlan(recoveredLabel ? { ...next, musicLabel: recoveredLabel } : next);
    } catch (cause) {
      if (!signal.aborted) {
        const message = errorMessage(cause, studioText('failed'));
        failureMessage = Object.prototype.hasOwnProperty.call(studioMessages, message)
          ? studioText(message as keyof typeof studioMessages) : message;
        if (action === 'agent') {
          setAgentError(message);
          updateAgentTurn(turn, (entry) => ({ ...entry, status: 'failed' }));
        }
        else {
          setMusicError(action === 'analyze');
          if (action === 'analyze' && engine === 'librosa') librosa.refresh();
          setError(failureMessage);
        }
      }
    } finally {
      job.requestId = undefined;
      active.current = null;
      setProgress(undefined);
      if (action === 'analyze' && !plan && (signal.aborted || failureMessage)) setAnalyzedWith(undefined);
      if (action === 'agent') {
        setAgentWork(undefined);
        if (signal.aborted) {
          if (interruptedWork && isCurrentAgentBase(agentBase)) setAgentCheckpoint({ base: agentBase, checkpoint: interruptedWork });
          updateAgentTurn(turn, (entry) => ({ ...entry, status: 'cancelled' }));
        }
      } else if (signal.aborted) publishAnalysisNotice({ state: 'cancelled', message: ui('studioCancelled') }, 4500);
      else if (failureMessage) publishAnalysisNotice({ state: 'error', message: ui('studioFailed'), details: failureMessage });
      else publishAnalysisNotice({ state: 'completed', message: action === 'save' ? studioText('savedProject')
        : action === 'apply' ? ui('montageTransferred')
        : action === 'analyze' ? ui('musicAnalysisFinished')
          : action === 'completeContent' ? ui('contentAnalysisFinished') : ui('proposalReady') }, 5000);
    }
  };
  const agentRunning = agentWork !== undefined;
  useEffect(() => {
    if (!enabled || !song || !musicEngineReady || agentRunning || analysis) return;
    if (analysisAttempt.current?.song === song && analysisAttempt.current.engine === engine) return;
    const scheduled = window.setTimeout(() => void run('analyze'), 0);
    return () => { window.clearTimeout(scheduled); };
  }, [enabled, song, engine, sessionId, musicEngineReady, agentRunning]);
  const locked = Boolean(progress) || choosing;
  const selectEngine = (next: typeof engine) => {
    analysisAttempt.current = undefined;
    setEngine(next); setAnalyzedWith(undefined); setAnalysis(undefined); setPlan(undefined); setError(''); setMusicError(false);
  };
  const studioProgress = agentWork ? undefined : progress;
  const applyAgentReview = () => {
    if (!agentReview || locked || active.current) return;
    const applied = publishAgentReview(agentReview);
    const changes = applied ? describeAgentDraft(agentReview.base, agentReview.result).length : 0;
    updateAgentTurn(agentReview.turn, (entry) => ({ ...entry,
      reply: applied ? entry.reply ?? (changes ? agentCount('draftCountOne', 'draftCountOther', changes) : undefined) : undefined,
      status: applied ? 'applied' : 'failed' }));
    setAgentReview(undefined);
    setAgentError(applied ? undefined : 'stale');
  };
  const selectItem = (next?: StudioTarget, options?: { preview?: boolean; frame?: number }) => {
    if (!options && swapFrom !== undefined && next?.kind === 'cut') {
      if (locked) return;
      setSwapFrom(undefined);
      if (next.start !== swapFrom) void run('swap', { kind: 'cut', start: swapFrom }, next.start);
      return;
    }
    setSwapFrom(undefined);
    setSelection(next);
    setInspector(next?.kind === 'cut' ? 'shot' : 'direction');
    const frame = options?.frame ?? (next?.kind === 'section' ? sections.find(({ id }) => id === next.id)?.start : next?.start);
    if (frame !== undefined) setSeekRequest({ frame, preview: options?.preview });
    if (inspectorBody.current) {
      inspectorBody.current.scrollTop = 0;
      if (next) inspectorBody.current.previousElementSibling?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    clearChoices();
  };
  const canLocateFinding = (finding: AgentFinding) => !locked && finding.surface === surface
    && currentAgentFinding(finding, project, plan);
  const locateFinding = (finding: AgentFinding) => {
    if (!canLocateFinding(finding)) return;
    if (finding.surface === 'studio') selectItem({ kind: 'cut', start: finding.slot }, { preview: true });
    else onAgentLocate(finding.slot, finding.start);
  };
  const locateChange = (change: DraftChange) => {
    if (locked || !agentReview || !isCurrentAgentBase(agentReview.base) || !change.before) return;
    if (enabled) selectItem({ kind: 'cut', start: Number(change.slot) }, { preview: true });
    else onAgentLocate(change.slot, change.before.start);
  };
  const editCut = (edit: StudioPlanEdit) => {
    if (!plan || locked) return;
    if (edit.kind === 'rate') {
      void run('rate', { kind: 'cut', start: edit.start }, edit.value);
      return;
    }
    const result = editStudioPlan(plan, edit, prepared.current?.sources ?? []);
    if (!result.ok) { setError(studioText(result.reason)); return; }
    setError('');
    commitPlan(result.plan);
  };
  return <div className="studio-form studio-workbench">
    <div className="studio-workbench-content">
    <div className="studio-workspace-main">
    <fieldset disabled={locked}>
      <legend>{ui('music')}</legend>
      <div className="analysis-controls">
        <select aria-label={ui('projectMusic')} value={audioMedia.some((entry) => entry.path === song) ? song : ''}
          onChange={(event) => selectSong(event.currentTarget.value)}>
          <option value="">{ui('projectMusicOption')}</option>
          {audioMedia.map(({ id, path, name }) => <option key={id} value={path}>{name}</option>)}
        </select>
        <button onClick={() => void choose('audio')}>{ui('chooseFile')}</button>
        {song && <span className="studio-filename">{recoveredLabel || nameOf(song)}</span>}
        <select aria-label={t('engine')} aria-busy={checkingLibrosa} value={engine}
          onChange={(event) => {
            const value = event.currentTarget.value;
            const next = value === 'beat_this' && beatThisAvailable ? 'beat_this' : value === 'rust' ? 'rust' : 'librosa';
            selectEngine(next);
          }}>
          <option value="librosa" disabled={!librosa.value?.ready && engine !== 'librosa'}>
            {t(librosa.value?.ready ? 'librosa' : checkingLibrosa ? 'librosaChecking' : 'librosaUnavailable')}
          </option>
          <option value="rust">{t('builtIn')}</option>
          {(beatThisAvailable || engine === 'beat_this') && <option value="beat_this" disabled={!beatThisAvailable}>Beat This!</option>}
        </select>
      </div>
      {engine === 'beat_this' && !musicEngineReady && <p role="status">{t(beatThisAvailable === undefined ? 'verifyBeatThis' : 'beatThisUnavailable')}</p>}
      {enabled && !checkingLibrosa && !librosa.value?.ready && <LibrosaControls status={librosa} />}
      {engine !== 'rust' && !musicEngineReady && !(engine === 'librosa' && checkingLibrosa) &&
        <button type="button" onClick={() => selectEngine('rust')}>{t('useBuiltIn')}</button>}
    </fieldset>
    {analysis && <StudioMusicTimeline key={analysis.source} enabled={enabled} source={analysis.source} projectPath={projectPath} sessionId={sessionId}
      analysis={analysis.result} plan={plan} fps={fps} sections={sections} selection={selection} seekRequest={seekRequest}
      onSelect={(target, frame) => selectItem(target, frame === undefined ? undefined : { frame })}
      auditioning={Boolean(audition)} />}
    {!analysis && !progress && song && musicEngineReady && <button disabled={locked}
      onClick={() => void run('analyze')}>{ui('rerunAnalysis')}</button>}
    {studioProgress && <div className="analysis-controls" role="status">{studioProgress.label}{studioProgress.total ? ui('videoCountProgress', { value1: studioProgress.completed ?? 0, value2: studioProgress.total }) : ''}
      <progress value={studioProgress.ratio} max={1} aria-label={ui('analysisProgress')} />
      {studioProgress.stageDetail && <small>{studioProgress.stageDetail}</small>}
      <AnalysisElapsed started={started} />
      {studioProgress.stageDetail && <small>{studioProgress.eta === undefined
        ? ui('estimating') : ui('stageRemainingDuration', { value: duration(studioProgress.eta) })}</small>}
      {!studioProgress.saving && <button onClick={stop}>{ui('cancel')}</button>}</div>}
    {error && <AnalysisError message={error} music={musicError} />}
    {!!visualWarnings.length && <details><summary>{ui('partialVisualAnalysis')}</summary>
      <ul>{visualWarnings.map((warning) => <li key={warning}><OperationErrorContent error={warning} fallback={ui('visualMetricsUnavailable')} /></li>)}</ul>
    </details>}
    {isIncompleteWav(error) && <WaveRecovery path={song} sessionId={sessionId} onBusy={setChoosing}
      onRecovered={(next, lost) => {
        if (projectDirection?.music === song) onDirection({ ...direction, music: next });
        setRecoveredLabel(ui('recoveredCopy', { value: nameOf(song) }));
        setSong(next); setError(''); setPlan(undefined); setRecoveryNotice(ui('recoveredWavNotice', { value: seconds(lost) }));
      }} />}
    {recoveryNotice && <p role="status">{recoveryNotice}</p>}
    </div>
    <aside className="studio-inspector">
    <div className="studio-inspector-nav" role="group" aria-label={studioText('inspector')}>
      {([['videos', t('inputVideos')], ['direction', studioText('direction')], ['shot', studioText('shotTab')]] as const).map(([panel, label]) =>
        <button type="button" key={panel} aria-pressed={inspector === panel} onClick={() => {
          setInspector(panel);
          if (inspectorBody.current) inspectorBody.current.scrollTop = 0;
          if (panel !== 'shot') { setSwapFrom(undefined); clearChoices(); }
        }}>{label}</button>)}
    </div>
    <div className="studio-inspector-body" ref={inspectorBody}>
    {inspector === 'videos' ? <fieldset disabled={locked}>
      <legend>{t('inputVideos')} <HelpTip text={studioText('contentHelp')} /></legend>
      <div className="studio-source-picker">
        <p>{count('selectedSourceOne', 'selectedSourceOther', paths.length)}</p>
        <input aria-label={studioText('searchSources')} placeholder={studioText('searchPlaceholder')} value={sourceFilter}
          onChange={(event) => setSourceFilter(event.currentTarget.value)} />
        <div className="studio-source-groups">
          {matchingGroups.map(([folder, sources]) => {
            const selectedCount = sources.filter((path) => selectedSources.has(path)).length;
            const open = sourceFilter ? true : openSourceGroups.includes(folder);
            const planCount = sources.reduce((total, path) => total + (libraryBySource.get(path)?.count ?? 0), 0);
            return <section className="studio-source-group" key={folder}>
              <div className="studio-source-group-header">
                <input type="checkbox" checked={selectedCount === sources.length}
                ref={(node) => { if (node) node.indeterminate = selectedCount > 0 && selectedCount < sources.length; }}
                aria-label={studioText('selectGroup', { folder: nameOf(folder) })} onClick={(event) => event.stopPropagation()}
                onChange={(event) => toggleGroup(sources, event.currentTarget.checked)} />
                <button type="button" className="studio-source-group-toggle" aria-expanded={open} disabled={Boolean(sourceFilter)}
                  title={sourceFilter ? studioText('clearSearchToCollapse') : folder}
                  onClick={() => toggleSourceGroup(folder)}>
                  <span aria-hidden="true">{open ? '▾' : '▸'}</span>
                  <span>{studioText('groupCounts', { folder: nameOf(folder), sources: count('sourceOne', 'sourceOther', sources.length),
                    shots: count('shotOne', 'shotOther', planCount) })}</span>
                </button>
              </div>
              {open && sources.map((path) => <label key={path} title={path} className="studio-source-option">
                <input type="checkbox" checked={selectedSources.has(path)} onChange={(event) => toggleGroup([path], event.currentTarget.checked)} />
                <span>{nameOf(path)}</span>
              </label>)}
            </section>;
          })}
          {matchingGroups.length === 0 && <p role="status">{t(!libraryLoaded ? 'libraryChecking'
            : sourceFilter.trim() ? 'noneMatch' : 'noSources')}</p>}
        </div>
        <div className="analysis-controls">
        <button onClick={() => void choose('video')}>{studioText('pickFiles')}</button>
        <button onClick={() => void choose('folder')}>{studioText('pickFolder')}</button>
        </div>
      </div>
      {paths.length > 0 && <details className="studio-criteria">
        <summary>{count('selectedSourceOne', 'selectedSourceOther', paths.length)}</summary>
        <ul className="studio-source-list">{paths.map((path) => <li key={path}>
        <span className="studio-filename">{nameOf(path)}</span>
        <button aria-label={studioText('removeSource', { name: nameOf(path) })} onClick={() => {
          setPaths((current) => current.filter((source) => source !== path)); setPlan(undefined);
        }}>{studioText('remove')}</button>
      </li>)}</ul></details>}
      {contentTargets.length > 0 && <button type="button" disabled={locked}
        title={studioText('contentHelp')} onClick={() => void run('completeContent')}>{studioText('completeContent')}</button>}
    </fieldset> : <StudioDirectionPanel sessionId={sessionId} panel={inspector} direction={direction} selection={selection} sections={sections} plan={plan} fps={fps} disabled={locked}
      onDirection={commitDirection} onSelect={selectItem} onEdit={editCut} swapping={swapFrom !== undefined}
      onSwap={setSwapFrom} onRegenerate={(target) => void run('regenerate', target)}
      alternatives={alternatives} onFind={(target, exclusion) => {
        clearChoices();
        const next = exclusion ? { ...direction, excluded: [...(direction.excluded ?? []), exclusion] } : undefined;
        if (next) commitDirection(next);
        void run('alternatives', target, undefined, undefined, next);
      }}
      audition={audition} onAudition={setAudition} enabled={enabled} />}
    </div>
    </aside>
    </div>
    <div className="analysis-controls studio-actions">
      <button className="studio-primary" title={!analysis ? t('analyzeFirst') : !paths.length ? t('selectVideo')
        : plan?.cuts.every((cut) => cut.locked) ? studioText('allLocked') : undefined}
        disabled={locked || !analysis || !paths.length || plan?.cuts.every((cut) => cut.locked)} onClick={() => void run('generate')}>{t('generate')}</button>
      {plan && <button type="button" disabled={locked || !analysis || plan.cuts.every((cut) => cut.locked)} onClick={() => void run('variant')}>{studioText('variant')}</button>}
      {history.undo.length > 0 && <button type="button" disabled={locked} onClick={() => stepHistory('undo')}>{studioText('undo')}</button>}
      {history.redo.length > 0 && <button type="button" disabled={locked} onClick={() => stepHistory('redo')}>{studioText('redo')}</button>}
      <button type="button" disabled={locked} onClick={() => void run('save')}>{studioText('saveProject')}</button>
      {saveNotice && <small role="status">{studioText('savedProject')}</small>}
      {plan && <button className="studio-primary" disabled={locked} onClick={() => void run('apply')}>{studioText('transfer')}</button>}
    </div>
    {projectPath && agentOpen && agentHost && !settingsOpen && <AgentPanel key={surface} host={agentHost} sessionId={sessionId} studio={enabled}
      busy={agentWork?.surface === surface} phase={agentWork?.surface === surface ? agentWork.phase : undefined}
      blocked={locked} turns={agentTurns.slice(agentVisibleFrom)} usage={agentUsage} compacted={agentCompacted}
      canReset={agentTurns.length > Math.min(agentChat.current.start, agentVisibleFrom)}
      canCompact={agentTurns.length - agentChat.current.contextFrom > 1} error={agentError} review={agentReview && isCurrentAgentBase(agentReview.base)
        ? { turn: Math.max(-1, agentReview.turn - agentVisibleFrom), changes: describeAgentDraft(agentReview.base, agentReview.result),
          directionChanged: Boolean(agentReview.result.direction), draftReview: agentReview.result.draftReview } : undefined}
      canLocate={canLocateFinding} locate={locateFinding} locateChange={locateChange}
      brief={agentBrief} changeBrief={setAgentBrief}
      close={() => onAgentOpen(false)} stop={stop} start={(brief, device, allowApply, visualAvailable, sharedCuda) =>
        void run('agent', undefined, undefined, { brief, device, allowApply, visualAvailable, sharedCuda })}
      resume={agentCheckpoint && isCurrentAgentBase(agentCheckpoint.base)
        ? (device, sharedCuda) => void run('agent', undefined, undefined, { brief: agentText('resumeTask'), device, resume: true, visualAvailable: true, sharedCuda }) : undefined}
      apply={applyAgentReview} discard={() => {
        if (agentReview) updateAgentTurn(agentReview.turn, (entry) => ({ ...entry, reply: undefined, status: 'discarded' }));
        setAgentReview(undefined); setAgentError(undefined);
      }} clearVisible={() => setAgentVisibleFrom(agentTurns.length)} compact={() => {
        const chat = agentChat.current;
        const keepFrom = Math.max(chat.contextFrom, agentTurns.length - 1);
        chat.notes = compactAgentHistory(agentTurns.slice(chat.contextFrom, keepFrom), chat.notes);
        chat.contextFrom = keepFrom;
        setAgentUsage(undefined);
        setAgentCompacted(true);
      }} reset={(keepHistory) => {
        const start = keepHistory ? agentTurns.length : 0;
        agentChat.current = { start, contextFrom: start, notes: '' };
        agentHistoryScope.current = undefined;
        setAgentUsage(undefined);
        setAgentCompacted(false);
        setAgentScenes([]);
        if (!keepHistory) {
          setAgentTurns([]);
          setAgentVisibleFrom(0);
          if (agentReview) setAgentReview({ ...agentReview, turn: -1 });
        }
        setAgentError(undefined);
        setAgentBrief('');
      }} />}
  </div>;
}


function WaveRecovery({ path, sessionId, onBusy, onRecovered }: {
  path: string; sessionId: string;
  onBusy: (busy: boolean) => void;
  onRecovered: (path: string, lost: number) => void;
}) {
  const ui = useInterfaceText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const recover = async () => {
    setBusy(true);
    onBusy(true);
    setError('');
    try {
      const source = await allowAudioPreview(path, sessionId);
      const copy = await recoverWaveCopy(source, sessionId);
      if (copy) onRecovered(copy.path, copy.missing_seconds);
    } catch (cause) {
      setError(errorMessage(cause, ui('recoverWavFailed')));
    } finally { setBusy(false); onBusy(false); }
  };
  return <div>
    <p>{ui('wavRecoveryHelp')}</p>
    <button disabled={busy} onClick={() => void recover()}>{busy ? ui('checkingWavCopy') : ui('continueWithRecoveredAudio')}</button>
    {error && <AnalysisError message={error} />}
  </div>;
}

function AnalysisError({ message, music }: { message: string; music?: boolean }) {
  const ui = useInterfaceText();
  const corrupt = /corrupt input packet|1094995529|invalid data found when processing input/i.test(message);
  return <div role="alert" className="studio-error">
    {corrupt ? <p>{ui('decoderRejected')}</p> : <OperationErrorContent error={message} fallback={ui(music ? 'musicAnalysisFailed' : 'analysisFailed')} />}
    {corrupt && <details><summary>{ui('technicalDetails')}</summary><pre>{message}</pre></details>}
  </div>;
}
