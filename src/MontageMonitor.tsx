import { useInterfaceText } from './LocaleProvider';
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { playableMediaUrl } from './playableMedia';
import { allowAudioPreview, allowImagePreview, allowVideoPreview, errorMessage } from './projectApi';
import type { ActiveTimelineMedia } from './timelinePlayback';
import { areTimelineSourcesReady, montageMediaElementVolume, prepareTimelinePlayback } from './timelinePlayback';
import { createMontageDriftTracker, observeMontagePlayAttempt } from './montageMediaPlayback';
import { markMontageSourceNotReady, markMontageSourceReady, shouldRearmPlaybackGate } from './montageReadiness';
import type { PlaybackGateRequest } from './montageReadiness';
import type { ProjectDocument } from './projectApi';
import type { TimelineMonitorClock } from './timelineMonitorClock';
import { createTransformPreview, transformStyle, type TransformPreview } from './clipTransform';

interface MontageMonitorProps {
  project: ProjectDocument;
  sessionId?: string;
  timeClock: TimelineMonitorClock;
  playing: boolean;
  seekRevision: number;
  volume: number;
  playbackRate: number;
  muted: boolean;
  onPlaybackReady?: (ready: boolean) => void;
  onCancelStart?: () => void;
  onError?: (message: string) => void;
  proxySources?: Record<string, string>;
  onProxyFailure?: (mediaId: string) => void;
  transformPreview?: TransformPreview;
  /** Follow an independently running editor clock, without opening sound tracks. */
  externalDisplay?: boolean;
}

type PlaybackSourceKind = 'video' | 'audio' | 'image';

const sourceKey = (entry: ActiveTimelineMedia) => `${entry.media?.id ?? ''}:${entry.media?.media_type ?? ''}:${entry.media?.path ?? ''}`;
const playbackReadyKey = (entry: ActiveTimelineMedia) => `${entry.clip.id}:${sourceKey(entry)}`;

function MontageMediaElement({
  entry,
  src,
  kind,
  playing,
  seekRevision,
  volume,
  playbackRate,
  muted,
  preparing,
  onReady,
  onNotReady,
  onError,
  onUnsupported,
  zIndex,
}: {
  entry: ActiveTimelineMedia;
  src: string;
  kind: 'video' | 'audio';
  playing: boolean;
  seekRevision: number;
  volume: number;
  playbackRate: number;
  muted: boolean;
  preparing: boolean;
  onReady: (clipId: string) => void;
  onNotReady: (clipId: string) => void;
  onError: (message: string) => void;
  onUnsupported: () => void;
  zIndex: number;
}) {
  const ui = useInterfaceText();
  const elementRef = useRef<HTMLMediaElement>(null);
  const operationRef = useRef(0);
  const playbackIntentRef = useRef(false);
  const previousPreparation = useRef<{ src: string; seekRevision: number } | null>(null);
  const readyKey = playbackReadyKey(entry);
  const driftTracker = useRef<ReturnType<typeof createMontageDriftTracker>>(undefined);
  const currentRef = useRef({ sourceSeconds: entry.sourceSeconds, playing, volume, muted, audioAudible: entry.audioAudible, audioGain: entry.audioGain });
  const onErrorRef = useRef(onError);
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const onReadyRef = useRef(onReady);
  currentRef.current = { sourceSeconds: entry.sourceSeconds, playing, volume, muted, audioAudible: entry.audioAudible, audioGain: entry.audioGain };
  onErrorRef.current = onError;
  onReadyRef.current = onReady;
  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    element.preservesPitch = true;
    element.playbackRate = playbackRate;
    driftTracker.current = createMontageDriftTracker(playbackRate);
  }, [playbackRate, src, seekRevision, playing]);

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    const notifyReady = () => onReadyRef.current(readyKey);
    onNotReady(readyKey);
    if (element.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) notifyReady();
    element.addEventListener('canplay', notifyReady);
    return () => {
      element.removeEventListener('canplay', notifyReady);
      // Pausing alone leaves detached media downloading and can exhaust
      // the local server's connections while scrubbing. A source change
      // or Strict Mode effect replay still has a connected player.
      if (!element.isConnected) {
        element.removeAttribute('src');
        element.load();
      }
      onNotReady(readyKey);
    };
  }, [readyKey, src, onNotReady]);

  // A ripple, trim or undo can change the paused source frame without moving
  // the timeline cursor. During playback the native clock must keep running.
  const pausedSourceSeconds = playing ? undefined : entry.sourceSeconds;
  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    const operation = ++operationRef.current;
    playbackIntentRef.current = playing;
    const prepared = previousPreparation.current;
    const { sourceSeconds } = currentRef.current;
    previousPreparation.current = preparing ? { src, seekRevision } : null;
    const preparedFrame = playing && prepared?.src === src && prepared.seekRevision === seekRevision
      && !element.seeking && element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
      && Math.abs(element.currentTime - sourceSeconds) <= 0.03;

    if (!preparedFrame && element.readyState >= HTMLMediaElement.HAVE_METADATA
      && Number.isFinite(sourceSeconds)
      && Math.abs(element.currentTime - sourceSeconds) > 1e-5) {
      try { element.currentTime = Math.max(0, sourceSeconds); } catch { /* Wait for media metadata. */ }
    }

    if (!playing) {
      element.pause();
      return () => {
        if (operationRef.current === operation) {
          operationRef.current += 1;
          playbackIntentRef.current = false;
        }
      };
    }

    const start = () => {
      if (operationRef.current !== operation) return;
      const latest = currentRef.current;
      element.volume = montageMediaElementVolume(latest.volume, latest.audioGain);
      element.muted = latest.muted || !latest.audioAudible;
      if (element.readyState >= HTMLMediaElement.HAVE_METADATA
        && Math.abs(element.currentTime - latest.sourceSeconds) > 0.08) {
        try { element.currentTime = Math.max(0, latest.sourceSeconds); } catch { /* Native seek can be deferred. */ }
      }
      observeMontagePlayAttempt(
        element.play(),
        () => operationRef.current === operation,
        () => playbackIntentRef.current && currentRef.current.playing,
        () => element.pause(),
        () => onErrorRef.current(uiRef.current('monitorPlayFailed', { value: entry.media?.name ?? uiRef.current('thisMedia') })),
      );
    };

    if (element.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) start();
    else element.addEventListener('canplay', start, { once: true });
    return () => {
      if (operationRef.current === operation) {
        operationRef.current += 1;
        playbackIntentRef.current = false;
      }
      element.removeEventListener('canplay', start);
      element.pause();
    };
  }, [entry.clip.id, entry.clip.playback_rate, entry.media?.name, pausedSourceSeconds, playing, preparing, seekRevision, src]);

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    element.volume = montageMediaElementVolume(volume, entry.audioGain);
    element.muted = muted || !entry.audioAudible;
  }, [volume, muted, entry.audioGain, entry.audioAudible]);

  useEffect(() => {
    const element = elementRef.current;
    const trackDrift = driftTracker.current;
    if (!element || !playing || !trackDrift) return;
    const drift = element.currentTime - entry.sourceSeconds;
    // At 4× clip speed and 4× transport speed the element is already at its maximum.
    const nextRate = Math.min(16, Math.max(0.0625, trackDrift(performance.now(), drift,
      !element.paused && !element.seeking && !element.ended && element.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA)));
    if (nextRate !== element.playbackRate) element.playbackRate = nextRate;
  }, [entry.sourceSeconds, playing]);

  const handleMetadata = () => {
    const element = elementRef.current;
    if (!element) return;
    try { element.currentTime = Math.max(0, currentRef.current.sourceSeconds); } catch { /* Metadata may still be incomplete. */ }
  };
  const handleMediaError = () => {
    onReadyRef.current(playbackReadyKey(entry));
    if (elementRef.current?.error?.code === 4) {
      onUnsupported();
      onErrorRef.current(ui('monitorCodecUnsupported', { value: entry.media?.name ?? ui('thisMedia') }));
      return;
    }
    onErrorRef.current(kind === 'video'
      ? ui('monitorVideoUnreadable', { value: entry.media?.name ?? ui('unnamed') })
      : ui('monitorAudioUnreadable', { value: entry.media?.name ?? ui('unnamed') }));
  };

  if (kind === 'video') {
    return <video
      ref={elementRef as React.RefObject<HTMLVideoElement>}
      className="montage-composite-layer"
      data-montage-clip={entry.clip.id}
      style={{ zIndex, ...transformStyle(entry.clip.transform, preparing) }}
      src={src}
      preload="auto"
      playsInline
      muted={muted || !entry.audioAudible}
      aria-hidden="true"
      tabIndex={-1}
      onLoadedMetadata={handleMetadata}
      onError={handleMediaError}
    />;
  }
  return <audio
    ref={elementRef as React.RefObject<HTMLAudioElement>}
    src={src}
    preload="auto"
    muted={muted}
    aria-hidden="true"
    tabIndex={-1}
    onLoadedMetadata={handleMetadata}
    onError={handleMediaError}
  />;
}

function MontageImageElement({ entry, src, zIndex, preparing, onReady, onNotReady, onError }: {
  entry: ActiveTimelineMedia;
  src: string;
  zIndex: number;
  preparing: boolean;
  onReady: (clipId: string) => void;
  onNotReady: (clipId: string) => void;
  onError: (message: string) => void;
}) {
  const ui = useInterfaceText();
  const readyKey = playbackReadyKey(entry);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    onNotReady(readyKey);
    return () => {
      aliveRef.current = false;
      onNotReady(readyKey);
    };
  }, [readyKey, src, onNotReady]);

  const handleLoad = async (image: HTMLImageElement) => {
    try {
      if (typeof image.decode === 'function') await image.decode();
      if (aliveRef.current && image.naturalWidth > 0 && image.naturalHeight > 0) onReady(readyKey);
      else if (aliveRef.current) throw new Error(ui('imageInvalidDimensions'));
    } catch {
      if (!aliveRef.current) return;
      if (image.complete && image.naturalWidth > 0) onReady(readyKey);
      else {
        onReady(readyKey);
        onError(ui('monitorImageUnreadable', { value: entry.media?.name ?? ui('unnamed') }));
      }
    }
  };

  return <img
    key={entry.clip.id}
    className="montage-composite-layer"
    data-montage-clip={entry.clip.id}
    style={{ zIndex, ...transformStyle(entry.clip.transform, preparing) }}
    src={src}
    alt=""
    draggable={false}
    onLoad={(event) => { void handleLoad(event.currentTarget); }}
    onError={() => {
      if (!aliveRef.current) return;
      onReady(readyKey);
      onError(ui('monitorImageMissing', { value: entry.media?.name ?? ui('unnamed') }));
    }}
  />;
}

const noProxySources: Record<string, string> = {};
const noPreview = createTransformPreview();

function MontageMonitor({ project, sessionId, timeClock, playing, seekRevision, volume, playbackRate, muted, onPlaybackReady, onCancelStart, onError, proxySources = noProxySources, onProxyFailure, transformPreview = noPreview, externalDisplay = false }: MontageMonitorProps) {
  const ui = useInterfaceText();
  const draft = useSyncExternalStore(transformPreview.subscribe, transformPreview.read, transformPreview.read);
  const time = useSyncExternalStore(timeClock.subscribe, timeClock.getSnapshot, timeClock.getSnapshot);
  const monitorProject = useMemo(() => ({ ...project, media: project.media.map((media) => { const path = proxySources[media.id]; return path ? { ...media, path } : media; }) }), [project, proxySources]);
  const resolvePlayback = useMemo(() => prepareTimelinePlayback(monitorProject), [monitorProject]);
  const snapshot = useMemo(() => resolvePlayback(time, playing ? playbackRate : 0), [resolvePlayback, time, playing, playbackRate]);
  const entries = useMemo(() => externalDisplay ? snapshot.visualLayers
    : [...snapshot.visualLayers, ...snapshot.audioSources], [snapshot, externalDisplay]);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [unsupportedSources, setUnsupportedSources] = useState<Set<string>>(() => new Set());
  const cacheRef = useRef(new Map<string, Promise<string>>());
  const mountedRef = useRef(true);
  const [readyClipIds, setReadyClipIds] = useState<string[]>([]);
  const [lookupFailures, setLookupFailures] = useState<{ gate: PlaybackGateRequest; ids: string[] }>();
  const [openedFor, setOpenedFor] = useState<PlaybackGateRequest | null>(null);
  const errorCallbackRef = useRef(onError);
  const playbackReadyCallbackRef = useRef(onPlaybackReady);
  errorCallbackRef.current = onError;
  playbackReadyCallbackRef.current = onPlaybackReady;
  const markPlaybackReady = useCallback((clipId: string) => {
    if (externalDisplay) return;
    setReadyClipIds((current) => markMontageSourceReady(current, clipId));
  }, [externalDisplay]);
  const markPlaybackNotReady = useCallback((clipId: string) => {
    if (externalDisplay) return;
    setReadyClipIds((current) => markMontageSourceNotReady(current, clipId));
  }, [externalDisplay]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const requestedEntries = [...entries, ...snapshot.upcomingVisuals];
  const requestedSourceKeys = [...new Set(requestedEntries.map(sourceKey))].filter((key) => key !== ':');
  const requestedKey = requestedSourceKeys.join('|');
  const activePlaybackIds = entries.map(playbackReadyKey);
  const activePlaybackKey = activePlaybackIds.join('|');
  const gateRequest = useMemo(() => ({ playing, seekRevision, activePlaybackKey }), [playing, seekRevision, activePlaybackKey]);
  const activeRef = useRef({ entries, gateRequest });
  activeRef.current = { entries, gateRequest };
  // While waiting, only the current sources matter. A muted or replaced track
  // may never become ready. Once running, let cuts pass without stopping the clock.
  const playbackGateOpen = !shouldRearmPlaybackGate(openedFor, gateRequest);
  // An unreadable source can be skipped for this start. Unlike a mounted
  // element, it has no cleanup that would revoke readiness on a later retry.
  const settledIds = lookupFailures?.gate === gateRequest ? [...readyClipIds, ...lookupFailures.ids] : readyClipIds;
  const canStart = playing && !playbackGateOpen && areTimelineSourcesReady(activePlaybackIds, settledIds);
  const waiting = !externalDisplay && !!onCancelStart && playing && !playbackGateOpen && !canStart;
  const [delayed, setDelayed] = useState(false);
  const cancelled = useRef<PlaybackGateRequest | null>(null);
  const cancelStart = (timeout: boolean) => {
    if (!waiting) return;
    cancelled.current = gateRequest;
    const blocked = new Set(entries.filter(entry => !readyClipIds.includes(playbackReadyKey(entry))).map(sourceKey));
    for (const key of blocked) cacheRef.current.delete(key);
    setUrls(current => Object.fromEntries(Object.entries(current).filter(([key]) => !blocked.has(key))));
    onCancelStart?.();
    if (timeout) errorCallbackRef.current?.(ui('monitorTimeout'));
  };
  const cancelRef = useRef(cancelStart);
  cancelRef.current = cancelStart;
  useEffect(() => {
    setDelayed(false);
    if (!waiting) return;
    const hint = window.setTimeout(() => setDelayed(true), 1200);
    const timeout = window.setTimeout(() => cancelRef.current(true), 20000);
    return () => { window.clearTimeout(hint); window.clearTimeout(timeout); };
  }, [waiting, seekRevision, activePlaybackKey]);

  useEffect(() => {
    setUnsupportedSources(new Set());
    cacheRef.current.clear();
    cancelled.current = null;
    setUrls({});
  }, [project.id, sessionId]);

  useEffect(() => {
    if (!unsupportedSources.size) return;
    for (const entry of entries) {
      if (unsupportedSources.has(sourceKey(entry))) markPlaybackReady(playbackReadyKey(entry));
    }
  }, [entries, unsupportedSources, markPlaybackReady]);

  useEffect(() => {
    // Only the editor can pause the clock until all initial sources are ready.
    // On a second screen a late clip may unmount before it ever fires canplay.
    if (externalDisplay || playbackGateOpen) return;
    if (!gateRequest.playing) setOpenedFor(null);
    else if (canStart) setOpenedFor(gateRequest);
    playbackReadyCallbackRef.current?.(!gateRequest.playing || canStart);
  }, [gateRequest, canStart, playbackGateOpen, externalDisplay]);

  useEffect(() => {
    // Pausing removes the preloaded shots. Only a new seek, edit to the
    // current shot, or explicit Play should retry a cancelled lookup.
    if (!playing && cancelled.current?.activePlaybackKey === activePlaybackKey
      && cancelled.current.seekRevision === seekRevision) return;
    cancelled.current = null;
    const timer = window.setTimeout(() => {
      for (const entry of requestedEntries) {
        const media = entry.media;
        if (!media || media.missing) continue;
        const key = sourceKey(entry);
        if (!key || cacheRef.current.has(key)) continue;
        if (!sessionId) continue;
        const request = proxySources[media.id] === media.path
          ? Promise.resolve(media.path)
          : media.media_type === 'video'
            ? allowVideoPreview(media.path, sessionId)
            : media.media_type === 'audio'
              ? allowAudioPreview(media.path, sessionId)
              : allowImagePreview(media.path, sessionId);
        cacheRef.current.set(key, request);
        const isCurrent = () => mountedRef.current && cacheRef.current.get(key) === request;
        void request.then(async (path) => {
          if (!isCurrent()) return;
          const url = await playableMediaUrl(path, sessionId);
          if (isCurrent()) {
            setUrls((current) => current[key] ? current : { ...current, [key]: url });
          }
        }).catch((cause: unknown) => {
          if (!isCurrent()) return;
          cacheRef.current.delete(key);
          const { entries: currentEntries, gateRequest: gate } = activeRef.current;
          const activeEntries = currentEntries.filter((active) => sourceKey(active) === key);
          if (activeEntries.length === 0) return;
          const message = errorMessage(cause, ui('monitorMediaLoadFailed', { value: media.name }));
          if (proxySources[media.id]) {
            onProxyFailure?.(media.id);
            errorCallbackRef.current?.(ui('inaccessibleProxy'));
          } else errorCallbackRef.current?.(message);
          if (!externalDisplay && gate.playing) {
            const failedIds = activeEntries.map(playbackReadyKey);
            setLookupFailures(previous => ({
              gate, ids: previous?.gate === gate ? [...previous.ids, ...failedIds] : failedIds,
            }));
          }
        });
      }
    }, playing ? 0 : 45);
    return () => window.clearTimeout(timer);
    // The joined key avoids re-running for every timeline clock tick while a clip remains active.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedKey, activePlaybackKey, seekRevision, project.id, sessionId, playing, externalDisplay, proxySources]);

  const renderMedia = (entry: ActiveTimelineMedia, kind: PlaybackSourceKind, visualStackIndex = 0, preparing = false) => {
    if (draft && draft.clip === entry.clip) {
      entry = { ...entry, clip: { ...entry.clip, transform: draft.transform } };
    }
    const media = entry.media;
    if (!media || media.missing) return null;
    const key = sourceKey(entry);
    if (unsupportedSources.has(key)) return null;
    const src = urls[key];
    if (!src) return null;
    if (kind === 'image') return <MontageImageElement
      key={entry.clip.id}
      entry={entry}
      src={src}
      zIndex={visualStackIndex}
      preparing={preparing}
      onReady={markPlaybackReady}
      onNotReady={markPlaybackNotReady}
      onError={(message) => errorCallbackRef.current?.(message)}
    />;
    return <MontageMediaElement
      key={entry.clip.id}
      entry={entry}
      src={src}
      kind={kind}
      playing={!preparing && playing && (externalDisplay || playbackGateOpen)}
      preparing={preparing}
      seekRevision={seekRevision}
      volume={volume}
      playbackRate={playbackRate * (entry.clip.playback_rate ?? 1)}
      muted={muted || preparing || externalDisplay}
      zIndex={visualStackIndex}
      onReady={markPlaybackReady}
      onNotReady={markPlaybackNotReady}
      onError={(message) => {
        if (media && proxySources[media.id]) {
          onProxyFailure?.(media.id);
          errorCallbackRef.current?.(ui('unreadableProxy'));
        } else errorCallbackRef.current?.(message);
      }}
      onUnsupported={() => {
        if (!proxySources[media.id]) setUnsupportedSources((current) => current.has(key) ? current : new Set(current).add(key));
      }}
    />;
  };

  return <div className="montage-monitor-output" aria-label={ui('monitorOutput')}>
    {[...snapshot.visualLayers, ...snapshot.upcomingVisuals].map((entry, index) =>
      renderMedia(entry, entry.media?.media_type === 'image' ? 'image' : 'video', index + 1, index >= snapshot.visualLayers.length))}
    {!externalDisplay && snapshot.audioSources.map((entry) => renderMedia(entry, 'audio'))}
    {waiting && delayed && <div className="montage-monitor-pending" role="status">
      {ui('openingMedia')} <button type="button" onClick={() => cancelStart(false)}>{ui('cancel')}</button>
    </div>}
  </div>;
}

export default memo(MontageMonitor);
