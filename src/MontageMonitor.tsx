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
  onError?: (message: string) => void;
  proxySources?: Record<string, string>;
  onProxyFailure?: (mediaId: string) => void;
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
  const trackDrift = useMemo(() => createMontageDriftTracker(playbackRate), [src, seekRevision, playing, playbackRate]);
  const currentRef = useRef({ sourceSeconds: entry.sourceSeconds, playing, volume, muted, audioAudible: entry.audioAudible, audioGain: entry.audioGain });
  const onErrorRef = useRef(onError);
  const onReadyRef = useRef(onReady);
  currentRef.current = { sourceSeconds: entry.sourceSeconds, playing, volume, muted, audioAudible: entry.audioAudible, audioGain: entry.audioGain };
  onErrorRef.current = onError;
  onReadyRef.current = onReady;
  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    element.preservesPitch = true;
    element.playbackRate = playbackRate;
  }, [playbackRate, src, seekRevision, playing]);

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    const notifyReady = () => onReadyRef.current(playbackReadyKey(entry));
    onNotReady(playbackReadyKey(entry));
    if (element.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) notifyReady();
    element.addEventListener('canplay', notifyReady);
    return () => {
      element.removeEventListener('canplay', notifyReady);
      onNotReady(playbackReadyKey(entry));
    };
  }, [entry.clip.id, src, onNotReady]);

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    const operation = ++operationRef.current;
    playbackIntentRef.current = playing;
    const prepared = previousPreparation.current;
    previousPreparation.current = preparing ? { src, seekRevision } : null;
    const preparedFrame = playing && prepared?.src === src && prepared.seekRevision === seekRevision
      && !element.seeking && element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
      && Math.abs(element.currentTime - entry.sourceSeconds) <= 0.03;

    if (!preparedFrame && element.readyState >= HTMLMediaElement.HAVE_METADATA
      && Number.isFinite(entry.sourceSeconds)
      && Math.abs(element.currentTime - entry.sourceSeconds) > 1e-5) {
      try { element.currentTime = Math.max(0, entry.sourceSeconds); } catch { /* Wait for media metadata. */ }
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
        () => onErrorRef.current(ui('monitorPlayFailed', { value: entry.media?.name ?? ui('thisMedia') })),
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
  }, [entry.clip.id, entry.media?.name, playing, preparing, seekRevision, src]);

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    element.volume = montageMediaElementVolume(volume, entry.audioGain);
    element.muted = muted || !entry.audioAudible;
  }, [volume, muted, entry.audioGain, entry.audioAudible]);

  useEffect(() => {
    const element = elementRef.current;
    if (!element || !playing) return;
    const drift = element.currentTime - entry.sourceSeconds;
    const nextRate = trackDrift(performance.now(), drift,
      !element.paused && !element.seeking && !element.ended && element.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA);
    if (nextRate !== element.playbackRate) element.playbackRate = nextRate;
  }, [entry.sourceSeconds, playing, trackDrift]);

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
      style={{ zIndex, opacity: preparing ? 0 : undefined }}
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
    style={{ zIndex, opacity: preparing ? 0 : undefined }}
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

function MontageMonitor({ project, sessionId, timeClock, playing, seekRevision, volume, playbackRate, muted, onPlaybackReady, onError, proxySources = noProxySources, onProxyFailure }: MontageMonitorProps) {
  const ui = useInterfaceText();
  const time = useSyncExternalStore(timeClock.subscribe, timeClock.getSnapshot, timeClock.getSnapshot);
  const monitorProject = useMemo(() => ({ ...project, media: project.media.map((media) => { const path = proxySources[media.id]; return path ? { ...media, path } : media; }) }), [project, proxySources]);
  const resolvePlayback = useMemo(() => prepareTimelinePlayback(monitorProject), [monitorProject]);
  const snapshot = useMemo(() => resolvePlayback(time, playing ? playbackRate : 0), [resolvePlayback, time, playing, playbackRate]);
  const entries = useMemo(() => [...snapshot.visualLayers, ...snapshot.audioSources], [snapshot]);
  const activeEntriesRef = useRef(entries);
  activeEntriesRef.current = entries;
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [unsupportedSources, setUnsupportedSources] = useState<Set<string>>(() => new Set());
  const cacheRef = useRef(new Map<string, Promise<string>>());
  const mountedRef = useRef(true);
  const [gateTargets, setGateTargets] = useState<string[]>([]);
  const [readyClipIds, setReadyClipIds] = useState<string[]>([]);
  const [gatePrepared, setGatePrepared] = useState(false);
  const [playbackGateOpen, setPlaybackGateOpen] = useState(false);
  const previousGateRequestRef = useRef<PlaybackGateRequest | null>(null);
  const errorCallbackRef = useRef(onError);
  const playbackReadyCallbackRef = useRef(onPlaybackReady);
  errorCallbackRef.current = onError;
  playbackReadyCallbackRef.current = onPlaybackReady;
  const markPlaybackReady = useCallback((clipId: string) => {
    setReadyClipIds((current) => markMontageSourceReady(current, clipId));
  }, []);
  const markPlaybackNotReady = useCallback((clipId: string) => {
    setReadyClipIds((current) => markMontageSourceNotReady(current, clipId));
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const requestedEntries = [...entries, ...snapshot.upcomingVisuals];
  const requestedSourceKeys = [...new Set(requestedEntries.map(sourceKey))].filter((key) => key !== ':');
  const requestedKey = requestedSourceKeys.join('|');
  const activePlaybackIds = entries.map(playbackReadyKey);
  const activePlaybackKey = activePlaybackIds.join('|');

  useEffect(() => {
    setUnsupportedSources(new Set());
    cacheRef.current.clear();
    setUrls({});
  }, [project.id, sessionId]);

  useEffect(() => {
    for (const entry of entries) {
      if (unsupportedSources.has(sourceKey(entry))) markPlaybackReady(playbackReadyKey(entry));
    }
  }, [activePlaybackKey, unsupportedSources, markPlaybackReady]);

  useEffect(() => {
    const previous = previousGateRequestRef.current;
    const current = { playing, seekRevision, activePlaybackKey };
    previousGateRequestRef.current = current;
    if (!shouldRearmPlaybackGate(previous, current)) return;
    if (!playing) {
      setGateTargets([]);
      setGatePrepared(false);
      setPlaybackGateOpen(true);
      playbackReadyCallbackRef.current?.(true);
      return;
    }
    setGateTargets(activePlaybackIds);
    setGatePrepared(true);
    setPlaybackGateOpen(false);
    playbackReadyCallbackRef.current?.(false);
  }, [playing, seekRevision, activePlaybackKey]);

  useEffect(() => {
    if (!playing || !gatePrepared || !areTimelineSourcesReady(gateTargets, readyClipIds)) return;
    setPlaybackGateOpen(true);
    playbackReadyCallbackRef.current?.(true);
  }, [playing, gatePrepared, gateTargets, readyClipIds]);

  useEffect(() => {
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
        const cached = request.then((path) => playableMediaUrl(path, sessionId));
        cacheRef.current.set(key, cached);
        void cached.then((url) => {
          if (mountedRef.current && cacheRef.current.get(key) === cached) {
            setUrls((current) => current[key] ? current : { ...current, [key]: url });
          }
        }).catch((cause: unknown) => {
          if (!mountedRef.current || cacheRef.current.get(key) !== cached) return;
          cacheRef.current.delete(key);
          const activeEntries = activeEntriesRef.current.filter((active) => sourceKey(active) === key);
          if (activeEntries.length === 0) return;
          const message = errorMessage(cause, ui('monitorMediaLoadFailed', { value: media.name }));
          if (proxySources[media.id]) {
            onProxyFailure?.(media.id);
            errorCallbackRef.current?.(ui('inaccessibleProxy'));
          } else errorCallbackRef.current?.(message);
          for (const active of activeEntries) markPlaybackReady(playbackReadyKey(active));
        });
      }
    }, playing ? 0 : 45);
    return () => window.clearTimeout(timer);
    // The joined key avoids re-running for every timeline clock tick while a clip remains active.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedKey, project.id, sessionId, playing, markPlaybackReady, proxySources]);

  const renderMedia = (entry: ActiveTimelineMedia, kind: PlaybackSourceKind, visualStackIndex = 0, preparing = false) => {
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
      playing={!preparing && playing && playbackGateOpen}
      preparing={preparing}
      seekRevision={seekRevision}
      volume={volume}
      playbackRate={playbackRate * (entry.clip.playback_rate ?? 1)}
      muted={muted || preparing}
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
    {snapshot.audioSources.map((entry) => renderMedia(entry, 'audio'))}
  </div>;
}

export default memo(MontageMonitor);
