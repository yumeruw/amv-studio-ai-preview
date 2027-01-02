import { isIncompleteWav, presentOperationError } from './operationErrorPresentation';
import OperationErrorContent from './OperationErrorContent';
import { LibrosaControls, MediaDependencyControls, useLibrosa, type MediaDependencyState } from './DependencySetup';
import type { InterfaceText } from './interfaceMessages';
import { Component, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ErrorInfo, type MouseEvent, type ReactNode } from 'react';
import {
  allowAudioPreview, allowVideoPreview, analyzeMusic, analyzeVideoShots,
  authorizeDerushSources, relinkDerushSource, setDerushRetired,
  cancelMusicAnalysis, cancelVideoShots, beatThisPresent, createMediaReferences, errorMessage, removeIndexedSources,
  findRecoveredWaveCopy, listIndexedSources, pickSessionMedia, pickShotFolder, recoverWaveCopy,
  cancelSemanticJob, runSemanticJob, semanticModelStatus, visualStatusFor, wdTaggerStatus,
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
import DerushBoard from './DerushBoard';
import { BOARD_STORAGE, readSceneLibrary, updateSceneSources, type SceneLibrary } from './derushScenes';
import type { InsertShots } from './derushInsertion';
import { derushMessages } from './derushMessages';
import { findStudioTransfer, planAutomaticMontage, type MontagePlan, type StudioMark } from './automaticMontage';
import StudioMusicTimeline from './StudioMusicTimeline';
import StudioDirectionPanel from './StudioDirectionPanel';
import SourceExcerpt from './SourceExcerpt';
import ShotReviewPanel from './ShotReviewPanel';
import { editStudioPlan, numberStudioSections, readStudioDirection, sameStudioCuts, studioPlanIsContiguous, studioSections,
  type CutContent, type StudioDirection, type StudioPlanEdit, type StudioTarget } from './studioDirection';
import { sectionKind, studioMessages } from './studioMessages';
import SemanticSearch from './SemanticSearch';
import { combineMusicAnalysis, readStudioMusicEngine } from './studioPreferences';
import { getSettingsInstallResult, subscribeSettingsInstallTask } from './settingsInstallTask';
import { readGlobalDerushState, readStudioProjectState, recordStudioHistory, remapStudioDraft, remapStudioHistory,
  remapStudioSources, stepStudioHistory, writeGlobalDerushState, writeStudioProjectState, type StudioHistory } from './studioProjectState';
import { changedMediaPaths, remapPath, remapPlan, studioPaths } from './mediaRelink';
import { catalogueSourcesRequiringConsent, indexedAgentSources, toggleStudioSources } from './studioSourceSelection';
import { normalizeMediaPath, readablePath } from './mediaImport';
import { estimateBatchTime, estimateStageTime, needsContentAnalysis, needsVideoAnalysis, pathsRequiringShotIndex, shotEngine, shotEngineError, shotMethod, shotSensitivities, shotSourceKey, withoutShotSources, type ShotHardware, type ShotMethod } from './shotIndexProgress';
import { batchProgress, dismissAnalysisNotice, publishAnalysisNotice, recordNotice, setAnalysisTask } from './analysisTaskStatus';
export { AnalysisTaskIndicator } from './AnalysisTaskIndicator';
import './AnalysisWorkspace.css';
import HelpTip from './HelpTip';
import { analysisMessages } from './analysisMessages';
import { useInterfaceLocalizer, useInterfaceText, useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';

export type AnalysisMode = 'shots' | 'automatic';
export type ShotRange = ShotAnalysis['scenes'][number];
const VIDEO_EXTENSIONS = ['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v'];

function isProjectVideo(item: MediaReference) {
  return item.media_type === 'video' && !item.missing
    && /^(?:[a-z]:[\\/]|[\\/])/i.test(item.path)
    && VIDEO_EXTENSIONS.includes(item.path.split('.').pop()?.toLowerCase() ?? '');
}
const EMPTY_SOURCE_SELECTION: readonly string[] = [];
const AUDIO_EXTENSIONS = ['wav', 'mp3', 'flac', 'aac', 'm4a', 'ogg'];
const nameOf = (path: string) => path.split(/[\\/]/).pop() || path;
const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, '') || '/';
const sourceCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
type IndexedShot = ShotAnalysis & { threshold: number; originalPath: string };
const analyzedWdCount = (analysis: ShotAnalysis) => analysis.scenes.filter(({ content }) =>
  content && (content.artifact !== 'text_card' || (content.layout_revision ?? 0) >= 1)).length;

type Job = { requestId?: string; preparation?: Job; cancelled: boolean; finished?: boolean; cancel?: (id: string) => Promise<boolean> };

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

// Workers can publish one event per frame. Always show a changed stage and its
// final sample, without rerendering the whole library on each intermediate row.
function contentProgress() {
  let stage: SemanticProgress['stage'] | undefined;
  let last = 0;
  let fraction = 0;
  return (data?: SemanticProgress) => {
    const now = performance.now();
    if (data && data.stage === stage && now - last < 100 && data.completed !== data.total) return;
    stage = data?.stage;
    last = now;
    if (data && (stage === 'frames' || stage === 'inference')) {
      const ratio = data.total && data.total > 0 ? Math.min(1, data.completed / data.total) : 0;
      fraction = Math.max(fraction, (Number(stage === 'inference') + ratio) / 2);
    }
    return fraction;
  };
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

function requestCancellation(job: Job, cancel: (id: string) => Promise<boolean>) {
  if (job.preparation) requestCancellation(job.preparation, cancelSemanticJob);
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
          setLibrary([]);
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
          semantic_count: next.semantic_count, wd_count: analyzedWdCount(next),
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
    refreshCatalogue();
  };

  const onRemoved = (sources: string[]) => {
    const keys = new Set(sources.map(shotSourceKey));
    revision.current++;
    setLibrary((current) => current.filter((entry) => !keys.has(shotSourceKey(entry.source))));
    setShots((current) => current.filter((entry) => !keys.has(shotSourceKey(entry.source))));
  };
  return { shots, library, libraryError, libraryLoaded, version, onIndexed, onContentCount, onAuthorized, onRemoved };
}

export function DerushWorkspace({ enabled, sessionId, projectSessionId, projectPath, project, media, mediaDependencies,
  onInsert, onOpenCutsSettings }: {
  enabled: boolean;
  sessionId: string;
  projectSessionId?: string;
  projectPath?: string;
  media: MediaReference[];
  mediaDependencies: MediaDependencyState;
  project?: ProjectDocument;
  onInsert?: InsertShots;
  onOpenCutsSettings: (section?: 'cuts' | 'images') => void;
}) {
  const ui = useInterfaceText();
  const catalogue = useIndexCatalogue(sessionId, true, enabled, false);
  return <section className="analysis-workspace" hidden={!enabled} role="region" aria-label={ui('shotWorkspace')}>
    <div className="analysis-workspace-content analysis-workspace-content-shots">
      <MediaDependencyControls status={mediaDependencies} onlyIfNeeded />
      {catalogue.libraryError && catalogue.libraryLoaded && <AnalysisError message={catalogue.libraryError} retry={refreshCatalogue} />}
      <div><ShotWorkspace enabled={enabled} projectPath={projectPath} project={project} sessionId={sessionId} projectSessionId={projectSessionId}
        media={media} libraryLoaded={catalogue.libraryLoaded} catalogueVersion={catalogue.version} onInsert={onInsert} indexed={catalogue.shots}
        library={catalogue.library} onAnalyzed={catalogue.onIndexed} onOpenCutsSettings={onOpenCutsSettings}
        settingsOpen={false} mediaVersion={mediaDependencies.value?.version}
        onLibraryRemoved={catalogue.onRemoved} onLibraryAuthorized={catalogue.onAuthorized}
        onSemanticCount={catalogue.onContentCount} onRefreshLibrary={refreshCatalogue} /></div>
    </div>
  </section>;
}

export default function AnalysisWorkspace({ mode, sessionId, projectPath, mediaDependencies, media, fps, direction, onDirection, onSave, onNavigate, onApply, settingsOpen, onOpenEngineSettings,
  project, agentOpen, montageAgentHost, agentSelectedClip, onAgentOpen, onAgentTimeline, onAgentLocate, studioPathsRef, studioSelectionRef }: {
  studioPathsRef?: React.RefObject<(() => Set<string>) | null>;
  studioSelectionRef?: React.RefObject<readonly string[] | null>;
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
  onOpenEngineSettings: (section: 'music' | 'agent') => void;
  onApply: (plan: MontagePlan, signal: AbortSignal, sources: string[], progress: (done: number, total: number) => void, marks: StudioMark[]) => Promise<boolean | void>;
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
    useIndexCatalogue(sessionId, mode === 'automatic', mode === 'automatic' || agentOpen, settingsOpen);
  const activeLibrary = useMemo(() => library.filter((entry) =>
    !entry.retired && (mode === 'automatic' || entry.authorized)), [library, mode]);
  const unavailableKeys = useMemo(() => new Set(library.filter(entry => entry.retired || entry.status === 'missing')
    .map(entry => shotSourceKey(entry.source))), [library]);
  const [studioAgentHost, setStudioAgentHost] = useState<HTMLDivElement | null>(null);
  const studioAgentVisible = mode === 'automatic' && agentOpen && !settingsOpen;
  return <section className="analysis-workspace" hidden={!mode} role="region" aria-label={ui('studioWorkspace')}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onNavigate(null); }
    }}>
    <div className={studioAgentVisible ? 'amv-agent-layout amv-agent-layout-open' : 'amv-agent-layout'}>
    <div className="analysis-workspace-content analysis-workspace-content-studio">
      <MediaDependencyControls status={mediaDependencies} onlyIfNeeded />
      {libraryError && libraryLoaded && <AnalysisError message={libraryError} retry={refreshCatalogue} />}
      <div className="studio-host" hidden={mode !== 'automatic'}><StudioErrorBoundary ui={ui} onExit={() => onNavigate(null)}>
        <AutomaticWorkspace enabled={mode === 'automatic'} shots={shots} fps={fps} media={media} sessionId={sessionId}
          projectPath={projectPath} library={activeLibrary} libraryLoaded={libraryLoaded} studioPathsRef={studioPathsRef}
          studioSelectionRef={studioSelectionRef}
          settingsOpen={settingsOpen} onOpenEngineSettings={onOpenEngineSettings} unavailableKeys={unavailableKeys} onApply={onApply} onAnalyzed={onIndexed}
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

type ShotIssue = { path?: string; message: string; fallback: string };

function SelectedFiles({ paths, disabled, remove }: {
  paths: string[]; disabled: boolean; remove: (path: string) => void;
}) {
  const { locale } = useLocale();
  const ui = useInterfaceText();
  const { t } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(25);
  const matches = useMemo(() => {
    const filter = query.trim().toLowerCase();
    return open && filter ? paths.filter(path => path.toLowerCase().includes(filter)) : paths;
  }, [paths, query, open]);
  return <div className="derush-files">
    <button className="derush-files-toggle" type="button" aria-expanded={open} onClick={() => {
      setOpen(!open);
      setQuery('');
      setLimit(25);
    }}>{ui('selectedFiles')} ({paths.length})</button>
    {open && <>
      <small>{t('selectionOnly')}</small>
      <input type="search" aria-label={t('filterSelection')} placeholder={t('filterSelection')}
        value={query} onChange={event => { setQuery(event.currentTarget.value); setLimit(25); }} />
      {!matches.length && <p role="status">{t('noneMatch')}</p>}
      <ul>{matches.slice(0, limit).map(path => <li key={path}>
        <span title={readablePath(path)}>{nameOf(path)}<small>{readablePath(path.slice(0, path.length - nameOf(path).length))}</small></span>
        <button type="button" className="derush-file-remove" disabled={disabled}
          aria-label={t('excludeVideo', { name: nameOf(path) })} title={t('excludeVideo', { name: nameOf(path) })}
          onClick={() => remove(path)}>×</button>
      </li>)}
      {matches.length > limit && <li><button type="button" onClick={() => setLimit(n => n + 25)}>{t('showMoreFiles')}</button></li>}</ul>
    </>}
  </div>;
}

const studioPageSize = 25;

function FileDetails({ paths, remove }: { paths: string[]; remove?: (path: string) => void }) {
  const { locale } = useLocale();
  const ui = useInterfaceText();
  const { t } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const { t: studio } = useMemo(() => createLocalizer(locale, studioMessages), [locale]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(studioPageSize);
  const matches = useMemo(() => {
    const filter = query.trim().toLocaleLowerCase();
    return open && filter ? paths.filter(path => readablePath(path).toLocaleLowerCase().includes(filter)) : paths;
  }, [paths, query, open]);
  const search = remove ? t('filterSelection') : t('filterAffected');
  return <details className={remove ? 'studio-criteria studio-files' : 'studio-files'} open={open}>
    <summary onClick={event => {
      event.preventDefault();
      setOpen(!open);
      setQuery('');
      setLimit(studioPageSize);
    }}>{remove ? ui('selectedFiles') + ' (' + paths.length + ')' : t('failedFiles', { count: paths.length })}</summary>
    {open && <>
      {(paths.length > studioPageSize || query) && <input type="search" aria-label={search} placeholder={search}
        value={query} onChange={event => { setQuery(event.currentTarget.value); setLimit(studioPageSize); }} />}
      {!matches.length && <p role="status">{t('noneMatch')}</p>}
      <ul className="studio-source-list">
        {matches.slice(0, limit).map(path => <li key={path}>
          <span className="studio-filename" title={readablePath(path)}>{nameOf(path)}</span>
          {remove && <button type="button" aria-label={studio('removeSource', { name: nameOf(path) })}
            onClick={() => remove(path)}>{studio('remove')}</button>}
        </li>)}
        {matches.length > limit && <li><button type="button" onClick={() => setLimit(n => n + studioPageSize)}>{t('showMoreFiles')}</button></li>}
      </ul>
    </>}
  </details>;
}

function DerushFolderItems({ entries, children }: {
  entries: IndexedVideoSource[]; children: (entry: IndexedVideoSource) => ReactNode;
}) {
  const { locale } = useLocale();
  const { t } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const [limit, setLimit] = useState(studioPageSize);
  return <>
    {entries.slice(0, limit).map(children)}
    {entries.length > limit && <button type="button" className="derush-more-sources"
      onClick={() => setLimit(n => n + studioPageSize)}>{t('showMoreFiles')}</button>}
  </>;
}

function StudioFolderItems({ paths, selected, toggle }: {
  paths: string[]; selected: Set<string>; toggle: (paths: string[], checked: boolean) => void;
}) {
  const { locale } = useLocale();
  const { t } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const [limit, setLimit] = useState(studioPageSize);
  return <>
    {paths.slice(0, limit).map(path => <label key={path} title={readablePath(path)} className="studio-source-option">
      <input type="checkbox" checked={selected.has(shotSourceKey(path))} onChange={event => toggle([path], event.currentTarget.checked)} />
      <span>{nameOf(path)}</span>
    </label>)}
    {paths.length > limit && <button type="button" onClick={() => setLimit(n => n + studioPageSize)}>{t('showMoreFiles')}</button>}
  </>;
}

function ShotIssues({ errors, selected, exclude, dismiss }: {
  errors: ShotIssue[]; selected: string[]; exclude: (paths: string[]) => void; dismiss: () => void;
}) {
  const { locale } = useLocale();
  const { t, count } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const groups = useMemo(() => {
    const result = new Map<string, ShotIssue & { paths: string[] }>();
    for (const error of errors) {
      const key = JSON.stringify([error.message, error.fallback]);
      const group = result.get(key) ?? { ...error, paths: [] };
      if (error.path) group.paths.push(error.path);
      result.set(key, group);
    }
    return [...result.values()].sort((a, b) => Number(b.message === 'mediaPreviewDenied') - Number(a.message === 'mediaPreviewDenied'));
  }, [errors]);
  const selectedKeys = new Set(selected.map(shotSourceKey));
  const renderGroup = ({ paths, message, fallback }: typeof groups[number], index: number) => {
      const denied = message === 'mediaPreviewDenied' && paths.length > 0;
      const affected = denied ? paths.filter(path => selectedKeys.has(shotSourceKey(path))) : [];
      return <div key={index}>
        {denied ? <>
          <strong>{count('unavailableOne', 'unavailableOther', paths.length)}</strong>
          <p>{t('unavailableHelp')}</p>
        </> : <OperationErrorContent error={message} fallback={fallback} />}
        {!!paths.length && <div className="analysis-controls">
          {!!affected.length && <button type="button" className="derush-exclude" onClick={() => exclude(affected)}>
            {t('excludeUnavailable', { count: affected.length })}
          </button>}
          {paths.length === 1 ? <span title={readablePath(paths[0]!)}>{nameOf(paths[0]!)}</span> : <FileDetails paths={paths} />}
        </div>}
      </div>;
  };
  return <section className="derush-problems" role="alert">
    <button type="button" className="derush-dismiss" title={t('dismissReport')} aria-label={t('dismissReport')} onClick={dismiss}>×</button>
    {groups.slice(0, 2).map(renderGroup)}
    {groups.length > 2 && <details className="derush-more-errors">
      <summary>{t('otherIssues', { count: groups.length - 2 })}</summary>
      {groups.slice(2).map(renderGroup)}
    </details>}
  </section>;
}

function ShotWorkspace({ enabled, projectPath, project, sessionId, projectSessionId, media, libraryLoaded, catalogueVersion, onInsert, onAnalyzed, indexed, library, onLibraryRemoved, onLibraryAuthorized, onSemanticCount, onRefreshLibrary, onOpenCutsSettings, settingsOpen, mediaVersion }: {
  catalogueVersion: number;
  enabled: boolean; projectPath?: string; sessionId: string; projectSessionId?: string; media: MediaReference[]; libraryLoaded: boolean; onInsert?: InsertShots;
  project?: ProjectDocument;
  mediaVersion?: string | null;
  onAnalyzed: (result: IndexedShot) => void;
  onRefreshLibrary: () => void;
  indexed: IndexedShot[];
  library: IndexedVideoSource[];
  onLibraryRemoved: (sources: string[]) => void;
  onLibraryAuthorized: (sources: string[]) => void;
  onSemanticCount: (source: string, count: number, tags?: boolean) => void;
  onOpenCutsSettings: (section?: 'cuts' | 'images') => void;
  settingsOpen: boolean;
}) {
  const { t: ui, duration, seconds, percent } = useInterfaceLocalizer();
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
  const [checkedSources, setCheckedSources] = useState<string[] | null>(null);
  const [retiredSelection, setRetiredSelection] = useState<string[]>([]);
  const librarySelection = useMemo(() => showRetired ? retiredSelection : checkedSources ?? [],
    [showRetired, retiredSelection, checkedSources]);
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
  const [modelIssue, setModelIssue] = useState(false);
  const [detectCuts, setDetectCuts] = useState(true);
  const [enrichVisual, setEnrichVisual] = useState(true);
  const [indexContent, setIndexContent] = useState(false);
  const [indexWd, setIndexWd] = useState(false);
  const selectStages = (preset: 'cutsOnly' | 'cutsMotion' | 'allStages') => {
    setDetectCuts(true);
    setEnrichVisual(preset !== 'cutsOnly');
    setIndexContent(preset === 'allStages');
    setIndexWd(preset === 'allStages');
  };
  const presets = {
    cutsOnly: detectCuts && !enrichVisual && !indexContent && !indexWd,
    cutsMotion: detectCuts && enrichVisual && !indexContent && !indexWd,
    allStages: detectCuts && enrichVisual && indexContent && indexWd,
  };
  const engine = shotEngine(method, hardware, tools);
  const engineError = tools ? shotEngineError(engine, tools) : null;
  const thresholds = shotSensitivities[method];
  const activePreset = customProfile ? -1 : thresholds.indexOf(threshold);
  const validThreshold = Number.isInteger(threshold) && threshold >= 1 && threshold <= 100;
  const [source, setSource] = useState(saved?.selectedSource ?? indexed[0]?.source ?? '');
  const [reviewing, setReviewing] = useState<string>();
  const browsingSource = useRef<string | undefined>(undefined);
  const [sceneLibrary, setSceneLibrary] = useState(readSceneLibrary);
  const [storageFailed, setStorageFailed] = useState(false);
  const saveLibrary = (value: SceneLibrary) => {
    setSceneLibrary(value);
    try { localStorage.setItem(BOARD_STORAGE, JSON.stringify(value)); setStorageFailed(false); }
    catch { setStorageFailed(true); }
  };
  const [selected, setSelected] = useState<number | null>(saved?.selectedScene ?? null);
  const [searchSelection, setSearchSelection] = useState(0);
  const revealSearchResult = () => {
    setShowRetired(false);
    setReviewing(undefined);
    setSearchSelection(previous => previous + 1);
  };
  const [openFolders, setOpenFolders] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem('amv-derush-open-folders:global') ?? '[]');
      return Array.isArray(saved) ? saved.filter((path): path is string => typeof path === 'string') : [];
    }
    catch { return []; }
  });
  const [progress, setProgress] = useState<{ index: number; data?: ShotProgress; semantic?: SemanticProgress | null; tags?: boolean; restoring?: boolean; authorizing?: boolean; checking?: boolean; reviewOnly?: boolean; eta?: number; device?: string; pass?: { position: number; total: number }; step?: number; steps?: number }>();
  const [started, setStarted] = useState(0);
  const [batchReading, setBatchReading] = useState<{ completed: number; failed: number; eta?: number }>();
  const [errors, setErrors] = useState<ShotIssue[]>([]);
  const reportId = useRef<number | undefined>(undefined);
  const [notice, setNotice] = useState('');
  const clearReport = () => {
    if (reportId.current !== undefined) dismissAnalysisNotice(reportId.current);
    reportId.current = undefined;
    setErrors([]);
    setNotice('');
    setModelIssue(false);
  };
  const [choosing, setChoosing] = useState(false);
  const [inserting, setInserting] = useState(false);
  const insertionPending = useRef(false);
  const job = useAnalysisJob(cancelVideoShots);
  const restoreRequested = useRef(false);
  useEffect(() => { writeGlobalDerushState({
    sources: paths, threshold, engine, hardware, selectedSource: source, selectedScene: selected ?? 0,
  }); }, [paths, threshold, engine, hardware, source, selected]);
  useEffect(() => {
    // A catalogue read never needs to start OpenCV, PyTorch or NVDEC.
    setTools(undefined);
    setToolsError('');
  }, [method, hardware, settingsOpen, mediaVersion]);
  const projectVideos = useMemo(() => media.filter(isProjectVideo), [media]);
  const opened = useMemo(() => {
    const active = new Set(library.filter(item => item.authorized && item.status === 'ready' && !item.retired)
      .map(item => normalizeMediaPath(item.source)));
    return indexed.filter(item => active.has(normalizeMediaPath(item.source)));
  }, [library, indexed]);
  const result = opened.find((entry) => entry.source === source);
  // An explicitly empty checkbox selection must never silently resume an old batch.
  const selectedPaths = checkedSources ?? paths;
  const pathsToIndex = useMemo(() => pathsRequiringShotIndex(selectedPaths, library, threshold, engine, cutSettingsChanged),
    [selectedPaths, library, threshold, engine, cutSettingsChanged]);
  const libraryByKey = useMemo(() => new Map(library.map((entry) => [shotSourceKey(entry.source), entry])), [library]);
  const remainingProjectVideos = useMemo(() => {
    const selected = new Set(selectedPaths.map(shotSourceKey));
    return projectVideos.map(item => item.path).filter(path => {
      const key = shotSourceKey(path);
      const entry = libraryByKey.get(key);
      return !selected.has(key) && !entry?.retired && entry?.status !== 'missing';
    });
  }, [projectVideos, selectedPaths, libraryByKey]);
  const reviewSource = libraryByKey.get(shotSourceKey(source));
  const canReview = enabled && !settingsOpen && !showRetired && !job.busy && !choosing && result &&
    reviewSource?.authorized && reviewSource.status === 'ready' && !reviewSource.retired;
  const reviewingPassage = Boolean(canReview && reviewing === source);
  const relinkTarget = libraryMenu?.paths.length === 1 ? libraryMenu.paths[0] : undefined;
  const relinkEntry = relinkTarget ? libraryByKey.get(shotSourceKey(relinkTarget)) : undefined;
  const cutTargets = useMemo(() => new Set(pathsToIndex), [pathsToIndex]);
  const analysisTargets = useMemo(() => selectedPaths.filter((path) => {
    const entry = libraryByKey.get(shotSourceKey(path));
    return !entry?.retired && entry?.status !== 'missing'
      && needsVideoAnalysis(entry, detectCuts && cutTargets.has(path), enrichVisual, indexContent, indexWd);
  }), [selectedPaths, libraryByKey, detectCuts, cutTargets, enrichVisual, indexContent, indexWd]);
  const needsCuts = detectCuts && analysisTargets.some((path) => cutTargets.has(path));
  const unavailable = useMemo(() => selectedPaths.filter(path => {
    const item = libraryByKey.get(shotSourceKey(path));
    return item?.retired || item?.status === 'missing';
  }), [selectedPaths, libraryByKey]);
  const withoutCuts = !detectCuts ? selectedPaths.filter(path => {
    const entry = libraryByKey.get(shotSourceKey(path));
    return !entry?.retired && entry?.status !== 'missing' && entry?.status !== 'ready';
  }).length : 0;
  const scene = selected === null ? undefined : result?.scenes[selected];

  useEffect(() => () => {
    const batch = semanticBatch.current;
    if (!batch) return;
    batch.cancelled = true;
    semanticBatch.current = null;
    setAnalysisTask('semantic-library', null);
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

  const authorizeLibrarySelection = async (targets: string[], unavailable: Set<string>) => {
    const projectPaths = new Set(projectVideos.map(({ path }) => shotSourceKey(path)));
    const registered = [...new Set(targets.flatMap((path) => {
      const key = shotSourceKey(path);
      const entry = libraryByKey.get(key);
      if (entry && entry.status !== 'missing') return [entry.source];
      return projectPaths.has(key) ? [path] : [];
    }))];
    if (!registered.length) return true;
    const response = await authorizeDerushSources(sessionId, registered, locale, projectSessionId);
    if (!response) return false;
    if (response !== true) for (const path of response.unavailable) unavailable.add(shotSourceKey(path));
    const approved = registered.filter(path => !unavailable.has(shotSourceKey(path)));
    if (approved.some((path) => !libraryByKey.get(shotSourceKey(path))?.authorized)) {
      restoreRequested.current = true;
      onLibraryAuthorized(approved);
    }
    return true;
  };

  const indexSemanticSources = async (requested: string[]) => {
    if (semanticBatch.current || job.busy) return;
    const ready = [...new Set(requested)].filter((path) => {
      const entry = libraryByKey.get(shotSourceKey(path));
      return entry?.status === 'ready' && !entry.retired;
    });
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
    const inaccessible = new Set<string>();
    const stopIndexing = () => {
      if (batch.cancelled || batch.finished) return;
      batch.cancelled = true;
      setAnalysisTask('semantic-library', { kind: 'shots', label: ui('cancelling') });
      requestCancellation(batch, cancelSemanticJob);
    };
    setAnalysisTask('semantic-library', { kind: 'shots', label: ui('checkingMedia'), cancel: stopIndexing });
    try {
      if (!await authorizeLibrarySelection(targets, inaccessible)) batch.cancelled = true;
    } catch (cause) {
      if (!batch.cancelled) failures.push(presentOperationError(errorMessage(cause, ''), ui('semanticAnalysisFailed'), locale).summary);
      batch.cancelled = true;
    }
    for (const [index, path] of targets.entries()) {
      if (batch.cancelled) break;
      if (inaccessible.has(shotSourceKey(path))) {
        failures.push(nameOf(path));
        continue;
      }
      const sample = contentProgress();
      const publishProgress = (progress?: SemanticProgress) => {
        if (batch.cancelled || batch.finished) return;
        const ratio = sample(progress);
        if (ratio === undefined) return;
        setAnalysisTask('semantic-library', {
          kind: 'shots',
          ratio: batchProgress(index, ratio, targets.length),
          label: `${semanticStage(ui, progress)} · ${nameOf(path)}`,
          completed: index,
          total: targets.length,
          cancel: stopIndexing,
        });
      };
      publishProgress();
      try {
        const authorized = await allowVideoPreview(path, sessionId);
        if (batch.cancelled) break;
        const output = await indexVideoContent(ui, authorized, sessionId, batch, publishProgress);
        if (batch.cancelled) break;
        onSemanticCount(authorized, output.count);
        const expected = libraryByKey.get(shotSourceKey(path))?.count ?? 0;
        if (output.count < expected) {
          failures.push(ui('usableSemanticShots', { value1: nameOf(path), value2: output.count, value3: expected }));
        } else completed++;
      } catch (cause) {
        if (!batch.cancelled) failures.push(`${nameOf(path)} — ${presentOperationError(errorMessage(cause, ''), ui('semanticAnalysisFailed'), locale).summary}`);
      }
    }
    if (semanticBatch.current !== batch) return;
    const wasCancelled = batch.cancelled && !failures.length;
    batch.finished = true;
    semanticBatch.current = null;
    setSemanticBusy(false);
    setAnalysisTask('semantic-library', null);
    const skipped = unavailable ? ui('skippedSources', { count: unavailable }) : '';
    const message = wasCancelled ? ui('semanticCancelledSummary', { value1: completed, value2: targets.length, value3: skipped })
      : failures.length ? ui('semanticPartialSummary', { value1: completed, value2: targets.length, value3: failures.length, value4: skipped })
        : ui('semanticCompleteSummary', { value1: completed, value2: skipped });
    setSemanticMessage(failures.length ? '' : message);
    if (wasCancelled) publishAnalysisNotice({ state: 'cancelled', message, shownInShots: true }, 4500);
    else if (failures.length) publishAnalysisNotice({ state: 'error', message, details: failures.join('\n') });
    else publishAnalysisNotice({ state: 'completed', message, shownInShots: true }, 5000);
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
        saveLibrary(updateSceneSources(sceneLibrary, removed));
        setSemanticMessage(ui('removedIndexedSummary', { count: result.removed, details: '' }));
      } else {
        await setDerushRetired(targets, action === 'retire');
        setSemanticMessage(ui(action === 'retire' ? 'derushRetiredStatus' : 'derushRestoredStatus'));
      }
      setCheckedSources((current) => current && withoutShotSources(current, removed));
      setRetiredSelection(current => withoutShotSources(current, removed));
      clearReport();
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
      saveLibrary(updateSceneSources(sceneLibrary, [previous], replacement));
      setPaths((current) => current.map((path) => shotSourceKey(path) === shotSourceKey(previous) ? replacement : path));
      setCheckedSources(current => current && current.map(path => shotSourceKey(path) === shotSourceKey(previous) ? replacement : path));
      setRetiredSelection(current => current.map(path => shotSourceKey(path) === shotSourceKey(previous) ? replacement : path));
      clearReport();
      setSemanticMessage(ui('derushRelinkedStatus'));
    } catch (cause) {
      setErrors((current) => [...current, { message: errorMessage(cause, ''), fallback: ui('analysisFailed') }]);
    } finally {
      setChoosing(false);
      onRefreshLibrary();
    }
  };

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
    clearReport();
    setPaths([...new Map(sources.map((path) => [shotSourceKey(path), path])).values()]);
    setCheckedSources(null);
  };

  const analyze = async (sources: string[], sensitivity = threshold, libraryOnly = false, startUs?: number, restoreSavedScene = false, force = false, combined = false, reviewOnly = false) => {
    if (semanticBatch.current) return;
    const task = job.begin();
    if (!task) return;
    // Keep the focused shot until a new index actually opens. A refusal or
    // cancelled read must also preserve the saved position for next time.
    clearReport();
    setStarted(performance.now());
    setBatch(sources);
    setBatchReading(undefined);
    const issues: ShotIssue[] = [];
    const failures: string[] = [];
    const estimateBatch = estimateBatchTime();
    type ContentTarget = { path: string; authorized: string; index: number; count: number };
    const wdTargets: ContentTarget[] = [];
    const semanticTargets: ContentTarget[] = [];
    const failedSources = new Set<string>();
    let completed = 0;
    let succeeded = 0;
    let modelsSkipped = false;
    const skipModel = (message: string) => {
      modelsSkipped = true;
      setModelIssue(true);
      failures.push(message);
      issues.push({ message, fallback: message });
    };
    let previewSource = source;
    let autoPreviewed = false;
    let previewScene: number | null = null;
    browsingSource.current = undefined;
    let frameBatch: string | undefined;
    let preparing: Promise<void> | undefined;
    // Keep at most one CPU extraction in flight. Optional preparation failures
    // are handled by the normal model pass, with the original error reporting.
    const prepareFrames = async (authorized: string) => {
      await preparing;
      if (task.cancelled) return;
      frameBatch ??= crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const preparation: Job = { requestId, cancelled: false };
      task.preparation = preparation;
      preparing = runSemanticJob(requestId, { kind: 'prepare_frames', source: authorized, frame_batch: frameBatch }, sessionId)
        .then(() => undefined, () => undefined)
        .finally(() => {
          preparation.requestId = undefined;
          task.preparation = undefined;
        });
    };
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
      failures.push(`${nameOf(path)} — ${presentOperationError(message, fallback, locale).summary}`);
      issues.push({ path, message, fallback });
    };
    const recordFailure = (path: string, cause: unknown, fallback: string) => {
      const code = errorMessage(cause, '');
      const message = code === 'wdTooManyShots' || code === 'wdNoFrames' || code === 'wdSourceChanged'
        || code === 'wdCacheFull' || code === 'wdModelMissing' ? ui(code) : code;
      record(path, message, fallback);
    };
    try {
      const inaccessible = new Set<string>();
      if (!restoreSavedScene) setProgress({ index: 0, authorizing: true });
      if (!libraryOnly) setAnalysisTask('shots', { kind: 'shots', label: ui('checkingMedia'), cancel: job.stop });
      if (!restoreSavedScene && !await authorizeLibrarySelection(sources, inaccessible)) {
        task.cancelled = true;
        return;
      }
      if (task.cancelled) return;
      if (!libraryOnly) {
        setProgress(undefined);
        setAnalysisTask('shots', { kind: 'shots', label: ui('prepareAnalysis'), cancel: job.stop });
      }
      const needsNewCuts = (path: string) => detectCuts && cutTargets.has(path);
      // Preserve the full selection for the report. Only accessible videos
      // can require detector startup or model diagnostics.
      const available = inaccessible.size ? sources.filter(path => !inaccessible.has(shotSourceKey(path))) : sources;
      let verifiedEngine = engine;
      if (available.length && method !== 'ffmpeg' && !libraryOnly && !reviewOnly && (force || available.some(needsNewCuts))) {
        setProgress({ index: 0, checking: true });
        setAnalysisTask('shots', { kind: 'shots', label: ui('checkingDetector'), cancel: job.stop });
        setToolsError('');
        try {
          const status = await visualStatusFor(method, hardware, Boolean(engineError || toolsError));
          if (task.cancelled) return;
          setTools(status);
          verifiedEngine = shotEngine(method, hardware, status);
          const reason = shotEngineError(verifiedEngine, status);
          if (reason) throw new Error(reason);
        } catch (cause) {
          if (task.cancelled) return;
          setToolsError(errorMessage(cause, ui('shotToolsUnavailable')));
          throw cause;
        }
      }
      let needsSemanticPass = combined && indexContent && available.some((path) => needsNewCuts(path)
        || needsContentAnalysis(libraryByKey.get(shotSourceKey(path))));
      if (needsSemanticPass) {
        const status = await semanticModelStatus();
        if (task.cancelled) return;
        if (!status.installed) {
          skipModel(ui('installSemanticToAnalyze'));
          needsSemanticPass = false;
        }
      }
      let wdVariant: WdVariant | undefined;
      if (combined && indexWd && available.some((path) => needsVideoAnalysis(
        libraryByKey.get(shotSourceKey(path)), needsNewCuts(path), false, false, true,
      ))) {
        const status = await wdTaggerStatus();
        if (task.cancelled) return;
        if (!status.selected || !status.models.some(({ variant, installed }) => variant === status.selected && installed)) {
          skipModel(ui('wdModelMissing'));
        } else wdVariant = status.selected;
      }
      const scanPass = !combined || available.some(path => needsNewCuts(path)
        || (enrichVisual && !libraryByKey.get(shotSourceKey(path))?.visual_ready));
      const passes = Number(scanPass) + Number(Boolean(wdVariant)) + Number(needsSemanticPass);
      let scanned = 0;
      const scanRatio = (index: number, ratio?: number) => {
        if (!scanPass) return undefined;
        // Motion can start a new progress counter for the same source.
        scanned = Math.max(scanned, batchProgress(index, ratio, sources.length) ?? 0);
        return scanned / Math.max(1, passes);
      };
      for (const [index, path] of sources.entries()) {
        if (task.cancelled) break;
        if (inaccessible.has(shotSourceKey(path))) {
          record(path, 'mediaPreviewDenied', ui('analysisFailed'));
          settle(path);
          continue;
        }
        const videoStarted = performance.now();
        const newCuts = !reviewOnly && (!combined || needsNewCuts(path));
        const previous = !newCuts || libraryOnly ? libraryByKey.get(shotSourceKey(path)) : undefined;
        const pathThreshold = previous?.threshold ?? sensitivity;
        const detector = previous?.engine ?? verifiedEngine;
        const estimate = estimateStageTime();
        setProgress({ index, restoring: libraryOnly, reviewOnly });
        if (!libraryOnly) setAnalysisTask('shots', { kind: 'shots', label: ui('indexingSource', { name: nameOf(path) }), completed, total: sources.length,
          ratio: scanRatio(index), cancel: job.stop });
        let contentQueued = false;
        try {
          const authorized = await allowVideoPreview(path, sessionId);
          if (task.cancelled) break;
          let next: ShotAnalysis | undefined;
          if (reviewOnly || newCuts || (enrichVisual && !previous?.visual_ready)) {
            task.cancel = cancelVideoShots;
            task.requestId = crypto.randomUUID();
            next = await analyzeVideoShots(authorized, sessionId, task.requestId, (data) => {
              if (task.cancelled || task.finished) return;
              const countingCuts = !data.visual && data.analyzed_us < data.end_us;
              const eta = estimate(data.visual ? 'visual' : 'cuts', data.analyzed_us, data.end_us, performance.now());
              setProgress({ index, data, eta, restoring: libraryOnly, reviewOnly, step: 1, steps: passes,
                device: data.cpu_decode ? t('sharedDecoding') : data.cpu_fallback ? ui('cpuDecodeFallback') : countingCuts
                  ? (!reviewOnly && detector.endsWith('_nvdec') ? (detector.includes('hybrid') ? ui('cudaAndNvdec') : 'NVDEC') : 'CPU') : undefined });
              if (!libraryOnly) setAnalysisTask('shots', { kind: 'shots', label: `${ui(reviewOnly ? 'reviewScanning' : data.metadata ? 'readingVideoMetadata' : data.visual ? 'motionAnalysis' : 'shotDetection')} · ${nameOf(path)}`,
                completed, total: sources.length, cancel: job.stop,
                ratio: scanRatio(index, !data.visual && data.end_us > 0 ? data.analyzed_us / data.end_us : undefined) });
            }, detector, pathThreshold, libraryOnly, force,
            reviewOnly ? { enrich: false, existingCuts: true, reviewOnly: true }
              : combined ? { enrich: enrichVisual, existingCuts: !newCuts, autoDecode: hardware === 'auto' } : undefined);
            task.requestId = undefined;
            if (task.cancelled) break;
            onAnalyzed({ ...next, threshold: pathThreshold, originalPath: path });
            // Avoid mounting a new decoder and saving a new position for every
            // short clip. Keep the first preview usable while the batch runs.
            if (!browsingSource.current) previewSource = next.source;
            const restoredIndex = startUs !== undefined ? next.scenes.findIndex((scene) => scene.start_us === startUs)
              : restoreSavedScene && path === saved?.selectedSource
                ? Math.min(saved.selectedScene, next.scenes.length - 1) : 0;
            previewScene = next.scenes.length && restoredIndex >= 0 ? restoredIndex : null;
            if (libraryOnly && startUs !== undefined && restoredIndex < 0) {
              // A stale search hit must never offer the first shot for insertion.
              setSource(next.source);
              setSelected(null);
              record(path, createLocalizer(locale, derushMessages).t('offline'), ui('positionUnavailable'));
            } else if (!browsingSource.current && (!autoPreviewed || index === sources.length - 1)) {
              autoPreviewed = true;
              setSource(next.source);
              setSelected(previewScene);
              if (libraryOnly && startUs !== undefined) revealSearchResult();
            } else if (browsingSource.current && shotSourceKey(browsingSource.current) === shotSourceKey(next.source)) {
              const count = next.scenes.length;
              setSelected(current => current !== null && current >= count ? null : current);
            }
            if (combined && enrichVisual && !next.visual_ready) {
              record(path, next.visual_warning ?? '', ui('visualMetricsUnavailable'));
            }
          }
          const count = next?.scenes.length ?? previous?.count ?? 0;
          const target = { path, authorized, index, count };
          if (wdVariant && (next ? analyzedWdCount(next) : previous?.wd_count ?? 0) < count) {
            wdTargets.push(target);
            contentQueued = true;
          }
          if (needsSemanticPass && (next?.semantic_count ?? previous?.semantic_count ?? 0) < count) {
            semanticTargets.push(target);
            contentQueued = true;
            if (next && sources.length > 1 && count <= 24 && next.scenes[count - 1]!.end_us <= 32_000_000
              && wdTargets[wdTargets.length - 1] === target && analyzedWdCount(next) === 0 && !next.semantic_count) {
              await prepareFrames(authorized);
            }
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

      if (!task.cancelled && autoPreviewed && !browsingSource.current) {
        setSource(previewSource);
        setSelected(previewScene);
      }
      // Run each model in a pass so workers can be reused within the existing VRAM policy.
      const needsSemantic = new Set(semanticTargets.map(({ path }) => path));
      const needsBoth = new Set(wdTargets.map(({ path }) => path).filter((path) => needsSemantic.has(path)));
      await preparing;
      if (needsBoth.size > 0) frameBatch ??= crypto.randomUUID();
      for (const [targets, variant] of [[wdTargets, wdVariant], [semanticTargets, undefined]] as const) {
        const tags = variant !== undefined;
        const pass = Number(scanPass) + Number(!tags && wdTargets.length > 0);
        const totalPasses = Number(scanPass) + Number(wdTargets.length > 0) + Number(semanticTargets.length > 0);
        for (const [position, { path, authorized, index, count }] of targets.entries()) {
          if (task.cancelled) break;
          const estimate = estimateStageTime();
          const sample = contentProgress();
          const report = (data?: SemanticProgress) => {
            if (task.cancelled || task.finished) return;
            const ratio = sample(data);
            if (ratio === undefined) return;
            const eta = data ? estimate(data.stage, data.completed, data.total, performance.now()) : undefined;
            setProgress({ index, semantic: data ?? null, tags, eta, pass: { position: position + 1, total: targets.length }, step: pass + 1, steps: totalPasses });
            setAnalysisTask('shots', { kind: 'shots', label: `${semanticStage(ui, data, tags)} · ${nameOf(path)}`,
              completed, total: sources.length, ratio: batchProgress(pass, (position + ratio) / targets.length, totalPasses), cancel: job.stop });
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
              issues.push({ message, fallback: message });
              reportBatch();
            }
          } catch (cause) {
            if (!task.cancelled) recordFailure(path, cause, ui('analysisFailed'));
          }
          if (!task.cancelled && (!tags || !needsSemantic.has(path))) settle(path);
        }
      }

      const preview = wdTargets.find(({ authorized }) => shotSourceKey(authorized) === shotSourceKey(browsingSource.current ?? previewSource));
      if (preview && !task.cancelled) {
        const entry = libraryByKey.get(shotSourceKey(preview.path));
        const reindexed = detectCuts && cutTargets.has(preview.path);
        const previewThreshold = reindexed ? sensitivity : entry?.threshold ?? sensitivity;
        const previewEngine = reindexed ? verifiedEngine : entry?.engine ?? verifiedEngine;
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
        failures.push(presentOperationError(failure, ui('indexingFailed'), locale).summary);
        issues.push({ message: failure, fallback: ui('indexingFailed') });
      }
    } finally {
      task.requestId = undefined;
      task.finished = true;
      if (frameBatch) {
        await preparing;
        await runSemanticJob(crypto.randomUUID(), { kind: 'release_frames', frame_batch: frameBatch }, sessionId)
          .catch(() => undefined);
      }
      setErrors(issues);
      // A batch already has a dismissible summary. Opening a single saved source
      // has no global report, so its cancellation stays in the library.
      setNotice(libraryOnly && task.cancelled ? ui('operationInterrupted') : '');
      if (!libraryOnly && sources.length) {
        onRefreshLibrary();
        if (combined && detectCuts && !task.cancelled && !failures.length) setCutSettingsChanged(false);
        if (task.cancelled) {
          reportId.current = publishAnalysisNotice({ state: 'cancelled', message: ui('analysisCancelledSummary', { value1: completed, value2: sources.length }) }, 4500);
        }
        else if (failures.length) reportId.current = publishAnalysisNotice({
          state: 'error',
          shownInShots: issues.length > 0,
          message: modelsSkipped ? t('skippedModels') : failedSources.size ? ui('analysisBatchOutcome', { done: succeeded, failed: failedSources.size })
            : ui('analysisPartialSummary', { value: failures.length }),
          details: issues.every(issue => issue.message === 'mediaPreviewDenied') ? undefined : failures.join('\n'),
        }, 6500);
        else reportId.current = publishAnalysisNotice({ state: 'completed', message: ui('analysisCompleteSummary', { value: completed }) }, 5000);
      }
      setProgress(undefined);
      if (!libraryOnly) setAnalysisTask('shots', null);
      job.finish();
    }
  };

  const restoreIndex = useEffectEvent((entry: IndexedVideoSource) => {
    void analyze([entry.source], entry.threshold, true, undefined, true);
  });
  useEffect(() => {
    if (!enabled || !library.length || restoreRequested.current) return;
    const ready = library.filter((entry) => entry.status === 'ready' && entry.authorized && !entry.retired);
    const entry = saved?.selectedSource
      ? ready.find((item) => shotSourceKey(item.source) === shotSourceKey(saved.selectedSource))
      : ready[0];
    if (!entry) return;
    restoreRequested.current = true;
    restoreIndex(entry);
  }, [enabled, library, saved]);

  // Both the player and the board import into the same timeline. Keep one
  // lock until the project has accepted or rejected the complete selection.
  const insertShots: InsertShots | undefined = onInsert && (async (...args) => {
    if (insertionPending.current) throw new Error(t('addingToTimeline'));
    insertionPending.current = true;
    setStarted(performance.now());
    setInserting(true);
    try { await onInsert(...args); }
    finally {
      insertionPending.current = false;
      setInserting(false);
    }
  });
  const insert = async () => {
    if (!scene || !result || !insertShots) return;
    setNotice('');
    try {
      await insertShots(result.originalPath, scene);
      setNotice(ui('shotInserted'));
    } catch (cause) { setNotice(errorMessage(cause, ui('insertFailed'))); }
  };
  const excludeFiles = (removed: string[]) => {
    const remaining = withoutShotSources(selectedPaths, removed);
    if (checkedSources) {
      setCheckedSources(remaining);
      setPaths(current => withoutShotSources(current, removed));
    }
    else setPaths(remaining);
    const keys = new Set(removed.map(shotSourceKey));
    const unresolved = errors.filter(error => !error.path || !keys.has(shotSourceKey(error.path)));
    if (!unresolved.length) clearReport();
    else {
      if (reportId.current !== undefined) dismissAnalysisNotice(reportId.current);
      setErrors(unresolved);
    }
  };
  const selectScene = (index: number, path = source) => {
    if (job.busy) browsingSource.current = path;
    setReviewing(undefined);
    setSelected(index);
  };

  const sortedFolders = useMemo(() => {
    const folders = new Map<string, IndexedVideoSource[]>();
    const query = filter.trim().toLowerCase();
    for (const entry of visibleLibrary) {
      if (!entry.source.toLowerCase().includes(query)) continue;
      const folder = folderOf(entry.source);
      const group = folders.get(folder);
      if (group) group.push(entry);
      else folders.set(folder, [entry]);
    }
    for (const entries of folders.values()) entries.sort((a, b) => sourceCollator.compare(nameOf(a.source), nameOf(b.source)));
    return [...folders].sort(([a], [b]) => sourceCollator.compare(nameOf(a), nameOf(b)));
  }, [filter, visibleLibrary]);
  const switchLibrary = (retired: boolean) => {
    setShowRetired(retired);
    setRetiredSelection([]);
    setSemanticMessage('');
    setFilter('');
    clearReport();
    setLibraryMenu(undefined);
  };
  const setGroupSelection = (paths: string[], checked: boolean) => {
    clearReport();
    if (showRetired) {
      setRetiredSelection(current => toggleStudioSources(current, paths, checked));
      return;
    }
    setCheckedSources(current => toggleStudioSources(current ?? [], paths, checked));
  };
  const selectionLocked = job.busy || choosing || semanticBusy || inserting;
  const toggleFolder = (folder: string) => setOpenFolders((current) => {
    const next = current.includes(folder) ? current.filter((item) => item !== folder) : [...current, folder];
    try { localStorage.setItem('amv-derush-open-folders:global', JSON.stringify(next)); } catch { /* Optional UI preference. */ }
    return next;
  });
  return <div className="derush-library">
    {inserting && <div className="derush-run derush-progress">
      <div role="status">{t('addingToTimeline')} · <AnalysisElapsed started={started} /></div>
    </div>}
    {job.busy && <div className="derush-run derush-progress">
      <div role="status">
        {!job.cancelling && progress?.steps && progress.steps > 1 && <strong>{t('stepCount', { current: progress.step ?? 1, total: progress.steps })} · </strong>}
        {job.cancelling ? ui('cancelling') : progress?.authorizing ? ui('checkingMedia') : progress?.checking ? ui('checkingDetector') : progress?.restoring ? ui('restoringIndex', { value: nameOf(batch[progress.index] ?? '') })
          : progress ? ui('videoProgress', { value1: progress.semantic !== undefined ? semanticStage(ui, progress.semantic, progress.tags) : ui(progress.reviewOnly ? 'reviewScanning' : progress.data?.metadata ? 'readingVideoMetadata' : progress.data?.visual ? 'motionAnalysis' : 'shotDetection'), value2: progress.pass?.position ?? progress.index + 1, value3: progress.pass?.total ?? batch.length, value4: nameOf(batch[progress.index] ?? '') }) : ui('prepareAnalysis')}
        {progress?.restoring || progress?.authorizing ? <> · <AnalysisElapsed started={started} /></> : <div className="analysis-controls">
          {progress?.semantic?.total ? <>
            <progress value={progress.semantic.completed} max={progress.semantic.total} aria-label={ui('stageProgress')} />
            <small>{progress.semantic.completed}/{progress.semantic.total} {progress.semantic.stage === 'frames' || progress.tags ? ui('shotsChecked') : ui('framesAnalyzed')}</small>
          </> : progress?.data && !progress.data.visual && progress.data.end_us > 0
            ? <progress value={progress.data.analyzed_us} max={progress.data.end_us} aria-label={ui('detectionProgress')} />
            : <progress aria-label={ui('analysisInProgress')} />}
          <AnalysisElapsed started={started} />
          {!!batch.length && !modelIssue && <small>{ui('analysisBatchOutcome', { done: batchReading?.completed ?? 0, failed: batchReading?.failed ?? 0 })}</small>}
          {!job.cancelling && progress?.device && <small>{progress.device}</small>}
          {!job.cancelling && (progress?.eta !== undefined
            ? <small>{ui('stageTimeRemaining')}{' '}{duration(progress.eta)}</small>
            : batchReading?.eta === undefined && !progress?.steps && <small>{ui('estimating')}</small>)}
          {!job.cancelling && batchReading?.eta !== undefined &&
            <small>{ui('batchTimeRemaining')}{' '}{duration(batchReading.eta)}</small>}
        </div>}
      </div>
      <button type="button" disabled={job.cancelling} onClick={job.stop}>{ui('cancel')}</button>
    </div>}
    <aside aria-label={ui('librarySources')}>
      <h3>{ui('library')}</h3>
      <p>{count('sourceOne', 'sourceOther', visibleLibrary.length)} · {count('shotOne', 'shotOther', libraryCounts.shots)} · {count('indexedShotOne', 'indexedShotOther', libraryCounts.indexed)}</p>
      <label className="derush-retired-toggle"><input type="checkbox" disabled={selectionLocked} checked={showRetired}
        onChange={(event) => switchLibrary(event.currentTarget.checked)} /> {ui('derushShowRetired')}</label>
      {showRetired && !visibleLibrary.length && <p>{ui('derushNoRetired')}</p>}
      <input type="search" aria-label={ui('filterSources')} placeholder={ui('searchFolderOrEpisode')}
        value={filter} onChange={(event) => setFilter(event.currentTarget.value)} />
      {filter.trim() && !sortedFolders.length && libraryLoaded && <p role="status">{t('noneMatch')}</p>}
      {!showRetired && sortedFolders.length > 0 && !librarySelection.length && !result &&
        <p className="derush-library-hint">{t('libraryHint')}</p>}
      {!!librarySelection.length && <p className="derush-selection-count" aria-live="polite">{count('selectedSourceOne', 'selectedSourceOther', librarySelection.length)}</p>}
      {sortedFolders.map(([folder, entries]) => {
        const folderSources = entries.map((entry) => entry.source);
        const checked = folderSources.every((path) => selectedLibraryPaths.has(path));
        const mixed = !checked && folderSources.some((path) => selectedLibraryPaths.has(path));
        const expanded = Boolean(filter.trim()) || openFolders.includes(folder);
        return <section key={folder} className="derush-source-group" onContextMenu={(event) => openLibraryMenu(event, folderSources, true)}>
          <div className="derush-source-group-header">
            <input type="checkbox" disabled={selectionLocked} aria-label={ui('selectFolderSources', { value: nameOf(folder) })} checked={checked}
              ref={(element) => { if (element) element.indeterminate = mixed; }}
              onChange={(event) => setGroupSelection(folderSources, event.currentTarget.checked)} />
            <button type="button" className="derush-folder-toggle" aria-expanded={expanded} title={readablePath(folder)}
              disabled={Boolean(filter.trim())}
              onClick={() => toggleFolder(folder)}>{expanded ? '▾' : '▸'} {nameOf(folder) || folder} · {count('sourceOne', 'sourceOther', entries.length)} · {count('shotOne', 'shotOther', entries.reduce((sum, entry) => sum + entry.count, 0))}</button>
            <button type="button" className="derush-source-menu-trigger" aria-label={ui('actionsFor', { value: nameOf(folder) })}
              title={ui('folderActions')} onClick={(event) => openLibraryMenu(event, folderSources, true)}>⋯</button>
          </div>
          {expanded && <DerushFolderItems key={filter} entries={entries}>{entry => <div key={entry.source}
            className="derush-source-row" onContextMenu={(event) => openLibraryMenu(event, [entry.source])}>
            <input type="checkbox" disabled={selectionLocked} aria-label={ui('selectItem', { value: nameOf(entry.source) })} checked={selectedLibraryPaths.has(entry.source)}
              onChange={(event) => setGroupSelection([entry.source], event.currentTarget.checked)} />
            <button type="button" className="derush-source-open" aria-pressed={entry.source === source}
              title={ui('semanticShotsSummary', { value1: readablePath(entry.source), value2: entry.semantic_count, value3: entry.count })}
              disabled={selectionLocked || entry.status !== 'ready' || entry.retired} onClick={() => void analyze([entry.source], entry.threshold, true)}>
              {nameOf(entry.source)} · {entry.status === 'missing' ? ui('sourceMissing') : entry.status === 'stale' ? ui('needsReindex') : `${count('shotOne', 'shotOther', entry.count)} · ${ui('semanticShotCount', { count: entry.semantic_count })}`}
              {entry.status === 'ready' && !!entry.wd_count && ` · ${ui('wdShotCount', { count: entry.wd_count })}`}
              {!entry.authorized && !entry.retired && ` · ${ui('derushAccessNeeded')}`}
            </button>
            <button type="button" className="derush-source-menu-trigger" aria-label={ui('actionsFor', { value: nameOf(entry.source) })}
              title={ui('sourceActions')} onClick={(event) => openLibraryMenu(event, [entry.source])}>⋯</button>
          </div>}</DerushFolderItems>}
        </section>;
      })}
      {libraryMenu && <div className="derush-library-context-menu" role="menu" style={{ left: libraryMenu.x, top: libraryMenu.y }}
        onPointerDown={(event) => event.stopPropagation()} onContextMenu={(event) => event.preventDefault()}>
        <p>{count('sourceOne', 'sourceOther', libraryMenu.paths.length)}</p>
        {!showRetired && <>
          <button type="button" role="menuitem" disabled={selectionLocked}
            onClick={() => { const targets = libraryMenu.paths; setLibraryMenu(undefined); void indexSemanticSources(targets); }}>{ui('analyzeWithSiglip')}</button>
          <button type="button" role="menuitem" disabled={selectionLocked || !validThreshold || libraryMenu.paths.every((path) => libraryByKey.get(shotSourceKey(path))?.status === 'missing')}
            onClick={() => { const targets = libraryMenu.paths.filter((path) => libraryByKey.get(shotSourceKey(path))?.status !== 'missing'); setLibraryMenu(undefined); void analyze(targets, threshold, false, undefined, false, true); }}>{ui('reindexCurrentSettings')}</button>
        </>}
        {relinkTarget && relinkEntry && (relinkEntry.status === 'missing' || !relinkEntry.authorized) &&
          <button type="button" role="menuitem" disabled={selectionLocked}
            onClick={() => void relinkLibrarySource(relinkTarget)}>{ui('derushRelink')}</button>}
        <button type="button" role="menuitem" disabled={selectionLocked}
          onClick={() => void changeLibrarySources(libraryMenu.paths, showRetired ? 'restore' : 'retire')}>{ui(showRetired ? 'derushRestore' : 'derushRetire')}</button>
        <button type="button" role="menuitem" disabled={selectionLocked}
          onClick={() => void changeLibrarySources(libraryMenu.paths, 'trash')}>{ui('derushTrash')}</button>
      </div>}
    </aside>
    {showRetired && <section className="derush-content derush-retired" aria-label={t('retiredTitle')}>
      <h3>{t('retiredTitle')}</h3>
      <p>{t('retiredHelp')}</p>
      <div className="analysis-controls">
        <button type="button" disabled={selectionLocked} onClick={() => switchLibrary(false)}>{t('activeLibrary')}</button>
        <button type="button" disabled={selectionLocked || !retiredSelection.length}
          onClick={() => void changeLibrarySources(retiredSelection, 'restore')}>{ui('derushRestore')} ({retiredSelection.length})</button>
        <button type="button" disabled={selectionLocked || !retiredSelection.length}
          onClick={() => setRetiredSelection([])}>{ui('clearSelection')}</button>
      </div>
      {semanticMessage && <p role="status">{semanticMessage}</p>}
      {!!errors.length && <ShotIssues errors={errors} selected={retiredSelection}
        exclude={removed => setRetiredSelection(current => withoutShotSources(current, removed))} dismiss={clearReport} />}
      {!!retiredSelection.length && <SelectedFiles paths={retiredSelection} disabled={selectionLocked}
        remove={path => setRetiredSelection(current => withoutShotSources(current, [path]))} />}
    </section>}
    <div className="derush-content" hidden={showRetired}>
    <SemanticSearch sessionId={sessionId} source={result?.source} startUs={scene?.start_us} disabled={job.busy || choosing || inserting || !libraryLoaded}
      indexing={semanticBusy} library={library} catalogueVersion={catalogueVersion} onIndexSources={indexSemanticSources}
      onSelect={(path, startUs) => {
        const entry = libraryByKey.get(shotSourceKey(path));
        if (entry?.status !== 'ready' || !entry.authorized || entry.retired) return;
        if (path === source && result) {
          const index = result.scenes.findIndex((item) => item.start_us === startUs);
          if (index >= 0) { setSelected(index); revealSearchResult(); return; }
        }
        void analyze([path], entry.threshold, true, startUs);
      }} />
    {semanticMessage && <p role="status">{semanticMessage}</p>}
    <div className="analysis-controls derush-imports">
      <button disabled={selectionLocked} onClick={() => void choose(false)}>{ui('addVideos')}</button>
      <button disabled={selectionLocked} onClick={() => void choose(true)}>{ui('addFolderDialog')}</button>
      {!showRetired && checkedSources && paths.length > 0 && !checkedSources.length &&
        <button disabled={selectionLocked} onClick={() => { clearReport(); setCheckedSources(null); }}>{t('resumeSelection', { count: paths.length })}</button>}
      {!showRetired && librarySelection.length > 0 && <button type="button" disabled={job.busy || semanticBusy || choosing}
        onClick={() => stageSources(librarySelection)}>
        {ui('useLibrarySelection')}
      </button>}
      {!!remainingProjectVideos.length && <button disabled={selectionLocked || !libraryLoaded}
        onClick={() => stageSources([...selectedPaths, ...remainingProjectVideos])}>
        {ui('addProjectVideos')}
      </button>}
      <button className="derush-clear" disabled={selectionLocked || (!selectedPaths.length && !paths.length)}
        onClick={() => { stageSources([]); setSemanticMessage(''); }}>{ui('clearSelection')}</button>
    </div>
    <fieldset className="analysis-stage-options" disabled={job.busy || semanticBusy || choosing}>
      <legend>{ui('analysisStages')}</legend>
      <div className="derush-presets" role="group" aria-label={ui('analysisStages')}>
        {(['cutsOnly', 'cutsMotion', 'allStages'] as const).map(preset =>
          <button type="button" key={preset} aria-pressed={presets[preset]} onClick={() => selectStages(preset)}>{t(preset)}</button>)}
      </div>
      <div className="derush-stage-grid">
        {([
          ['detectShots', 'stageCuts', detectCuts, setDetectCuts],
          ['motionAndIntensity', 'stageMotion', enrichVisual, setEnrichVisual],
          ['contentSiglip', 'stageDescription', indexContent, setIndexContent],
          ['contentWd', 'stageTags', indexWd, setIndexWd],
        ] as const).map(([label, hint, checked, setChecked]) =>
          <div className="derush-stage" key={label}>
            <label><input type="checkbox" checked={checked} onChange={(event) => setChecked(event.currentTarget.checked)} />{ui(label)}</label>
            <HelpTip text={t(hint)} />
          </div>)}
      </div>
    </fieldset>
    {!job.busy && <div className="analysis-controls derush-run">
      <span role="status">
        {!libraryLoaded ? t('libraryChecking') : !selectedPaths.length ? t('noSources')
          : unavailable.length === selectedPaths.length ? t('missingSelected', { count: unavailable.length })
          : !detectCuts && !enrichVisual && !indexContent && !indexWd ? t('pickAnalysis')
          : <>{count('selectedVideoOne', 'selectedVideoOther', selectedPaths.length)} · {analysisTargets.length
            ? t('queued', { count: analysisTargets.length }) : t('noPending')}
            {withoutCuts > 0 ? ui('missingShotIndex', { value: withoutCuts })
              : analysisTargets.length > 0 && analysisTargets.length + unavailable.length < selectedPaths.length && <> · {t('existingCuts')}</>}</>}
      </span>
      {unavailable.length > 0 && unavailable.length === selectedPaths.length
        ? <button type="button" disabled={choosing || semanticBusy} onClick={() => excludeFiles(unavailable)}>
            {t('excludeUnavailable', { count: unavailable.length })}
          </button>
        : <button className="derush-start" disabled={selectionLocked || !libraryLoaded || !analysisTargets.length || (needsCuts && !validThreshold)}
          title={needsCuts && engineError ? presentOperationError(engineError, ui('shotToolsUnavailable'), locale).summary : undefined}
          onClick={() => void analyze(analysisTargets, threshold, false, undefined, false, false, true)}>{errors.some(issue => issue.path) ? t('retryAnalysis') : ui('startAnalysis')}</button>}
    </div>}
    {modelIssue && !job.busy && <div className="analysis-controls"><button type="button" onClick={() => onOpenCutsSettings('images')}>{t('imageSettings')}</button></div>}
    {!!errors.length && <ShotIssues errors={errors} selected={selectedPaths} exclude={excludeFiles} dismiss={clearReport} />}
    {(toolsError || (tools && engineError)) && <div role="status"><OperationErrorContent error={toolsError || engineError || ''} fallback={ui('shotToolsUnavailable')} /> <button onClick={() => onOpenCutsSettings('cuts')}>{ui('openCutsSettings')}</button></div>}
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
          {(!tools || tools.hybrid_supported || method === 'hybrid') && <option value="hybrid">{ui('hybridTransnet')}{tools?.weights_error ? ui('weightsRequired') : ''}</option>}
        </select></label>
        <label>{ui('hardware')}{' '}<HelpTip text={ui('cudaNvdecHelp')}/><select value={method === 'ffmpeg' ? 'cpu' : hardware} disabled={job.busy || method === 'ffmpeg'}
          onChange={(event) => {
            const next = event.currentTarget.value as ShotHardware;
            setCutSettingsChanged(next !== hardware || cutSettingsChanged);
            setHardware(next);
          }}>
          <option value="auto">{ui('automatic')}</option>
          <option value="cpu">CPU</option>
          <option value="nvidia">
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
          <option value={2}>{ui('preciseProfile')}</option><option value={3}>{ui('maxProfile')}</option><option value={-1}>{ui('customProfile')}</option>
        </select></label>
        <button type="button" onClick={() => onOpenCutsSettings('cuts')}>{ui('componentsAndHardware')}</button>
        {!modelIssue && <button type="button" onClick={() => onOpenCutsSettings('images')}>{t('imageSettings')}</button>}
      </div>
      {method !== 'ffmpeg' && tools && !engineError && <p>{ui('selectedHardware')}{' '}{engine.endsWith('_nvdec') ? <>NVIDIA{ui('nvdecChromaHelp')}</> : 'CPU'}</p>}
      <label>{ui('cutThreshold')}{' '}<HelpTip text={ui('cutThresholdHelp', { value: thresholds[1] })}/><input type="number" min={1} max={100} value={threshold} disabled={job.busy}
        onChange={(event) => {
          setCustomProfile(true);
          setCutSettingsChanged(true);
          setThreshold(event.currentTarget.valueAsNumber || 0);
        }} /></label>
      <p>{ui('lowThresholdHelp')}</p>
    </details>
    {!!unavailable.length && unavailable.length < selectedPaths.length && !job.busy && <div className="analysis-controls">
      <span>{t('missingSelected', { count: unavailable.length })}</span>
      <button type="button" disabled={choosing || semanticBusy} onClick={() => excludeFiles(unavailable)}>
        {t('excludeUnavailable', { count: unavailable.length })}
      </button>
    </div>}
    {!!selectedPaths.length && <SelectedFiles paths={selectedPaths} disabled={selectionLocked} remove={path => excludeFiles([path])} />}
    {notice && <div role="status"><OperationErrorContent error={notice} fallback={ui('insertFailed')} /></div>}
    {!!opened.length && <div className="analysis-controls">
      <label>{ui('source')}{' '}<select value={result?.source ?? ''} onChange={(event) => { setSource(event.currentTarget.value); selectScene(0, event.currentTarget.value); }}>
        {!result && <option value="" disabled>{t('chooseSource')}</option>}
        {opened.map((entry) => <option key={entry.source} value={entry.source}>{nameOf(entry.source)} · {count('shotOne', 'shotOther', entry.scenes.length)}</option>)}
      </select></label>
    </div>}
    {canReview &&
      <ShotReviewPanel key={source + (result.review?.id ?? '')} source={source} sessionId={sessionId} analysis={result}
        expanded={reviewingPassage} onExpand={(open) => setReviewing(open ? source : undefined)}
        onInclude={() => stageSources([...selectedPaths, source])}
        adviceAllowed={!semanticBusy && selectedPaths.some((path) => shotSourceKey(path) === shotSourceKey(source))}
        disabled={semanticBusy || inserting} onScan={() => {
          setReviewing(source);
          void analyze([source], result.threshold, false, scene?.start_us, false, false, false, true);
        }} />}
    {result?.visual_warning && <OperationErrorContent error={result.visual_warning} fallback={ui('visualMetricsUnavailable')} />}
    {storageFailed && <p role="alert">{createLocalizer(locale, derushMessages).t('stored')}</p>}
    <div className="derush-review-layout">
      {enabled && !showRetired && scene && !(reviewingPassage && result?.review?.candidates.length) && <div className="derush-player">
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
          {onInsert && <button disabled={selectionLocked} onClick={() => void insert()}>{ui('addShotToMontage')}</button>}
        </div>
        <input type="range" aria-label={ui('shotInVideo')} min={1} max={result!.scenes.length}
          value={selected! + 1} onChange={(event) => selectScene(event.currentTarget.valueAsNumber - 1)} />
      </div>}
      <DerushBoard enabled={enabled && !showRetired} busy={job.busy || choosing || inserting || semanticBusy}
        sessionId={sessionId} project={project} source={source} selected={selected} searchSelection={searchSelection}
        indexes={opened} library={library}
        saved={sceneLibrary} onSave={saveLibrary} onNotice={setNotice} onInsert={insertShots}
        onSelect={(path, index) => { setSource(path); selectScene(index, path); }}
        onOpen={entry => void analyze([entry.source], entry.threshold, true)} />
    </div>
    </div>
  </div>;
}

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

function AutomaticWorkspace({ enabled, shots, fps, media, sessionId, projectPath, projectDirection, onDirection, onSave, onApply, onAnalyzed, onSemanticCount, onLibraryAuthorized, library, libraryLoaded, settingsOpen, onOpenEngineSettings, unavailableKeys,
  project, agentOpen, agentHost, agentSelectedClip, onAgentOpen, onAgentTimeline, onAgentLocate, studioPathsRef, studioSelectionRef }: {
  studioPathsRef?: React.RefObject<(() => Set<string>) | null>;
  studioSelectionRef?: React.RefObject<readonly string[] | null>;
  enabled: boolean;
  shots: IndexedShot[]; fps: number; media: MediaReference[];
  sessionId: string; projectPath?: string;
  onApply: (plan: MontagePlan, signal: AbortSignal, sources: string[], progress: (done: number, total: number) => void, marks: StudioMark[]) => Promise<boolean | void>;
  onAnalyzed: (result: IndexedShot) => void;
  onSemanticCount: (path: string, count: number, tags?: boolean) => void;
  onLibraryAuthorized: (sources: string[]) => void;
  libraryLoaded: boolean;
  library: IndexedVideoSource[];
  settingsOpen: boolean;
  projectDirection?: StudioDirection;
  onOpenEngineSettings: (section: 'music' | 'agent') => void;
  unavailableKeys: ReadonlySet<string>;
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
  const [saved, setSaved] = useState(() => projectPath ? readStudioProjectState(projectPath, fps, media) : undefined);
  const [boundMedia, setBoundMedia] = useState(media);
  const remappingInputs = useRef(false);
  const [song, setSong] = useState(saved?.song ?? audioMedia[0]?.path ?? '');
  const [paths, setPaths] = useState<string[]>(() => {
    const base = saved?.selectionBase;
    const useDraft = Array.isArray(base) && project.studio_sources?.length === base.length
      && base.every((path, i) => path === project.studio_sources?.[i]);
    return toggleStudioSources([], (useDraft ? saved?.sources : project.studio_sources) ?? saved?.sources ?? [], true);
  });
  const [deniedKeys, setDeniedKeys] = useState(new Set<string>());
  const [pickedKeys, setPickedKeys] = useState(new Set<string>());
  const [confirmClear, setConfirmClear] = useState(false);
  const skipped = useMemo(() => paths.filter(path => {
    const key = shotSourceKey(path);
    return deniedKeys.has(key) || (unavailableKeys.has(key) && !pickedKeys.has(key));
  }), [paths, unavailableKeys, deniedKeys, pickedKeys]);
  const usable = useMemo(() => skipped.length ? withoutShotSources(paths, skipped) : paths, [paths, skipped]);
  const studioFailure = useRef<number | undefined>(undefined);
  const dismissStudioFailure = () => {
    if (studioFailure.current !== undefined) dismissAnalysisNotice(studioFailure.current);
    studioFailure.current = undefined;
  };
  useEffect(() => enabled ? dismissStudioFailure : undefined, [enabled]);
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
  const engine = selectedEngine ?? analyzedWith ?? readStudioMusicEngine();
  const [pendingEngine, setPendingEngine] = useState<typeof engine>();
  const [pendingSong, setPendingSong] = useState<string>();
  const [pendingRemoval, setPendingRemoval] = useState<string[]>();
  const [includeMarks, setIncludeMarks] = useState(false);
  const librosa = useLibrosa(enabled && !settingsOpen && (engine === 'librosa' || engine === 'hybrid'));
  const checkingLibrosa = librosa.checking;
  const librosaUnavailable = librosa.error !== undefined || Boolean(librosa.value && !librosa.value.ready
    && (!librosa.value.present || librosa.value.verified !== false));
  const [beatThisAvailable, setBeatThisAvailable] = useState<boolean>();
  const settingsResult = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallResult, getSettingsInstallResult);
  const beatThisChange = settingsResult?.state === 'completed'
    && (settingsResult.kind === 'install_beat_this' || settingsResult.kind === 'uninstall_beat_this') ? settingsResult : null;
  const [usedFallback, setUsedFallback] = useState(false);
  // Picking files, saving and working on video sources are independent of
  // the current song. Keep its diagnosis until the user resolves it.
  const [musicFailure, setMusicFailure] = useState('');
  const musicError = Boolean(musicFailure);
  const [analysis, setAnalysis] = useState<{ source: string; result: MusicAnalysis }>();
  const analysisAttempt = useRef<{ song: string; engine: typeof engine }>(undefined);
  const [plan, setPlan] = useState<MontagePlan | undefined>(() => saved?.sources.length === paths.length
    && saved.sources.every((source, index) => source === paths[index]) ? saved.plan : undefined);
  const [selection, setSelection] = useState<StudioTarget>();
  const montageSources = project.studio_sources ?? saved?.sources ?? EMPTY_SOURCE_SELECTION;
  const agentBases: Record<AgentSurface, AgentBase> = {
    montage: { surface: 'montage', project, sources: montageSources, removed: EMPTY_SOURCE_SELECTION },
    studio: { surface: 'studio', project, sources: usable, plan, song, engine, removed: EMPTY_SOURCE_SELECTION },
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
  const [history, setHistory] = useState<StudioHistory>({ undo: [], redo: [] });
  useLayoutEffect(() => {
    // File menu and keyboard saves must match the visible Studio save button.
    // A hidden Studio draft must never replace a Montage selection.
    if (!enabled || !studioSelectionRef || boundMedia !== media) return;
    studioSelectionRef.current = paths;
    return () => { studioSelectionRef.current = null; };
  }, [enabled, studioSelectionRef, paths, boundMedia, media]);
  useLayoutEffect(() => {
    if (!studioPathsRef) return;
    // Enumerate the drafts only when the user actually reconnects a source.
    studioPathsRef.current = () => studioPaths({}, { song, sources: paths, plan }, [...history.undo, ...history.redo]);
    return () => { studioPathsRef.current = null; };
  }, [studioPathsRef, song, paths, plan, history]);
  const variant = useRef(0);
  const prepared = useRef<{ paths: string[]; library: IndexedVideoSource[]; sources: ShotAnalysis[]; wide?: boolean;
    scores: Map<string, { scenes: SemanticMatch[]; indexed_sources: number }> }>(null);
  const sections = useMemo(() => analysis ? numberStudioSections(studioSections(analysis.result, fps)) : [], [analysis, fps]);
  const transferred = useMemo(() => enabled && plan ? findStudioTransfer(project, plan) : undefined, [enabled, project, plan]);
  useEffect(() => {
    setPendingEngine(undefined);
    setPendingSong(undefined);
    setPendingRemoval(undefined);
    setConfirmClear(false);
  }, [plan, enabled]);
  const clearChoices = () => { setAlternatives([]); setAudition(undefined); setSwapFrom(undefined); };
  const lastDirectionEdit = useRef<{ group: symbol; direction: StudioDirection }>(undefined);
  const recordEdit = () => {
    lastDirectionEdit.current = undefined;
    setHistory((state) => recordStudioHistory(state, { plan, direction: projectDirection }));
  };
  const commitPlan = (next: MontagePlan) => { recordEdit(); setPlan(next); clearChoices(); };
  const commitDirection = (next: StudioDirection, group?: symbol) => {
    const previous = lastDirectionEdit.current;
    if (!group || previous?.group !== group || previous.direction !== projectDirection) recordEdit();
    lastDirectionEdit.current = group ? { group, direction: next } : undefined;
    onDirection(next);
    clearChoices();
  };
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
    }
    return true;
  };
  const stepHistory = (step: 'undo' | 'redo') => {
    const next = stepStudioHistory(history, step, { plan, direction: projectDirection });
    if (!next) return;
    lastDirectionEdit.current = undefined;
    setHistory(next.history);
    setPlan(next.snapshot.plan);
    onDirection(next.snapshot.direction);
    clearChoices();
  };
  useEffect(() => {
    if (remappingInputs.current) {
      remappingInputs.current = false;
      return;
    }
    lastDirectionEdit.current = undefined;
    setHistory({ undo: [], redo: [] });
    setPendingEngine(undefined);
    setSelection(undefined);
    setSeekRequest(undefined);
    clearChoices();
  }, [song, engine, paths]);
  const [visualWarnings, setVisualWarnings] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<{ label: string; ratio?: number; completed?: number; total?: number; eta?: number; stageDetail?: string; saving?: boolean }>();
  const [started, setStarted] = useState(0);
  const [choosing, setChoosing] = useState(false);
  const [recoveryNotice, setRecoveryNotice] = useState('');
  const [recoveredLabel, setRecoveredLabel] = useState('');
  const active = useRef<{ action: StudioRun; controller: AbortController; job: Job } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const stop = useCallback(() => {
    const task = active.current;
    if (!task || task.controller.signal.aborted) return;
    setCancelling(true);
    task.controller.abort();
    requestCancellation(task.job, cancelMusicAnalysis);
  }, []);
  useEffect(() => stop, [stop]);
  const selectedSources = useMemo(() => new Set(usable.map(shotSourceKey)), [usable]);
  const projectVideos = useMemo(() => media.filter(isProjectVideo).map(item => item.path).filter(path => {
    const key = shotSourceKey(path);
    return !unavailableKeys.has(key) && !deniedKeys.has(key);
  }), [media, unavailableKeys, deniedKeys]);
  const canAddProject = projectVideos.some(path => !selectedSources.has(shotSourceKey(path)));
  const blockedDraft = useMemo(() => {
    const keys = new Set(skipped.map(shotSourceKey));
    return plan?.cuts.some(cut => keys.has(shotSourceKey(cut.source))) ?? false;
  }, [plan, skipped]);
  const libraryBySource = useMemo(() => new Map(library.map((entry) => [entry.source, entry])), [library]);
  const studioLibraryByKey = useMemo(() => new Map(library.map((entry) => [shotSourceKey(entry.source), entry])), [library]);
  const contentTargets = useMemo(() => usable.filter((path) => needsContentAnalysis(studioLibraryByKey.get(shotSourceKey(path)))), [usable, studioLibraryByKey]);
  const coverage = useMemo(() => {
    let shots = 0, semantic = 0, motion = 0;
    for (const path of usable) {
      const source = studioLibraryByKey.get(shotSourceKey(path));
      if (source?.status !== 'ready') continue;
      shots += source.count;
      semantic += Math.min(source.count, source.semantic_count);
      if (source.visual_ready) motion += source.count;
    }
    return { shots, semantic, motion };
  }, [usable, studioLibraryByKey]);
  useEffect(() => {
    if (!enabled || settingsOpen) return;
    let active = true;
    void beatThisPresent().then(
      (present) => { if (active) setBeatThisAvailable(present); },
      () => { if (active) setBeatThisAvailable(false); },
    );
    return () => { active = false; };
  }, [enabled, settingsOpen, beatThisChange]);
  // The Montage agent shares this component but must never initialize or
  // rewrite a Studio draft. A Studio job can still finish after navigation.
  const visitedStudio = useRef(false);
  useEffect(() => { if (enabled) visitedStudio.current = true; }, [enabled]);
  useEffect(() => {
    if (!projectPath || !visitedStudio.current || boundMedia !== media) return;
    const engineAutomatic = selectedEngine === undefined;
    // Undo restores the original proposal, including its optional fields.
    const original = saved && plan && saved.plan === plan && plan.fps === fps && saved.song === song
      && saved.density === density && saved.engine === engine && Boolean(saved.engineAutomatic) === engineAutomatic
      && (saved.intent ?? '') === intent && saved.sources.length === paths.length
      && saved.sources.every((source, index) => source === paths[index]);
    writeStudioProjectState(projectPath, original ? saved : {
      song, sources: paths, density, engine, engineAutomatic, intent, plan,
      selectionBase: project.studio_sources && (paths.length !== project.studio_sources.length
        || paths.some((path, i) => path !== project.studio_sources?.[i])) ? project.studio_sources : undefined,
      planInputs: plan ? { song, sources: paths, density, engine, fps, intent } : undefined,
    }, original ? undefined : media);
  }, [projectPath, saved, song, paths, density, engine, selectedEngine, intent, plan, fps, media, boundMedia, project.studio_sources]);
  useEffect(() => {
    const kind = agentWork?.surface ?? 'studio';
    setAnalysisTask('studio', progress ? { kind, label: ui(kind === 'montage' ? 'montageProgress' : 'studioProgress', { value: cancelling ? ui('cancelling') : progress.label }), ratio: progress.ratio,
      completed: progress.completed, total: progress.total, shownInStudio: !agentWork,
      cancel: progress.saving || cancelling ? undefined : stop } : null);
  }, [progress, agentWork, cancelling, stop, ui]);
  useEffect(() => () => setAnalysisTask('studio', null), []);
  const groups = useMemo(() => {
    const folders = new Map<string, string[]>();
    const visible = new Map<string, string>();
    for (const entry of library) {
      const key = shotSourceKey(entry.source);
      if (entry.status !== 'missing' && !deniedKeys.has(key)) visible.set(key, entry.source);
    }
    // Make existing project media selectable without reimporting, granting
    // access or implicitly reselecting files after "Clear selection".
    for (const path of [...projectVideos, ...usable]) {
      const key = shotSourceKey(path);
      if (!visible.has(key)) visible.set(key, path);
    }
    for (const path of visible.values()) {
      const folder = folderOf(path);
      const sources = folders.get(folder);
      if (sources) sources.push(path);
      else folders.set(folder, [path]);
    }
    return new Map([...folders].sort(([a], [b]) => sourceCollator.compare(nameOf(a), nameOf(b)))
      .map(([folder, sources]) => [folder, sources.sort((a, b) => sourceCollator.compare(nameOf(a), nameOf(b)))]));
  }, [library, projectVideos, usable, deniedKeys]);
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
  const toggleGroup = (sources: string[], checked: boolean, confirmed = false) => {
    setConfirmClear(false);
    setPendingEngine(undefined);
    setPendingSong(undefined);
    setPendingRemoval(undefined);
    setError('');
    if (!musicError) dismissStudioFailure();
    const next = toggleStudioSources(paths, sources, checked);
    if (next === paths) return;
    const removed = new Set(sources.map(shotSourceKey));
    if (!checked && plan && (!next.length || plan.cuts.some(cut => removed.has(shotSourceKey(cut.source))))) {
      if (!confirmed) {
        setPendingRemoval(sources);
        if (inspectorBody.current) inspectorBody.current.scrollTop = 0;
        return;
      }
      setPlan(undefined);
    }
    setPaths(next);
    if (!checked) {
      setDeniedKeys(current => new Set([...current].filter(key => !removed.has(key))));
      setPickedKeys(current => new Set([...current].filter(key => !removed.has(key))));
    }
  };
  // Keep the loaded draft and its edit history in sync with media relinks,
  // including Undo/Redo in Montage while this workspace is hidden.
  useLayoutEffect(() => {
    if (boundMedia === media) return;
    setBoundMedia(media);
    const links = changedMediaPaths(boundMedia, media);
    if (!links.size) return;
    const nextSong = remapPath(links, song);
    const nextPaths = remapStudioSources(paths, links);
    const nextSaved = saved && remapStudioDraft(saved, links, media);
    remappingInputs.current = nextSong !== song || nextPaths !== paths;
    // Relinking only a video does not invalidate an ongoing beat analysis.
    if (active.current?.action !== 'analyze' || nextSong !== song) stop();
    prepared.current = null;
    clearChoices();
    setSaved(nextSaved);
    setPaths(nextPaths);
    setPlan(plan === saved?.plan ? nextSaved?.plan : remapPlan(plan, links));
    setHistory(current => remapStudioHistory(current, links));
    if (nextSong !== song) {
      setSong(nextSong);
      setAnalysis(undefined);
      analysisAttempt.current = undefined;
      setMusicFailure('');
      dismissStudioFailure();
      setRecoveryNotice('');
      setRecoveredLabel('');
      setError('');
    }
  }, [boundMedia, media, song, paths, saved, plan, stop]);
  const addSources = (sources: string[]) => {
    if (!sources.length) return;
    const keys = new Set(sources.map(shotSourceKey));
    setDeniedKeys(current => new Set([...current].filter(key => !keys.has(key))));
    setPickedKeys(current => new Set([...current, ...keys]));
    prepared.current = null;
    toggleGroup(sources, true);
  };
  const selectSong = (next: string, confirmed = false) => {
    setPendingSong(undefined);
    setPendingRemoval(undefined);
    setConfirmClear(false);
    if (normalizeMediaPath(next) === normalizeMediaPath(song)) return;
    setPendingEngine(undefined);
    if (plan && !confirmed) { setPendingSong(next); return; }
    analysisAttempt.current = undefined;
    setUsedFallback(false);
    setMusicFailure('');
    dismissStudioFailure();
    setError('');
    setAnalyzedWith(undefined);
    setSong(next);
    setAnalysis(undefined);
    setPlan(undefined);
    setRecoveryNotice('');
    setRecoveredLabel('');
  };
  const choose = async (kind: 'audio' | 'video' | 'folder') => {
    setChoosing(true);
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
    active.current = { action, controller, job };
    setStarted(performance.now());
    if (action !== 'agent') {
      dismissStudioFailure();
      setConfirmClear(false);
      setPendingSong(undefined);
      setPendingEngine(undefined);
      setPendingRemoval(undefined);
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
    const unavailable = new Set<string>();
    let calculatedMusic = false;
    let interruptedWork: AgentCheckpoint | undefined;
    try {
      if (action === 'save') {
        setProgress({ label: studioText('savingProject'), saving: true });
        if (!await onSave(paths)) throw new Error('saveFailed');
        return;
      }
      if (action === 'apply') {
        setProgress({ label: ui('checkingMedia') });
        if (!plan) throw new Error(ui('invalidProposal'));
        const marks = includeMarks && analysis?.source === plan.music ? sections.map(section => {
          const name = studioText(sectionKind(section.kind));
          return { frame: section.start, label: section.occurrence
            ? studioText('sectionOccurrence', { name, number: section.occurrence }) : name };
        }) : [];
        const applied = await onApply(plan, signal, usable, (done, total) => {
          if (active.current?.controller === controller && !signal.aborted) {
            setProgress({ label: studioText('importProgress', { done, total }), ratio: done / total });
          }
        }, marks);
        if (applied === false) controller.abort();
        return;
      }
      if (action === 'analyze') {
        setAnalyzedWith(engine);
        setMusicFailure('');
        analysisAttempt.current = { song, engine };
        setAnalysis(undefined);
        setProgress({ label: ui('prepareMusicAnalysis') });
        let source = await allowAudioPreview(song, sessionId);
        signal.throwIfAborted();
        if (/\.wav$/i.test(source)) {
          const approvedCopy = await findRecoveredWaveCopy(source, sessionId).catch(() => null);
          signal.throwIfAborted();
          if (approvedCopy) {
            source = approvedCopy.path;
            setRecoveredLabel(ui('recoveredCopy', { value: nameOf(song) }));
          }
        }
        job.cancel = cancelMusicAnalysis;
        const requestAnalysis = (requested: Exclude<typeof engine, 'hybrid'>) => {
          job.requestId = crypto.randomUUID();
          return analyzeMusic(source, sessionId, job.requestId, { engine: requested }, ({ stage }) => {
            if (signal.aborted || stage === 'complete') return;
            calculatedMusic = true;
            setProgress({ label: t(stage === 'decode' ? 'decodingMusic' : stage === 'librosa' ? 'librosaProgress'
              : stage === 'beat_this' ? 'beatThisProgress' : 'analyzingMusic') });
          });
        };
        // The native path checks permissions and the versioned cache before
        // starting a worker. A saved plan must keep its original beat grid.
        let result: MusicAnalysis;
        try {
          if (engine === 'hybrid') {
            const structure = await requestAnalysis('librosa');
            signal.throwIfAborted();
            const rhythm = await requestAnalysis('beat_this');
            signal.throwIfAborted();
            result = combineMusicAnalysis(structure, rhythm);
          } else result = await requestAnalysis(engine);
        } catch (cause) {
          signal.throwIfAborted();
          if ((engine === 'beat_this' || engine === 'hybrid') && errorMessage(cause, '') === 'beatThisUnavailable') setBeatThisAvailable(false);
          if (engine === 'hybrid' && errorMessage(cause, '') === 'librosaUnavailable') librosa.unavailable();
          if (engine !== 'librosa' || errorMessage(cause, '') !== 'librosaUnavailable') throw cause;
          librosa.unavailable();
          if (selectedEngine || plan) throw cause;
          result = await requestAnalysis('rust');
          signal.throwIfAborted();
          // A failed or cancelled fallback must not reset the automatic retry
          // guard to a different engine and relaunch the same request.
          setAnalyzedWith('rust');
          setUsedFallback(true);
          analysisAttempt.current = { song, engine: 'rust' };
        }
        signal.throwIfAborted();
        setAnalysis({ source, result });
        return;
      }
      const manualEdit = action === 'rate' || action === 'swap';
      if (action === 'completeContent') {
        setProgress({ label: ui('checkingSiglip') });
        await requireSemanticModel(ui);
        signal.throwIfAborted();
      } else if (!analysis && action !== 'agent' && !manualEdit) throw new Error(t('analyzeFirst'));
      if (action !== 'agent' && !manualEdit) setVisualWarnings([]);
      const indexed = new Map<string, ShotAnalysis>();
      const readPaths = new Set<string>();
      const warnings = new Set<string>();
      const agentSelection = agentBase.sources;
      const wide = target?.kind === 'cut' && (action === 'alternatives' || action === 'regenerate');
      const selectedCut = target?.kind === 'cut' ? plan?.cuts.find((cut) => cut.startFrame === target.start) : undefined;
      const swappedCut = action === 'swap' ? plan?.cuts.find(cut => cut.startFrame === other) : undefined;
      if (manualEdit) {
        if (!selectedCut || other === undefined || (action === 'swap' && (!swappedCut || swappedCut === selectedCut))) {
          throw new Error('missingCut');
        }
        if (selectedCut.locked || swappedCut?.locked) throw new Error('lockedCut');
      }
      const effectiveDirection = directionOverride ?? direction;
      const agentLibrary = action === 'agent' || wide ? indexedAgentSources(agentSelection, media, library, surface) : [];
      const readyPaths = agentLibrary.map(({ source }) => source);
      const indexedByPath = new Map(readyPaths.map((path) => [normalizeMediaPath(path), path]));
      const agentPaths = action === 'agent' || wide ? [...new Set([...readyPaths, ...(enabled ? [...usable, ...(plan?.cuts.map(({ source }) => source) ?? [])]
        : media.filter((entry) => entry.media_type === 'video' && !entry.missing).map((entry) => entry.path))])] : [];
      const reusable = !manualEdit && action !== 'completeContent' && action !== 'agent'
        && prepared.current?.paths === usable && prepared.current.library === library && prepared.current.wide === wide
        ? prepared.current : undefined;
      for (const source of reusable?.sources ?? []) {
        indexed.set(source.source, source);
        if (source.visual_warning) warnings.add(source.visual_warning);
      }
      // Changing speed and swapping clips need only the affected indexes.
      // Never request access to a whole selection for these manual operations.
      const candidates = manualEdit && selectedCut ? [selectedCut.source, ...(swappedCut ? [swappedCut.source] : [])]
        : reusable || action === 'agent' || wide ? [] : action === 'completeContent' ? contentTargets : usable;
      const needsAgentSources = action === 'agent' && request
        && (request.resume || confirmsLatestAgentDraft(request.brief, agentTurns) || agentIntent(request.brief, surface) !== 'conversation');
      const requestedSources = action === 'agent' ? needsAgentSources ? agentPaths : []
        : wide ? agentPaths
        : [...candidates, ...(['generate', 'variant', 'regenerate'].includes(action) ? plan?.cuts.map(({ source }) => source) ?? [] : [])];
      const consent = catalogueSourcesRequiringConsent(requestedSources, library);
      if (enabled && blockedDraft && action !== 'completeContent' && (action !== 'agent' || needsAgentSources)) {
        throw new Error(t('sourceInDraft'));
      }
      if (consent.length) {
        // Freeze the inputs before awaiting the native dialog. Otherwise a
        // second edit can change the selection used by the pending request.
        if (action !== 'agent') setProgress({ label: t('consentTitle') });
        const approval = await authorizeDerushSources(sessionId, consent, locale);
        if (!approval) {
          controller.abort();
          signal.throwIfAborted();
          return;
        }
        signal.throwIfAborted();
        if (approval !== true) for (const path of approval.unavailable) unavailable.add(shotSourceKey(path));
        const granted = consent.filter(path => !unavailable.has(shotSourceKey(path)));
        if (granted.length) onLibraryAuthorized(granted);
        if (unavailable.size && (action === 'agent' || wide || manualEdit)) throw new Error(t('skippedHelp'));
      }
      const readSelectedSources = async (candidates: string[], tolerateFailure = false, cachedOnly = false,
        onLoaded?: (source: ShotAnalysis) => void) => {
        for (const [index, path] of candidates.entries()) {
          signal.throwIfAborted();
          if (unavailable.has(shotSourceKey(path))) continue;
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
              enrich: action === 'generate', existingCuts: alreadyIndexed, narrative: !manualEdit && action !== 'completeContent',
            });
            job.requestId = undefined;
            signal.throwIfAborted();
            indexed.set(source, result);
            onLoaded?.(result);
            readPaths.add(key);
            if (result.visual_warning) warnings.add(result.visual_warning);
            if (!cachedOnly && (!alreadyIndexed || result.visual_ready !== stored.visual_ready)) onAnalyzed({ ...result, threshold, originalPath: path });
          } catch (error) {
            signal.throwIfAborted();
            const reason = errorMessage(error, '');
            if (!cachedOnly && (reason === 'mediaPreviewDenied' || /^La vidéo (est introuvable ou inaccessible|ne peut pas être lue)/.test(reason))) {
              unavailable.add(shotSourceKey(path));
            } else if (!tolerateFailure) throw error;
          } finally {
            job.requestId = undefined;
          }
        }
      };
      await readSelectedSources(candidates, false, manualEdit);
      signal.throwIfAborted();
      if (manualEdit && plan && selectedCut && other !== undefined) {
        const edit: StudioPlanEdit = action === 'swap' ? { kind: 'swap', start: selectedCut.startFrame, other }
          : { kind: 'rate', start: selectedCut.startFrame, value: other };
        const result = editStudioPlan(plan, edit, [...indexed.values()]);
        if (!result.ok) throw new Error(result.reason);
        commitPlan(result.plan);
        return;
      }
      if (unavailable.size) {
        if (plan?.cuts.some(cut => unavailable.has(shotSourceKey(cut.source))) && action !== 'completeContent') {
          throw new Error(t('sourceInDraft'));
        }
        if (!indexed.size) return;
      }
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
            signal.throwIfAborted();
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
      const index = reusable ?? { paths: usable, library, sources: [...indexed.values()], scores: new Map(), wide };
      // The agent loads pages of 12 sources. Append only the new rows instead of
      // rescanning every previous page for each batch.
      const agentIndexes = new Map(index.sources.map((row) => [normalizeMediaPath(row.source), row]));
      const collectAgentSources = (paths: string[]) => readSelectedSources(paths, true, true, (row) => {
        const key = normalizeMediaPath(row.source);
        if (agentIndexes.has(key)) return;
        agentIndexes.set(key, row);
        index.sources.push(row);
      });
      const loadAgentSource = async (source: string) => {
        const key = normalizeMediaPath(source);
        const selected = indexedByPath.get(key);
        const original = !selected && enabled && plan?.cuts.some((cut) => normalizeMediaPath(cut.source) === key)
          ? studioLibraryByKey.get(shotSourceKey(source)) : undefined;
        const path = selected ?? (original?.status === 'ready' ? original.source : undefined);
        if (path && !agentIndexes.has(key)) await collectAgentSources([path]);
      };
      let studioSources: Promise<void> | undefined;
      const prepareStudioSources = () => studioSources ??= collectAgentSources(readyPaths);
      if (wide && !reusable) await collectAgentSources(agentPaths);
      if (!wide && plan && ['generate', 'variant', 'regenerate'].includes(action)) {
        await collectAgentSources(plan.cuts.map(({ source }) => source));
      }
      if (action !== 'agent') prepared.current = unavailable.size ? null : index;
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
            selectedSources: enabled ? usable.length : readyPaths.length, authorizedSources: readyPaths,
            sourceSelection: enabled ? usable : readyPaths, sourceCatalog: agentLibrary,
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
              return { sources: [...keys].flatMap((key) => agentIndexes.get(key) ?? []),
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
      setProgress({ label: studioText('planning'), completed: indexed.size, total: indexed.size });
      let found: CutContent[] = [];
      const next = await planAutomaticMontage(fps, analysis.source, analysis.result, index.sources, density, signal,
        (ratio) => setProgress({ label: studioText('planning'), completed: indexed.size, total: indexed.size,
          ratio: Math.min(0.99, Math.max(0, ratio)) }), [], {
          direction: effectiveDirection, query: (query) => fetchPlanningScores(query, wide ? readyPaths : undefined), existing: action === 'generate' && plan &&
            (!studioPlanIsContiguous(plan) || plan.music !== analysis.source || plan.fps !== fps) ? undefined : plan, target, cutDescription,
          variant: action === 'variant' ? ++variant.current : undefined,
          recentAlternatives: action === 'alternatives' ? alternatives : undefined,
          alternatives: action === 'alternatives' ? (choices) => { found = choices; } : undefined,
          candidateSources: new Set((wide ? [...usable, ...readyPaths] : usable)
            .filter(path => !unavailable.has(shotSourceKey(path))).map(normalizeMediaPath)),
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
          if (message === 'vcRuntimeMissing') failureMessage = agentText('vcRuntimeMissing');
          setAgentError(message);
          updateAgentTurn(turn, (entry) => ({ ...entry, status: 'failed' }));
        }
        else {
          if (action === 'analyze') setMusicFailure(failureMessage);
          else setError(failureMessage);
        }
      }
    } finally {
      job.requestId = undefined;
      active.current = null;
      setCancelling(false);
      setProgress(undefined);
      if (action === 'analyze' && !plan && (signal.aborted || failureMessage)) setAnalyzedWith(undefined);
      if (unavailable.size && !signal.aborted && action !== 'agent') {
        setDeniedKeys(current => new Set([...current, ...unavailable]));
        setInspector('videos');
        if (inspectorBody.current) inspectorBody.current.scrollTop = 0;
      }
      if (action === 'agent') {
        setAgentWork(undefined);
        if (signal.aborted) {
          if (interruptedWork && isCurrentAgentBase(agentBase)) setAgentCheckpoint({ base: agentBase, checkpoint: interruptedWork });
          updateAgentTurn(turn, (entry) => ({ ...entry, status: 'cancelled' }));
        }
      } else if (signal.aborted) publishAnalysisNotice({ state: 'cancelled', message: ui('studioCancelled') }, 4500);
      else if (failureMessage) {
        const summary = presentOperationError(failureMessage, ui('studioFailed'), locale).summary;
        const issue = { state: 'error' as const, message: summary,
          details: summary === ui('studioFailed') ? failureMessage : undefined };
        if (failureMessage === 'mediaPreviewDenied') recordNotice(issue);
        else studioFailure.current = publishAnalysisNotice({ ...issue, shownInStudio: true });
      } else if (unavailable.size) {
        recordNotice({ state: 'error', message: count('skippedOne', 'skippedOther', unavailable.size) });
      }
      // Reading an existing beat grid is not a new analysis.
      else if (action !== 'analyze' || calculatedMusic) publishAnalysisNotice({ state: 'completed', message: action === 'save' ? studioText('savedProject')
        : action === 'apply' ? ui('montageTransferred')
        : action === 'analyze' ? ui('musicAnalysisFinished')
          : action === 'completeContent' ? ui('contentAnalysisFinished') : ui('proposalReady') }, 5000);
    }
  };
  const agentRunning = agentWork !== undefined;
  const musicInstall = settingsResult?.state === 'completed'
    && (settingsResult.kind === 'install_beat_this' || settingsResult.kind === 'install_librosa') ? settingsResult : null;
  const lastMusicInstall = useRef(musicInstall);
  useEffect(() => {
    if (!musicInstall || musicInstall === lastMusicInstall.current) return;
    lastMusicInstall.current = musicInstall;
    // Retry only the dependency that actually blocked this song. A model
    // update must not retry a refused file or replace a saved grid.
    if ((musicInstall.kind === 'install_beat_this' && musicFailure === 'beatThisUnavailable')
      || (musicInstall.kind === 'install_librosa' && musicFailure === 'librosaUnavailable')) {
      analysisAttempt.current = undefined;
    }
  }, [musicInstall, musicFailure]);
  const startMusicAnalysis = useEffectEvent(() => void run('analyze'));
  useEffect(() => {
    if (!enabled || settingsOpen || !song || agentRunning || analysis || choosing || progress) return;
    if (analysisAttempt.current?.song === song && analysisAttempt.current.engine === engine) return;
    const scheduled = window.setTimeout(() => startMusicAnalysis(), 0);
    return () => { window.clearTimeout(scheduled); };
  }, [enabled, settingsOpen, song, engine, sessionId, agentRunning, analysis, choosing, progress, musicInstall]);
  const locked = Boolean(progress) || choosing;
  const selectEngine = (next: typeof engine) => {
    setPendingEngine(undefined);
    analysisAttempt.current = undefined;
    setUsedFallback(false);
    setEngine(next); setAnalyzedWith(undefined); setAnalysis(undefined); setPlan(undefined); setError(''); setMusicFailure('');
    dismissStudioFailure();
  };
  const requestEngine = (next: typeof engine) => {
    setPendingSong(undefined);
    setPendingRemoval(undefined);
    setConfirmClear(false);
    if (plan) setPendingEngine(next);
    else selectEngine(next);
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
    // The timeline stays interactive during a lookup. Suggestions are
    // valid only for the slot whose duration and exclusions produced them.
    if (active.current?.action === 'alternatives' &&
      (selection?.kind !== 'cut' || next?.kind !== 'cut' || next.start !== selection.start)) stop();
    if (!options && swapFrom !== undefined && next?.kind === 'cut') {
      if (locked) return;
      setSwapFrom(undefined);
      if (next.start !== swapFrom) void run('swap', { kind: 'cut', start: swapFrom }, next.start);
      return;
    }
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
  const selectedAudio = audioMedia.some((entry) => entry.path === song);
  const generationHint = !analysis ? t('analyzeFirst') : !libraryLoaded ? t('libraryChecking')
    : blockedDraft ? t('sourceInDraft') : !usable.length ? t('selectVideo')
    : plan?.cuts.every((cut) => cut.locked) ? studioText('allLocked') : undefined;
  const pendingDecision = !!pendingEngine || pendingSong !== undefined || !!pendingRemoval || confirmClear;
  return <div className="studio-form studio-workbench" onKeyDown={event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (!pendingDecision) {
      if (swapFrom !== undefined || audition) {
        event.preventDefault();
        setSwapFrom(undefined);
        setAudition(undefined);
      }
      return;
    }
    event.preventDefault();
    setPendingEngine(undefined);
    setPendingSong(undefined);
    setPendingRemoval(undefined);
    setConfirmClear(false);
  }}>
    {studioProgress ? <div className="analysis-controls studio-feedback" role="status">
      <span>{cancelling ? ui('cancelling') : studioProgress.label}{!cancelling && studioProgress.total ? ui('videoCountProgress', { value1: studioProgress.completed ?? 0, value2: studioProgress.total }) : ''}</span>
      <progress value={studioProgress.ratio} max={1} aria-label={ui('analysisProgress')} />
      {!cancelling && studioProgress.stageDetail && <small>{studioProgress.stageDetail}</small>}
      <AnalysisElapsed started={started} />
      {!cancelling && studioProgress.stageDetail && <small>{studioProgress.eta === undefined
        ? ui('estimating') : ui('stageRemainingDuration', { value: duration(studioProgress.eta) })}</small>}
      {!studioProgress.saving && !cancelling && <button type="button" onClick={stop}>{ui('cancel')}</button>}
    </div> : (error || musicFailure) && <div className="studio-feedback studio-feedback-error">
      <AnalysisError message={error || musicFailure} music={!error && musicError} />
      {(error || !isIncompleteWav(musicFailure)) && <button type="button" aria-label={ui('dismissNotice')} onClick={() => {
        if (error) setError('');
        else setMusicFailure('');
        dismissStudioFailure();
      }}>×</button>}
    </div>}
    <div className="studio-workbench-content">
    <div className="studio-workspace-main">
    <fieldset className="studio-music-settings" disabled={locked}>
      <legend>{ui('music')}</legend>
      <div className="analysis-controls">
        <select aria-label={ui('projectMusic')} value={selectedAudio ? song : ''} title={selectedAudio ? readablePath(song) : undefined}
          onChange={(event) => selectSong(event.currentTarget.value)}>
          <option value="" disabled>{ui('projectMusicOption')}</option>
          {audioMedia.map(({ id, path, name }) => <option key={id} value={path}>{name}</option>)}
        </select>
        <button onClick={() => void choose('audio')}>{ui('chooseFile')}</button>
        {song && <button type="button" onClick={() => selectSong('')}>{studioText('removeSong')}</button>}
        {song && (recoveredLabel || !selectedAudio) && <span className="studio-filename" title={readablePath(song)}>{recoveredLabel || nameOf(song)}</span>}
        <select aria-label={t('engine')} aria-busy={checkingLibrosa} value={engine}
          onChange={(event) => {
            const value = event.currentTarget.value;
            if (value === 'librosa' || value === 'rust' || ((value === 'beat_this' || value === 'hybrid') && beatThisAvailable)) {
              requestEngine(value);
            }
          }}>
          <option value="hybrid" disabled={!beatThisAvailable}>{studioText('hybrid')}</option>
          <option value="librosa">
            {t(checkingLibrosa ? 'librosaChecking' : librosaUnavailable && engine === 'librosa' ? 'librosaUnavailable' : 'librosa')}
          </option>
          <option value="rust">{t('builtIn')}</option>
          <option value="beat_this" disabled={!beatThisAvailable}>
            {beatThisAvailable === false ? t('beatThisMissing') : 'Beat This!'}
          </option>
        </select>
        {engine === 'hybrid' && <HelpTip text={studioText('hybridHelp')} />}
        {beatThisAvailable === false && <button type="button" className="studio-install-beat"
          onClick={() => onOpenEngineSettings('music')}>{t('beatThisInstall')}</button>}
      </div>
      {plan && pendingSong !== undefined && <div className="analysis-controls" role="group">
        <span className="studio-change-song">{pendingSong ? studioText('replaceMusic', { name: nameOf(pendingSong) }) : studioText('removeSongWarning')}</span>
        <button type="button" onClick={() => setPendingSong(undefined)}>{studioText('keepCurrent')}</button>
        <button type="button" onClick={() => selectSong(pendingSong, true)}>{studioText(pendingSong ? 'changeSong' : 'confirmRemoval')}</button>
      </div>}
      {plan && pendingEngine && <div className="analysis-controls" role="group">
        <span>{studioText('resetDraft')}</span>
        <button type="button" onClick={() => setPendingEngine(undefined)}>{studioText('keepCurrent')}</button>
        <button type="button" onClick={() => selectEngine(pendingEngine)}>{studioText('changeEngine')}</button>
      </div>}
      {analysis && <small>{t('analyzedWith', { engine: analysis.result.energy_engine ? 'Beat This! + Librosa'
        : analysis.result.rhythm_engine === 'librosa' ? 'Librosa'
        : analysis.result.rhythm_engine === 'beat_this' ? 'Beat This!' : 'Rust' })}</small>}
      {analysis?.result.structure_bpm != null && analysis.result.bpm != null
        && Math.abs(analysis.result.bpm - analysis.result.structure_bpm) > analysis.result.bpm * 0.1
        && <small role="status">{studioText('tempoDifference', { value: analysis.result.structure_bpm.toLocaleString(locale, { maximumFractionDigits: 2 }) })}</small>}
      {engine === 'beat_this' && analysis && !analysis.result.sections?.length && <small>{studioText('beatBlocks')}</small>}
      {analysis && usedFallback && <p role="status">{t('librosaFallback')}</p>}
      {analysis && (((engine === 'librosa' || engine === 'hybrid') && librosaUnavailable)
        || ((engine === 'beat_this' || engine === 'hybrid') && beatThisAvailable === false))
        && <p role="status">{t('savedGrid')}</p>}
      {engine === 'beat_this' && !beatThisAvailable && !analysis && !musicError && <p role="status">{t(beatThisAvailable === undefined ? 'verifyBeatThis' : 'beatThisUnavailable')}</p>}
      {enabled && (engine === 'librosa' || engine === 'hybrid') && !analysis && (librosaUnavailable || musicError || checkingLibrosa) && <LibrosaControls status={librosa} />}
      {!analysis && !pendingEngine && ((engine === 'hybrid' && musicError)
        || (engine === 'beat_this' && (beatThisAvailable === false || musicError)) || (engine === 'librosa' && (librosaUnavailable || musicError))) &&
        <button type="button" onClick={() => requestEngine('rust')}>{t('useBuiltIn')}</button>}
    </fieldset>
    {analysis && <StudioMusicTimeline key={analysis.source} enabled={enabled} source={analysis.source} projectPath={projectPath} sessionId={sessionId}
      analysis={analysis.result} plan={plan} fps={fps} sections={sections} selection={selection} seekRequest={seekRequest}
      onSelect={(target, frame) => selectItem(target, frame === undefined ? undefined : { frame })}
      auditioning={Boolean(audition)} onCloseAudition={() => setAudition(undefined)} />}
    {!analysis && !progress && song && <button disabled={locked || checkingLibrosa}
      onClick={() => void run('analyze')}>{ui('rerunAnalysis')}</button>}
    {!!visualWarnings.length && <details><summary>{ui('partialVisualAnalysis')}</summary>
      <ul>{visualWarnings.map((warning) => <li key={warning}><OperationErrorContent error={warning} fallback={ui('visualMetricsUnavailable')} /></li>)}</ul>
    </details>}
    {isIncompleteWav(musicFailure) && <WaveRecovery key={song} path={song} sessionId={sessionId} disabled={locked} onBusy={setChoosing}
      onRecovered={(next, lost) => {
        if (projectDirection?.music === song) onDirection({ ...direction, music: next });
        setMusicFailure('');
        dismissStudioFailure();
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
          if (panel !== 'shot') clearChoices();
        }}>{label}</button>)}
    </div>
    <div className="studio-inspector-body" ref={inspectorBody}>
    {inspector === 'videos' ? <fieldset disabled={locked}>
      <legend>{t('inputVideos')} <HelpTip text={studioText('contentHelp')} /></legend>
      <div className="studio-source-picker">
        <div className="analysis-controls">
          <span>{count('selectedSourceOne', 'selectedSourceOther', usable.length)}</span>
          {!!paths.length && !confirmClear && <button type="button" className="studio-clear" onClick={() => {
            setPendingRemoval(undefined);
            setPendingSong(undefined);
            setPendingEngine(undefined);
            if (plan) setConfirmClear(true);
            else toggleGroup(paths, false);
          }}>{ui('clearSelection')}</button>}
        </div>
        {confirmClear && <div role="group" className="analysis-controls">
          <span>{t('keepDraft')}</span>
          <button type="button" onClick={() => toggleGroup(paths, false, true)}>{ui('clearSelection')}</button>
          <button type="button" onClick={() => setConfirmClear(false)}>{ui('cancel')}</button>
        </div>}
        {pendingRemoval && plan && <div role="group" className="analysis-controls">
          <span>{studioText('removalWarning')}</span>
          <button type="button" onClick={() => setPendingRemoval(undefined)}>{studioText('keepCurrent')}</button>
          <button type="button" onClick={() => toggleGroup(pendingRemoval, false, true)}>{studioText('confirmRemoval')}</button>
        </div>}
        {!!skipped.length && <div className="studio-skipped" role="status">
          <strong>{count('skippedOne', 'skippedOther', skipped.length)}</strong>
          <p>{t('skippedHelp')}</p>
          <FileDetails paths={skipped} />
          <button type="button" onClick={() => toggleGroup(skipped, false)}>{t('excludeUnavailable', { count: skipped.length })}</button>
        </div>}
        {canAddProject && <button type="button" disabled={!libraryLoaded} onClick={() => {
          setSourceFilter('');
          toggleGroup(projectVideos, true);
        }}>{ui('addProjectVideos')}</button>}
        <input type="search" aria-label={studioText('searchSources')} placeholder={studioText('searchPlaceholder')} value={sourceFilter}
          onChange={(event) => setSourceFilter(event.currentTarget.value)} />
        <div className="studio-source-groups">
          {matchingGroups.map(([folder, sources]) => {
            const selectedCount = sources.filter((path) => selectedSources.has(shotSourceKey(path))).length;
            const filtering = !!sourceFilter.trim();
            const open = filtering || openSourceGroups.includes(folder);
            const selectLabel = studioText(filtering ? 'selectMatches' : 'selectGroup', { folder: nameOf(folder) });
            const planCount = sources.reduce((total, path) => total + (libraryBySource.get(path)?.count ?? 0), 0);
            return <section className="studio-source-group" key={folder}>
              <div className="studio-source-group-header">
                <input type="checkbox" checked={selectedCount === sources.length}
                ref={(node) => { if (node) node.indeterminate = selectedCount > 0 && selectedCount < sources.length; }}
                aria-label={selectLabel} title={selectLabel} onClick={(event) => event.stopPropagation()}
                onChange={(event) => toggleGroup(sources, event.currentTarget.checked)} />
                <button type="button" className="studio-source-group-toggle" aria-expanded={open} disabled={filtering}
                  title={filtering ? studioText('clearSearchToCollapse') : readablePath(folder)}
                  onClick={() => toggleSourceGroup(folder)}>
                  <span aria-hidden="true">{open ? '▾' : '▸'}</span>
                  <span>{studioText('groupCounts', { folder: nameOf(folder), sources: count('sourceOne', 'sourceOther', sources.length),
                    shots: count('shotOne', 'shotOther', planCount) })}</span>
                </button>
              </div>
              {open && <StudioFolderItems key={sourceFilter} paths={sources} selected={selectedSources} toggle={toggleGroup} />}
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
      {usable.length > 0 && <FileDetails paths={usable} remove={path => toggleGroup([path], false)} />}
      {coverage.shots > 0 && <p className="studio-coverage">{studioText('analysisCoverage', coverage)}</p>}
      {contentTargets.length > 0 && <button type="button" disabled={locked || !libraryLoaded}
        title={studioText('contentHelp')} onClick={() => void run('completeContent')}>{studioText('completeContent')}</button>}
    </fieldset> : <StudioDirectionPanel sessionId={sessionId} panel={inspector} direction={direction} selection={selection} sections={sections} plan={plan} fps={fps} disabled={locked}
      onDirection={commitDirection} onSelect={selectItem} onEdit={editCut} swapping={swapFrom !== undefined} canGenerate={Boolean(analysis)}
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
      {plan && analysis?.source === plan.music && sections.length > 1 && <label className="studio-transfer-marks">
        <input type="checkbox" checked={includeMarks} disabled={locked} onChange={event => setIncludeMarks(event.currentTarget.checked)} />
        {studioText('transferMarks')}
      </label>}
      {!locked && generationHint && <span className="studio-next" role="status">{generationHint}</span>}
      <button className={plan ? undefined : 'studio-primary'} title={generationHint}
        disabled={locked || Boolean(generationHint)} onClick={() => void run('generate')}>{t('generate')}</button>
      {plan && <button type="button" disabled={locked || Boolean(generationHint)} onClick={() => void run('variant')}>{studioText('variant')}</button>}
      {history.undo.length > 0 && <button type="button" disabled={locked} onClick={() => stepHistory('undo')}>{studioText('undo')}</button>}
      {history.redo.length > 0 && <button type="button" disabled={locked} onClick={() => stepHistory('redo')}>{studioText('redo')}</button>}
      <button type="button" disabled={locked} onClick={() => void run('save')}>{studioText('saveProject')}</button>
      {plan && <button className={transferred ? undefined : 'studio-primary'} disabled={locked || !libraryLoaded || blockedDraft}
        onClick={() => void run('apply')}>{studioText(transferred ? 'addCopy' : 'transfer')}</button>}
      {transferred && <button className="studio-primary" disabled={locked}
        onClick={() => onAgentLocate(transferred.clip, transferred.seconds)}>{studioText('viewTransfer')}</button>}
    </div>
    {projectPath && agentOpen && agentHost && !settingsOpen && <AgentPanel key={surface} host={agentHost} sessionId={sessionId} studio={enabled}
      elapsed={<AnalysisElapsed started={started} />} cancelling={cancelling}
      configure={() => onOpenEngineSettings('agent')}
      busy={agentWork?.surface === surface} phase={agentWork?.surface === surface ? agentWork.phase : undefined}
      blocked={locked || !libraryLoaded} turns={agentTurns.slice(agentVisibleFrom)} usage={agentUsage} compacted={agentCompacted}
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


function WaveRecovery({ path, sessionId, disabled, onBusy, onRecovered }: {
  path: string; sessionId: string; disabled: boolean;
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
    <button disabled={disabled || busy} onClick={() => void recover()}>{busy ? ui('checkingWavCopy') : ui('continueWithRecoveredAudio')}</button>
    {error && <AnalysisError message={error} />}
  </div>;
}

function AnalysisError({ message, music, retry }: { message: string; music?: boolean; retry?: () => void }) {
  const ui = useInterfaceText();
  const corrupt = /corrupt input packet|1094995529|invalid data found when processing input/i.test(message);
  return <div role="alert" className="studio-error">
    {corrupt ? <p>{ui('decoderRejected')}</p> : <OperationErrorContent error={message} fallback={ui(music ? 'musicAnalysisFailed' : 'analysisFailed')} />}
    {corrupt && <details><summary>{ui('technicalDetails')}</summary><pre>{message}</pre></details>}
    {retry && <button type="button" onClick={retry}>{ui('retry')}</button>}
  </div>;
}
