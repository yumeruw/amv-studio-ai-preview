import { Channel, invoke } from '@tauri-apps/api/core';
import { createRefreshableQuery } from './refreshableQuery';

export type MediaType = 'video' | 'audio' | 'image';

export interface FrameTime {
  value: number;
  timebase_num: number;
  timebase_den: number;
}

/** Position is relative to the project canvas. Zoom and opacity are percentages. */
export interface ClipTransform {
  x: number;
  y: number;
  zoom: number;
  rotation: number;
  opacity: number;
}

export interface TimelineClip {
  id: string;
  media_id: string;
  start: FrameTime;
  source_in: FrameTime;
  playback_rate?: number;
  transform?: ClipTransform;
  duration: FrameTime;
  /** Optional per-clip audio controls; absent values are neutral for older projects. */
  audio?: ClipAudioSettings;
  locked_for_agent?: boolean;
}

export interface TimelineTrack {
  id: string;
  locked?: boolean;
  name: string;
  kind: MediaType;
  clips: TimelineClip[];
  /** Optional for compatibility with projects created before track audio controls existed. */
  audio?: TrackAudioSettings;
}

export interface TrackAudioSettings {
  muted?: boolean;
  solo?: boolean;
  /** Per-track gain in dB. 0 dB is neutral; the current playback path supports attenuation only. */
  volume_db?: number;
}

export interface ClipAudioSettings {
  muted?: boolean;
  /** Per-clip gain in dB. Mute remains the exact-silence control. */
  volume_db?: number;
}

export interface TimelineMarker {
  id: string;
  frame: number;
  label: string;
}

export interface TimelineData {
  tracks: TimelineTrack[];
  markers?: TimelineMarker[];
}

export interface ExactFrameRate {
  numerator: number;
  denominator: number;
}

export interface MediaMetadata {
  container?: string;
  codec?: string;
  duration_seconds?: number;
  width?: number;
  height?: number;
  frame_rate?: ExactFrameRate;
  sample_rate_hz?: number;
  channels?: number;
}

export interface MediaReference {
  id: string;
  path: string;
  name: string;
  media_type: MediaType;
  metadata?: MediaMetadata;
  missing: boolean;
}

export interface ProjectDocument {
  id: string;
  name: string;
  resolution: string;
  fps: number;
  created_at: number;
  modified_at: number;
  schema_version: number;
  media: MediaReference[];
  timeline: TimelineData;
  studio_direction?: import('./studioDirection').StudioDirection;
  studio_sources?: string[];
}

export interface ProjectSummary {
  id: string;
  path: string;
  name: string;
  resolution: string;
  fps: number;
  created_at: number;
  modified_at: number;
  schema_version: number;
  media_count: number;
}

export interface ProjectRecoverySummary {
  recovery_id: string;
  project_id: string;
  project_name: string;
  captured_at: number;
  last_saved_at: number | null;
  source_path: string | null;
  source_state: 'unchanged' | 'changed' | 'missing' | 'unsaved' | string;
}

export interface ProjectRecoveryList {
  snapshots: ProjectRecoverySummary[];
  warnings: string[];
}

export interface ProjectRecoveryWriteResponse {
  recovery_id: string;
  captured_at: number;
}

export interface ProjectRecoveryRestoreResponse {
  recovery_id: string;
  document: ProjectDocument;
  session_id: string | null;
  path: string | null;
  source_changed: boolean;
}

export interface CreateProjectRequest {
  name: string;
  resolution?: string;
  fps?: number;
}

export interface ProjectSessionInfo {
  session_id: string;
  path: string;
}

export interface ProjectSessionResponse extends ProjectSessionInfo {
  document: ProjectDocument;
}

export interface TimelineExportProgress {
  requestId: string;
  progress: number;
  stage: 'checkingSources' | 'mixingAudio' | 'encoding' | 'verifying' | 'complete';
}

export interface TimelineExportResult {
  outputPath: string;
  width: number;
  height: number;
  fpsNumerator: number;
  fpsDenominator: number;
  durationSeconds: number;
  encoderUsed: string;
  fallbackReason: string | null;
}

export type H264EncoderChoice = 'auto' | 'libx264' | 'nvenc' | 'amf' | 'qsv' | 'vaapi';
export type ExportVideoQuality = 'low' | 'standard' | 'high' | 'maximum';

export interface ExportOutputOptions {
  frameRate?: string;
  stopAtLastPicture?: boolean;
  audioEnabled: boolean;
  audioBitrateKbps?: number;
  audioSampleRate?: number;
}
export interface AvailableH264Encoder { encoder: string; device: string | null }

export const detectH264Hardware = (refresh = false) =>
  invoke<AvailableH264Encoder[]>('detect_h264_hardware', { refresh });

export interface IntelligenceSettings {
  cpu_threads: number | null;
  ram_bytes: number | null;
  gpus: {
    name: string;
    dedicated_bytes: number | null;
    free_dedicated_bytes: number | null;
    local_budget_remaining_bytes: number | null;
  }[];
  local_librosa: boolean;
  local_music_bytes: number | null;
  scene_index_bytes: number | null;
  thumbnail_bytes: number | null;
  proxy_bytes: number | null;
  model_bytes: number | null;
  temporary_bytes: number | null;
}

export type IntelligenceSettingsScope = 'music' | 'hardware' | 'storage';
export const readIntelligenceSettings = (scope?: IntelligenceSettingsScope) =>
  invoke<IntelligenceSettings>('read_intelligence_settings', { scope });

export const listProjects = () => invoke<ProjectSummary[]>('list_projects');
export const createDraftSession = (document: ProjectDocument) =>
  invoke<ProjectSessionResponse>('create_draft_session', { document });

export const openProjectAtPath = (path: string, locale: string) =>
  invoke<ProjectSessionResponse>('open_project_at_path', { path, locale });

export const createDemoProject = (locale: string) =>
  invoke<ProjectSessionResponse>('create_demo_project', { locale });

export const createProjectAtPath = (path: string, req: CreateProjectRequest) =>
  invoke<ProjectSessionResponse>('create_project_at_path', { path, req });

export const createProjectFromDocumentAtPath = (
  path: string,
  document: ProjectDocument,
  recoveryId?: string,
  sourceSessionId?: string,
) => invoke<ProjectSessionResponse>('create_project_from_document_at_path', {
  path,
  document,
  recoveryId: recoveryId ?? null,
  sourceSessionId: sourceSessionId ?? null,
});

export const saveProjectSession = (sessionId: string, document: ProjectDocument) =>
  invoke<ProjectSessionResponse>('save_project_session', {
    sessionId,
    document,
  });

export const closeProjectSession = (sessionId: string) =>
  invoke<void>('close_project_session', { sessionId });

export const saveProjectRecovery = (
  document: ProjectDocument,
  sessionId?: string,
  recoveryId?: string,
) => invoke<ProjectRecoveryWriteResponse | null>('save_project_recovery', {
  document,
  sessionId: sessionId ?? null,
  recoveryId: recoveryId ?? null,
});

export const listProjectRecoveries = () =>
  invoke<ProjectRecoveryList>('list_project_recoveries');

export const restoreProjectRecovery = (recoveryId: string, locale: string) =>
  invoke<ProjectRecoveryRestoreResponse>('restore_project_recovery', { recoveryId, locale });

export const discardProjectRecovery = (recoveryId: string, expectedCapturedAt?: number) =>
  invoke<void>('discard_project_recovery', { recoveryId, expectedCapturedAt: expectedCapturedAt ?? null });

export const openProjectFolder = (sessionId: string) =>
  invoke<void>('open_project_folder', { sessionId });

export const openRecentProjectFolder = (path: string) =>
  invoke<void>('open_recent_project_folder', { path });

export const removeRecentProject = (path: string) =>
  invoke<void>('remove_recent_project', { path });
export const trashRecentProject = (path: string, locale: string) =>
  invoke<boolean>('trash_recent_project', { path, locale });

export async function createMediaReferences(paths: string[], sessionId: string, locale: string,
  onProgress?: (completed: number) => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const requestId = signal ? crypto.randomUUID() : undefined;
  let started = false;
  let sent = false;
  const cancel = () => {
    if (!started || sent || !requestId) return;
    sent = true;
    void invoke('cancel_media_import', { requestId }).catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await invoke<MediaReference[]>('create_media_references', {
      req: { paths, requestId }, sessionId, locale,
      onProgress: new Channel<number>(completed => {
        // The initial zero acknowledges registration, even if the user
        // cancelled while the command was still queued.
        started = true;
        if (signal?.aborted) cancel();
        else onProgress?.(completed);
      }),
    });
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

export async function refreshProjectMedia(sessionId: string, media: MediaReference[]): Promise<MediaReference[]> {
  if (!media.length) return media;
  const missing = await invoke<boolean[]>('refresh_project_media', { sessionId, paths: media.map(m => m.path) });
  if (!Array.isArray(missing) || missing.length !== media.length || missing.some(flag => typeof flag !== 'boolean')) {
    throw new Error('sessionUnavailable');
  }
  return media.every((m, i) => m.missing === missing[i]) ? media
    : media.map((m, i) => m.missing === missing[i] ? m : { ...m, missing: missing[i]! });
}

export type RelinkScan = { id: string; paths: string[]; incomplete: boolean };
export const pickRelinkFolder = (sessionId: string, names: string[], recursive: boolean, locale: string) =>
  invoke<RelinkScan | null>('pick_relink_folder', { sessionId, names, recursive, locale });
export const verifyRelinkMedia = (sessionId: string, scanId: string | null, path: string) =>
  invoke<{ reference: MediaReference; version: string }>('verify_relink_media', { sessionId, scanId, path });
export const confirmRelinkMedia = (sessionId: string, files: [string, string][]) =>
  invoke<void>('confirm_relink_media', { sessionId, files });
export const clearRelinkCandidates = (sessionId: string, scanId: string) =>
  invoke<void>('clear_relink_candidates', { sessionId, scanId });

export const pickSessionMedia = (sessionId: string, title: string, filter: string, extensions: string[], multiple: boolean) =>
  invoke<string[]>('pick_session_media', { sessionId, title, filter, extensions, multiple });

export const allowVideoPreview = (path: string, sessionId: string) =>
  invoke<string>('allow_video_preview', { path, sessionId });

export const allowAudioPreview = (path: string, sessionId: string) =>
  invoke<string>('allow_audio_preview', { path, sessionId });

export const allowImagePreview = (path: string, sessionId: string) =>
  invoke<string>('allow_image_preview', { path, sessionId });

export const getImageThumbnail = (path: string, sessionId: string) =>
  invoke<string>('get_image_thumbnail', { path, sessionId });

export const getVideoThumbnail = (path: string, sessionId: string) =>
  invoke<string>('get_video_thumbnail', { path, sessionId });

export const getVideoThumbnails = (path: string, timesSeconds: number[], sessionId: string) =>
  invoke<string[]>('get_video_thumbnails', { path, timesSeconds, sessionId });

export const getAvailableVideoThumbnails = (path: string, timesSeconds: number[], sessionId: string) =>
  invoke<Array<string | null>>('get_video_thumbnails', { path, timesSeconds, sessionId, allowPartial: true });

type VideoThumbnailEvent = { kind: 'started' } | { kind: 'frame'; index: number; path: string | null };

export async function streamVideoThumbnails(path: string, timesSeconds: number[], sessionId: string,
  onFrame: (index: number, path: string | null) => void, signal: AbortSignal, fingerprints = false) {
  if (signal.aborted) return [];
  const requestId = crypto.randomUUID();
  let started = false;
  const cancel = () => {
    if (started) void invoke('cancel_video_thumbnails', { requestId }).catch(() => undefined);
  };
  const channel = new Channel<VideoThumbnailEvent>((event) => {
    if (event.kind === 'started') {
      started = true;
      if (signal.aborted) cancel();
    } else if (!signal.aborted) {
      onFrame(event.index, event.path);
    }
  });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await invoke<Array<string | null>>('get_video_thumbnails', {
      path, timesSeconds, sessionId, allowPartial: true, requestId, onThumbnail: channel, fingerprints,
    });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export const getAudioWaveform = (path: string, sessionId: string) =>
  invoke<string>('get_audio_waveform', { path, sessionId });

export interface MusicAnalysis {
  duration_seconds: number;
  bpm: number | null;
  onsets: Array<{ time_seconds: number; strength: number | null; accent: boolean }>;
  beats_seconds: number[];
  downbeats_seconds: number[];
  intensity: Array<{ time_seconds: number; rms: number }>;
  rhythm_engine: 'rust' | 'beat_this' | 'librosa';
  energy_engine?: 'librosa';
  structure_bpm?: number | null;
  fallback_reason: string | null;
  sections: Array<{ start_seconds: number; end_seconds: number; kind: string }>;
  drops_seconds: number[];
  waveform: number[];
}

export interface MusicAnalysisOptions {
  engine?: 'auto' | 'rust' | 'beat_this' | 'librosa';
  model?: 'auto' | 'small';
  device?: 'auto' | 'cpu' | 'nvidia' | 'amd' | 'intel';
  allow_rust_fallback?: boolean;
}

export type MusicProgress = { stage: 'features' | 'decode' | 'librosa' | 'beat_this' | 'complete' };

export function analyzeMusic(source: string, sessionId: string, requestId: string,
  options?: MusicAnalysisOptions, onProgress?: (progress: MusicProgress) => void) {
  const channel = new Channel<MusicProgress>(onProgress);
  return invoke<MusicAnalysis>('analyze_music', { source, sessionId, requestId, options, onProgress: channel });
}

export const checkBeatThisInstallation = () => invoke<void>('check_beat_this_installation');
export const beatThisPresent = () => invoke<boolean>('beat_this_present');

export const cancelMusicAnalysis = (requestId: string) =>
  invoke<boolean>('cancel_music_analysis', { requestId });

export type ShotEngine = 'ffmpeg_scdet' | 'amv_tools' | 'amv_tools_nvdec' | 'amv_tools_hybrid' | 'amv_tools_hybrid_nvdec';

export type ShotReviewCandidate = {
  start_us: number;
  end_us: number;
  kind: 'return' | 'transition';
};

export type ShotReview = {
  id: string;
  version: number;
  from_detector: boolean;
  truncated: boolean;
  candidates: ShotReviewCandidate[];
};

export interface ShotProgress {
  analyzed_us: number;
  end_us: number;
  visual: boolean;
  metadata?: boolean;
  cpu_fallback?: boolean;
  cpu_decode?: boolean;
}

export interface ShotVisualMetrics {
  intensity: number | null;
  activity: number | null;
  motion_type: 'static' | 'pan_left' | 'pan_right' | 'tilt_up' | 'tilt_down' | 'zoom_in' | 'zoom_out' | 'shake' | null;
  motion_magnitude: number | null;
  brightness: number;
  contrast: number;
  flash_count: number | null;
  palette?: Array<[color: string, share: number, bucket: string]>;
  palette_device?: 'cpu' | 'cuda';
}

export interface ShotAnalysis {
  schema_version: 2;
  review?: ShotReview;
  engine: ShotEngine;
  source: string;
  cached: boolean;
  visual_warning: string | null;
  semantic_count: number;
  visual_ready: boolean;
  scenes: Array<{ start_us: number; end_us: number; visual_change?: number; visual?: ShotVisualMetrics;
    content?: ShotContent; previous_similarity?: number }>;
}

export type ShotContent = {
  samples: number;
  layout_revision?: number;
  artifact: 'black' | 'credits' | 'text_card' | null;
  tags: { name: string; category: 0 | 4 | 9; score: number; frames: number }[];
  fingerprints?: string[];
};

export function analyzeVideoShots(
  source: string,
  sessionId: string,
  requestId: string,
  onProgress: (progress: ShotProgress) => void,
  engine?: ShotEngine,
  threshold?: number,
  libraryOnly = false,
  force = false,
  options?: { enrich: boolean; existingCuts: boolean; narrative?: boolean; reviewOnly?: boolean; autoDecode?: boolean },
) {
  const channel = new Channel<ShotProgress>();
  channel.onmessage = onProgress;
  return invoke<ShotAnalysis>('analyze_video_shots', {
    source, sessionId, requestId, engine, threshold, libraryOnly, force, ...options, onProgress: channel,
  });
}

export const pickShotFolder = (title: string, sessionId: string) => invoke<string[]>('pick_shot_folder', { title, sessionId });
export interface IndexedVideoSource {
  source: string;
  threshold: number;
  engine: ShotEngine;
  count: number;
  semantic_count: number;
  wd_count?: number;
  visual_ready: boolean;
  status: 'ready' | 'stale' | 'missing';
  authorized: boolean;
  retired: boolean;
}
export const listIndexedSources = (sessionId: string, global = false) =>
  invoke<IndexedVideoSource[]>('list_indexed_sources', { sessionId, global });
export const authorizeDerushSources = (sessionId: string, sources: string[], locale: string, projectSessionId?: string) =>
  invoke<boolean | { unavailable: string[] }>('authorize_derush_sources', { sessionId, sources, locale, projectSessionId });
export const setDerushRetired = (sources: string[], retired: boolean) =>
  invoke<void>('set_derush_retired', { sources, retired });
export const relinkDerushSource = (sessionId: string, source: string, replacement: string) =>
  invoke<void>('relink_derush_source', { sessionId, source, replacement });
export const removeIndexedSources = (sources: string[], locale: string) =>
  invoke<{ removed: number; skipped: number; removed_sources: string[] }>('remove_indexed_sources', { sources, locale });

export type SemanticModelStatus = { supported: boolean; installed: boolean; cuda_installed: boolean; model_bytes: number; revision: string;
  update_available?: boolean; cuda_update_available?: boolean };
export type VisualToolsStatus = {
  inventory_only?: boolean;
  supported: boolean; hybrid_supported: boolean; cached_weights_available: boolean;
  download_weights_available: boolean; weights_present: boolean;
  ffmpeg_error: string | null; visual_error: string | null; nvdec_error: string | null;
  weights_error: string | null; cpu_error: string | null; cuda_error: string | null;
  cpu_update_available?: boolean;
};
type VisualProbe = 'inventory' | 'full' | 'hardware' | 'motion' | 'advanced_cpu' | 'advanced_nvidia'
  | 'hybrid_auto' | 'hybrid_cpu' | 'hybrid_nvidia';
const visualQueries = new Map<VisualProbe, ReturnType<typeof createRefreshableQuery<VisualToolsStatus>>>();
function visualQuery(probe: VisualProbe) {
  let query = visualQueries.get(probe);
  if (!query) {
    query = createRefreshableQuery(() => invoke<VisualToolsStatus>('visual_tools_status', { probe }),
      probe === 'inventory' ? 1000 : 30_000);
    visualQueries.set(probe, query);
  }
  return query;
}
export function invalidateVisualToolsStatus() {
  for (const query of visualQueries.values()) query.invalidate();
}
export function publishVisualToolsStatus(status: VisualToolsStatus) {
  invalidateVisualToolsStatus();
  visualQuery(status.inventory_only ? 'inventory' : 'full').publish(status);
}
export function visualToolsStatus(force = false, scope: 'full' | 'motion' | 'hardware' = 'full') {
  const query = visualQuery(scope);
  const pending = query.pending() ?? visualQuery('full').pending();
  if (pending) return pending;
  if (force) return query.read(true);
  const cached = query.peek() ?? visualQuery('full').peek();
  return cached ? Promise.resolve(cached) : visualQuery('inventory').read();
}
export function visualStatusFor(method: 'ffmpeg' | 'advanced' | 'hybrid', hardware: 'auto' | 'cpu' | 'nvidia', force = false) {
  if (method === 'ffmpeg') return visualToolsStatus();
  const full = visualQuery('full').pending() ?? visualQuery('full').peek();
  if (full && !force) return Promise.resolve(full);
  const probe: VisualProbe = method === 'hybrid' ? `hybrid_${hardware}`
    : hardware === 'nvidia' ? 'advanced_nvidia' : 'advanced_cpu';
  return visualQuery(probe).read(force);
}
export type VisualPackAction = 'install_visual' | 'install_cuts_cpu' | 'install_cuts_cuda' | 'install_transnet' | 'import_transnet' | 'uninstall_transnet';
export type DependencyInstall = 'install_librosa' | 'install_media';
export type BeatThisAction = 'install_beat_this' | 'uninstall_beat_this';
export type LibrosaStatus = { supported: boolean; present: boolean; verified?: boolean; ready: boolean; details: string | null };
export type MediaDependenciesStatus = { platform: string; arch: string; version: string | null; can_install: boolean;
  download_bytes?: number | null; disk_bytes?: number | null; details: string | null };
type VisualSetupStatus = { supported: boolean; present: boolean; ready: boolean; verified?: boolean };
export async function visualSetupStatus(verify = false): Promise<VisualSetupStatus> {
  const inventory = await invoke<VisualSetupStatus>('visual_setup_status', { inventoryOnly: true });
  if (!inventory.present || !inventory.supported) return inventory;
  // Share an active OpenCV calculation with the Motion panel. A passive
  // inventory never starts it, including when setup is opened from Settings.
  const active = visualQuery('motion').pending() ?? visualQuery('full').pending();
  if (!verify && !active) return inventory;
  const status = await (active ?? visualToolsStatus(true, 'motion'));
  return { ...inventory, ready: !status.inventory_only && !status.visual_error, verified: !status.inventory_only };
}
export const librosaStatus = (verify = false) => invoke<LibrosaStatus>('librosa_status', { inventoryOnly: !verify });
export const mediaDependenciesStatus = () => invoke<MediaDependenciesStatus>('media_dependencies_status');
export type SemanticProgress = {
  stage: 'download' | 'runtime' | 'python' | 'dependencies' | 'test_model' | 'heartbeat' | 'extract' | 'verify' | 'frames' | 'inference';
  completed: number;
  total: number | null;
  device?: 'cpu' | 'cuda';
};
export type SemanticMotion = NonNullable<ShotVisualMetrics['motion_type']>;
export type SemanticFilters = { source_query?: string; min_seconds?: number; min_intensity?: number; motion?: SemanticMotion };
export type SemanticMatch = { source: string; start_us: number; end_us: number; score: number; content?: ShotContent };
export type WdVariant = 'vit' | 'eva02';
export type WdStatus = { supported: boolean; selected: WdVariant | null; update_available?: boolean;
  models: { variant: WdVariant; installed: boolean; model_bytes: number }[] };
export type SemanticOperation = { kind: 'install' | 'uninstall' | 'install_cuda' | 'uninstall_cuda' | VisualPackAction | DependencyInstall | BeatThisAction }
  | { kind: 'install_wd'; variant: WdVariant; activate_if_unset?: boolean }
  | { kind: 'uninstall_wd'; variant: WdVariant }
  | { kind: 'select_wd'; variant: WdVariant | null }
  | { kind: 'index_wd'; source: string; variant: WdVariant; frame_batch?: string }
  | { kind: 'index'; source: string; frame_batch?: string }
  | { kind: 'prepare_frames'; source: string; frame_batch: string }
  | { kind: 'release_frames'; frame_batch: string }
  | { kind: 'text'; query: string; sources?: string[]; filters?: SemanticFilters; with_content?: boolean }
  | { kind: 'similar'; source: string; start_us: number; filters?: SemanticFilters };
type SemanticOutput = { kind: 'model'; status: SemanticModelStatus }
  | { kind: 'dependencies' }
  | { kind: 'frames_prepared' | 'frames_released' }
  | { kind: 'wd'; status: WdStatus }
  | { kind: 'cuts'; status: VisualToolsStatus }
  | { kind: 'indexed'; count: number; cached: boolean }
  | { kind: 'matches'; scenes: SemanticMatch[]; indexed_sources: number; reason?: 'unwantedShot' | 'scenesTooShort' };
export const semanticModelStatus = () => invoke<SemanticModelStatus>('semantic_model_status');
export const wdTaggerStatus = () => invoke<WdStatus>('wd_tagger_status');
export const cancelSemanticJob = (requestId: string) => invoke<boolean>('cancel_semantic_job', { requestId });
export function runSemanticJob(requestId: string, operation: SemanticOperation, sessionId?: string,
  onProgress?: (progress: SemanticProgress) => void) {
  return invoke<SemanticOutput>('run_semantic_job', {
    requestId, operation, sessionId, onProgress: new Channel<SemanticProgress>(onProgress),
  });
}
export const recoverWaveCopy = (source: string, sessionId: string) =>
  invoke<{ path: string; missing_seconds: number } | null>('recover_wave_copy', { source, sessionId });
export const findRecoveredWaveCopy = (source: string, sessionId: string) =>
  invoke<{ path: string; missing_seconds: number } | null>('find_recovered_wave_copy', { source, sessionId });

export const cancelVideoShots = (requestId: string) =>
  invoke<boolean>('cancel_video_shots', { requestId });

export const getProjectThumbnail = (path: string) =>
  invoke<string | null>('get_project_thumbnail', { path });

export const prepareTimelineExport = (requestId: string) =>
  invoke<void>('prepare_timeline_export', { requestId });

export const cancelTimelineExport = (requestId: string, abandon = false) =>
  invoke<boolean>('cancel_timeline_export', { requestId, abandon });

export const generateProxyVideo = (source: string, sessionId: string, requestId: string, height?: 480 | 720) =>
  invoke<string>('generate_proxy_video', { source, sessionId, requestId, height });

export const cancelProxyVideo = (requestId: string) =>
  invoke<boolean>('cancel_proxy_video', { requestId });

export type EditableTimelineFormat = 'xml' | 'otio';

export interface EditableTimelineResult {
  outputPath: string;
  clips: number;
  frames: number;
  sources: number;
  audioTracks: number;
  videoTracks: number;
}

export const exportEditableTimeline = (
  project: ProjectDocument, projectPath: string, sessionId: string,
  outputPath: string, requestId: string, format: EditableTimelineFormat,
) => invoke<EditableTimelineResult>('export_editable_timeline', {
  project, projectPath, sessionId, outputPath, requestId, format,
});

export const exportTimelineMp4 = (
  project: ProjectDocument,
  projectPath: string,
  sessionId: string,
  outputPath: string,
  requestId: string,
  encoder: H264EncoderChoice,
  width: number,
  height: number,
  quality: ExportVideoQuality,
  videoBitrateMbps?: number,
  outputOptions?: ExportOutputOptions,
) => invoke<TimelineExportResult>('export_timeline_mp4', {
  project,
  projectPath,
  sessionId,
  outputPath,
  requestId,
  encoder,
  width,
  height,
  quality,
  videoBitrateMbps,
  outputOptions,
});

export const errorMessage = (error: unknown, fallback: string) => {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return fallback;
};

export const mergeMediaReferences = (
  current: MediaReference[],
  incoming: MediaReference[],
): MediaReference[] => {
  const keys = new Set(current.map((media) => media.path.replace(/\//g, '\\').toLowerCase()));
  return [...current, ...incoming.filter((media) => {
    const key = media.path.replace(/\//g, '\\').toLowerCase();
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  })];
};
