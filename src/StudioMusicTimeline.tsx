import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { playableMediaUrl, usePlayableMediaUrl } from './playableMedia';
import { allowVideoPreview, cancelProxyVideo, generateProxyVideo, getAudioWaveform, streamVideoThumbnails, type MusicAnalysis } from './projectApi';
import { projectFramesToSeconds, secondsToProjectFrames } from './frameRate';
import { timelineRulerStep } from './timelineDrag';
import { createStudioThumbnailCache } from './studioThumbnails';
import { startStudioPreview } from './studioPreview';
import StudioTransport from './StudioTransport';
import { musicIntensityDisplayLevel } from './musicIntensityDisplay';
import type { MontageCut, MontagePlan } from './automaticMontage';
import { useInterfaceText, useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { analysisMessages } from './analysisMessages';
import type { NamedStudioSection, StudioTarget } from './studioDirection';
import { parseStudioTimestamp, sectionKind, studioMessages, studioSectionColor, studioTimestamp as stamp } from './studioMessages';

type PreviewQuality = 'original' | '480' | '720';
const previewPreference = 'amv.studio.preview-quality';
type ObserveShot = (node: HTMLElement, update: (priority: number | null) => void) => () => void;

function stripVisibility(root: () => HTMLElement | null): ObserveShot {
  const shots = new Map<Element, { visible: boolean; nearby: boolean; update: (priority: number | null) => void }>();
  const observe = (area: 'nearby' | 'visible', options?: IntersectionObserverInit) =>
    new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const shot = shots.get(entry.target);
        if (!shot) continue;
        shot[area] = entry.isIntersecting;
        shot.update(shot.visible ? 1 : shot.nearby ? 0 : null);
      }
    }, options);
  let visible: IntersectionObserver | undefined;
  let nearby: IntersectionObserver | undefined;
  return (node, update) => {
    visible ??= observe('visible');
    nearby ??= observe('nearby', { root: root(), rootMargin: '0px 128px' });
    shots.set(node, { visible: false, nearby: false, update });
    visible.observe(node);
    nearby.observe(node);
    return () => {
      shots.delete(node);
      visible?.unobserve(node);
      nearby?.unobserve(node);
      if (!shots.size) {
        visible?.disconnect();
        nearby?.disconnect();
        visible = undefined;
        nearby = undefined;
      }
    };
  };
}

export default function StudioMusicTimeline({ enabled, source, projectPath, sessionId, analysis, plan, fps, sections, selection, seekRequest, onSelect, auditioning }: {
  enabled: boolean; source: string; projectPath?: string; sessionId: string; analysis: MusicAnalysis; plan?: MontagePlan;
  fps: number; sections: NamedStudioSection[]; selection?: StudioTarget; seekRequest?: { frame: number; preview?: boolean }; auditioning: boolean;
  onSelect: (target: StudioTarget, frame?: number) => void;
}) {
  const { locale } = useLocale();
  const thumbnailUnavailable = useInterfaceText()('thumbnailUnavailable');
  const { t, count, preciseNumber } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const { t: studioText, seconds: formatSeconds } = useMemo(() => createLocalizer(locale, studioMessages), [locale]);
  const audio = useRef<HTMLAudioElement>(null);
  const audioPlayback = usePlayableMediaUrl(source);
  const canvas = useRef<HTMLCanvasElement>(null);
  const playhead = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const firstVideo = useRef<HTMLVideoElement>(null);
  const secondVideo = useRef<HTMLVideoElement>(null);
  const thumbnails = useMemo(() => createStudioThumbnailCache(
    (path, instants, onFrame, signal) => streamVideoThumbnails(path, instants, projectPath, onFrame, signal)), [projectPath, sessionId]);
  const observeShot = useMemo(() => stripVisibility(() => scroller.current), []);
  const previewUrls = useMemo(() => new Map<string, Promise<string>>(), [projectPath]);
  const appliedSeek = useRef<typeof seekRequest>(undefined);
  const [preview, setPreview] = useState(false);
  const [quality, setQuality] = useState<PreviewQuality>(() => {
    try {
      const saved = localStorage.getItem(previewPreference);
      if (saved === '480' || saved === '720') return saved;
    } catch { /* The original is available without preferences. */ }
    return 'original';
  });
  const [previewError, setPreviewError] = useState(false);
  const [cutIndex, setCutIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [stripWidth, setStripWidth] = useState(0);
  const [timeInput, setTimeInput] = useState('');
  const [invalidTime, setInvalidTime] = useState(false);
  const [waveformFallback, setWaveformFallback] = useState('');
  const duration = analysis.duration_seconds;
  const activeFps = plan?.fps ?? fps;
  const frameSeconds = projectFramesToSeconds(1, activeFps);
  const axisPosition = (frame: number) => duration > 0 ? 100 * frame * frameSeconds / duration : 0;
  const ruler = useMemo(() => {
    if (duration <= 0 || !stripWidth) return [];
    const step = timelineRulerStep(Math.min(10_000, stripWidth * zoom) / duration);
    const ticks = Array.from({ length: Math.floor(duration / step) + 1 }, (_, index) => index * step);
    return ticks.filter((time, index) => index === 0 || (duration - time) * stripWidth * zoom / duration >= 48);
  }, [duration, stripWidth, zoom]);
  const stripShots = useMemo(() => plan?.cuts.map((cut) => {
    const seconds = cut.frames * frameSeconds;
    const label = formatSeconds(seconds);
    return {
      cut,
      left: duration > 0 ? 100 * cut.startFrame * frameSeconds / duration : 0,
      width: duration > 0 ? 100 * seconds / duration : 0,
      label,
      timeLabel: studioText('cutRange', { start: stamp(cut.startFrame * frameSeconds, true),
        end: stamp((cut.startFrame + cut.frames) * frameSeconds, true), duration: label }),
      sourceLabel: studioText('cutSource', { name: cut.source.split(/[\\/]/).pop() ?? cut.source, time: stamp(cut.sourceInUs / 1e6, true) }),
    };
  }), [plan, frameSeconds, duration, formatSeconds, studioText]);
  const selectedShot = selection?.kind === 'cut' ? stripShots?.find(({ cut }) => cut.startFrame === selection.start) : undefined;
  useEffect(() => {
    const node = scroller.current;
    if (!node || !enabled) return;
    const updateWidth = () => setStripWidth(node.clientWidth);
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled]);
  const seek = useCallback((time: number) => {
    const music = audio.current;
    if (!music || !Number.isFinite(time)) return;
    const end = Number.isFinite(music.duration) ? Math.min(music.duration, duration) : duration;
    const position = Math.max(0, Math.min(end, time));
    if (music.currentTime !== position) music.currentTime = position;
  }, [duration]);
  const scrollToTime = useCallback((position: number) => {
    const view = scroller.current;
    if (!view || duration <= 0) return;
    const x = view.scrollWidth * position / duration;
    if (x < view.scrollLeft || x >= view.scrollLeft + view.clientWidth) {
      view.scrollLeft = Math.max(0, x - view.clientWidth * 0.15);
    }
  }, [duration]);
  const inputSeek = (time: number) => {
    const frame = secondsToProjectFrames(time, activeFps);
    const cut = plan?.cuts.find((item) => item.startFrame <= frame && item.startFrame + item.frames > frame);
    if (cut) onSelect({ kind: 'cut', start: cut.startFrame }, frame);
    else {
      seek(time);
      scrollToTime(time);
    }
  };

  useEffect(() => {
    if (!seekRequest || !enabled || !audioPlayback?.url || appliedSeek.current === seekRequest) return;
    appliedSeek.current = seekRequest;
    const position = seekRequest.frame * frameSeconds;
    if (seekRequest.preview) {
      audio.current?.pause();
      setPreview(true);
    }
    seek(position);
    scrollToTime(position);
  }, [seekRequest, enabled, frameSeconds, seek, audioPlayback?.url, scrollToTime]);
  useEffect(() => {
    const node = canvas.current;
    const ctx = node?.getContext('2d');
    if (!node || !ctx || !duration) return;
    const { width, height } = node;
    const x = (seconds: number) => seconds / duration * width;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#d0a9fa';
    const peaks = analysis.waveform;
    for (let index = 0; index < peaks.length; index++) {
      const peak = Math.min(1, Math.abs(peaks[index] ?? 0)) * height * 0.40;
      ctx.fillRect(index * width / peaks.length, height / 2 - peak, Math.max(1, width / peaks.length), peak * 2);
    }
    ctx.fillStyle = '#f6a1bf';
    for (const time of analysis.onsets.map((onset) => onset.time_seconds)) ctx.fillRect(x(time), 31, 1, 10);
    for (const [times, color, size] of [
      [analysis.beats_seconds, '#7b6095', 7],
      [analysis.downbeats_seconds, '#eee1ff', 15],
      [analysis.drops_seconds, '#ff7eb4', 25],
    ] as const) {
      ctx.fillStyle = color;
      for (const time of times) ctx.fillRect(x(time), 0, 1, size);
    }
    ctx.strokeStyle = '#64dac8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    analysis.intensity.forEach(({ time_seconds, rms }, index) => {
      const level = musicIntensityDisplayLevel(rms, analysis.rhythm_engine);
      const y = height - 8 - level * height * 0.65;
      if (index) ctx.lineTo(x(time_seconds), y);
      else ctx.moveTo(x(time_seconds), y);
    });
    ctx.stroke();
  }, [analysis, duration, zoom]);

  useEffect(() => {
    setWaveformFallback('');
    if (analysis.waveform.length > 0) return;
    let current = true;
    void getAudioWaveform(source, projectPath)
      .then((path) => convertFileSrc(path))
      .then((url) => { if (current) setWaveformFallback(url); })
      .catch(() => { if (current) setWaveformFallback(''); });
    return () => { current = false; };
  }, [source, projectPath, analysis.waveform.length]);

  useEffect(() => {
    const music = audio.current;
    const cursor = playhead.current;
    if (!enabled || !music || !cursor || duration <= 0) return;
    let frame = 0;
    let lastRatio = -1;
    const update = () => {
      const ratio = Math.min(1, music.currentTime / duration);
      if (ratio === lastRatio) return;
      lastRatio = ratio;
      const view = scroller.current;
      if (view && (!music.paused || music.seeking)) {
        const x = view.scrollWidth * ratio;
        const viewport = view.clientWidth;
        if (x < view.scrollLeft || x > view.scrollLeft + viewport) {
          view.scrollLeft = Math.max(0, x - viewport * 0.15);
        }
      }
      cursor.style.left = `${100 * ratio}%`;
    };
    const tick = () => {
      update();
      frame = music.paused || music.ended ? 0 : requestAnimationFrame(tick);
    };
    const start = () => {
      if (!frame) frame = requestAnimationFrame(tick);
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      update();
    };
    update();
    if (!music.paused) start();
    music.addEventListener('play', start);
    music.addEventListener('pause', stop);
    music.addEventListener('ended', stop);
    music.addEventListener('seeking', update);
    music.addEventListener('seeked', update);
    return () => {
      cancelAnimationFrame(frame);
      music.removeEventListener('play', start);
      music.removeEventListener('pause', stop);
      music.removeEventListener('ended', stop);
      music.removeEventListener('seeking', update);
      music.removeEventListener('seeked', update);
    };
  }, [duration, enabled]);

  useEffect(() => {
    const music = audio.current;
    const first = firstVideo.current;
    const second = secondVideo.current;
    if (!enabled || auditioning) music?.pause();
    if (!enabled || auditioning || !preview || !plan || !music || !first || !second) return;
    setPreviewError(false);
    const original = (path: string) => {
      const cached = previewUrls.get(path);
      if (cached) return cached;
      const request = allowVideoPreview(path, projectPath);
      previewUrls.set(path, request);
      void request.catch(() => previewUrls.delete(path));
      return request;
    };
    const proxies = new Map<string, string>();
    const attempted = new Set<string>();
    let proxyJob: string | undefined;
    let cancelled = false;
    const proxyFor = quality === 'original' ? undefined : (path: string) => {
      if (!proxyJob && !attempted.has(path)) {
        attempted.add(path);
        const id = crypto.randomUUID();
        proxyJob = id;
        void original(path).then(async (source) => {
          if (!cancelled) {
            const proxy = await generateProxyVideo(source, sessionId, id, quality === '480' ? 480 : 720);
            if (!cancelled) proxies.set(path, await playableMediaUrl(proxy));
          }
        }).catch(() => undefined).finally(() => { proxyJob = undefined; });
      }
      return proxies.get(path);
    };
    const stop = startStudioPreview(music, [first, second], plan, (path) => original(path).then(playableMediaUrl),
      setCutIndex, setPreviewError, proxyFor);
    return () => {
      cancelled = true;
      if (proxyJob) void cancelProxyVideo(proxyJob).catch(() => undefined);
      stop();
    };
  }, [plan, preview, enabled, auditioning, projectPath, previewUrls, quality, sessionId]);

  return <div className="studio-editor">
    <header><strong>{analysis.bpm == null ? t('unknownTempo') : t('bpm', { value: preciseNumber(analysis.bpm) })}</strong>
      <span>{stamp(duration)} · {count('beatOne', 'beatOther', analysis.beats_seconds.length)} · {count('downbeatOne', 'downbeatOther', analysis.downbeats_seconds.length)}</span>
    </header>
    <audio ref={audio} preload="metadata" src={audioPlayback?.url} />
    <div className="studio-axis-tools"><label className="studio-axis-zoom">{studioText('zoom')}
      <input type="range" min={1} max={4} step={0.25} value={zoom} onChange={(event) => {
        const view = scroller.current;
        const position = audio.current?.currentTime ?? 0;
        setZoom(event.currentTarget.valueAsNumber);
        if (view && duration > 0) requestAnimationFrame(() => {
          if (scroller.current === view) view.scrollLeft = Math.max(0, position / duration * view.scrollWidth - view.clientWidth / 2);
        });
      }} />
    </label>
    <form className="studio-axis-jump" onSubmit={(event) => {
      event.preventDefault();
      const time = parseStudioTimestamp(timeInput);
      setInvalidTime(time === undefined || time > duration);
      if (time !== undefined && time <= duration) inputSeek(time);
    }}>
      <input aria-label={studioText('goToTime')} aria-invalid={invalidTime} placeholder={studioText('timePlaceholder')}
        value={timeInput} onChange={(event) => { setTimeInput(event.currentTarget.value); setInvalidTime(false); }} />
      <button type="submit">{studioText('goToTime')}</button>
      {invalidTime && <span role="alert">{studioText('invalidTime')}</span>}
    </form></div>
    <div className="studio-axis-scroll" ref={scroller} role="group" aria-label={studioText('axis')}>
      <div className="studio-axis" style={{ width: `${100 * zoom}%` }}>
        <div className="studio-axis-ruler" aria-label={studioText('axisRuler')} onClick={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          if (bounds.width > 0) inputSeek((event.clientX - bounds.left) / bounds.width * duration);
        }}>
          {ruler.map((time) => <span key={time} style={{ left: `${100 * time / duration}%` }}>
            {stamp(time, time % 1 !== 0)}
          </span>)}
        </div>
        {sections.length > 0 && <div className="studio-passages">
          {sections.map((section) => {
            const name = studioText(sectionKind(section.kind));
            const label = section.occurrence ? studioText('sectionOccurrence', { name, number: section.occurrence }) : name;
            return <button key={section.id} type="button"
            aria-pressed={selection?.kind === 'section' && selection.id === section.id}
            title={studioText('section', { name: label, time: stamp(section.start * frameSeconds, true) })}
            style={{ left: `${axisPosition(section.start)}%`, width: `${axisPosition(section.end - section.start)}%`, background: studioSectionColor(section.kind) }}
            onClick={() => onSelect({ kind: 'section', id: section.id })}>
            {label}
          </button>;
          })}
        </div>}
        <div className="studio-wave">
          {waveformFallback && <img className="studio-waveform-image" src={waveformFallback} alt="" aria-hidden="true" />}
          <canvas ref={canvas} width={Math.round(1200 * zoom)} height={140} aria-label={studioText('waveform')}
            onClick={(event) => {
              const bounds = event.currentTarget.getBoundingClientRect();
              seek((event.clientX - bounds.left) / bounds.width * duration);
            }} />
        </div>
        {plan && <div className="studio-edit-strip" role="group" aria-label={studioText('proposedCuts')}>
          {stripShots?.map(({ cut, left, width, label, timeLabel, sourceLabel }, index) => <StripShot key={`${sessionId}:${projectPath}:${cut.startFrame}:${cut.source}:${cut.sourceInUs}`}
            cut={cut} enabled={enabled} thumbnails={thumbnails} observeShot={observeShot} selected={selection?.kind === 'cut' && selection.start === cut.startFrame}
            playing={preview && cutIndex === index} left={left} width={width}
            wideEnough={width * stripWidth * zoom >= 400}
            timeLabel={`${timeLabel} · ${sourceLabel}`}
            duration={label} lockedLabel={studioText('locked')}
            thumbnailUnavailable={thumbnailUnavailable}
            onSelect={onSelect} />)}
        </div>}
        <div className="studio-wave-playhead" ref={playhead} />
      </div>
    </div>
    {selectedShot && <p className="studio-selected-time">{selectedShot.timeLabel} · {selectedShot.sourceLabel}
      {selectedShot.cut.locked && ` · ${studioText('locked')}`}</p>}
    <div className="studio-wave-legend"><span>{studioText('timings')}</span>
      <span>{studioText(analysis.rhythm_engine === 'librosa' ? 'relativeEnergy' : 'rms')}</span>
      {analysis.drops_seconds.length > 0 && <span>{studioText('impact')}</span>}</div>
    {preview && plan && <div className="studio-proposal-preview" role="group" aria-label={studioText('preview')}>
      <video ref={firstVideo} muted playsInline preload="auto" aria-hidden="true" />
      <video ref={secondVideo} muted playsInline preload="auto" aria-hidden="true" />
      {previewError && <p role="status">{studioText('previewError')}</p>}
    </div>}
    {audioPlayback?.failed && <p role="alert">{studioText('audioError')}</p>}
    <StudioTransport player={audio} duration={duration} seek={seek} disabled={!audioPlayback?.url}>
      {plan && <>
        <button aria-pressed={preview} onClick={() => {
          setPreviewError(false);
          setPreview(!preview);
        }}>{t(preview ? 'closePreview' : 'playPreview')}</button>
        <label>{studioText('previewQuality')} <select value={quality} onChange={(event) => {
          const value = event.currentTarget.value as PreviewQuality;
          setQuality(value);
          try { localStorage.setItem(previewPreference, value); } catch { /* The selection still applies to this session. */ }
        }}>
          <option value="original">{studioText('previewOriginal')}</option>
          <option value="480">{studioText('preview480')}</option><option value="720">{studioText('preview720')}</option>
        </select></label>
        <span>{count('shotOne', 'shotOther', plan.cuts.length)}</span>
      </>}
    </StudioTransport>
  </div>;
}

const StripShot = memo(function StripShot({ cut, enabled, thumbnails, observeShot, selected, playing, left, width, wideEnough, timeLabel, duration, lockedLabel, thumbnailUnavailable, onSelect }: {
  cut: MontageCut; enabled: boolean; thumbnails: ReturnType<typeof createStudioThumbnailCache>; observeShot: ObserveShot;
  selected: boolean; playing: boolean; left: number; width: number;
  wideEnough: boolean;
  timeLabel: string; duration: string; lockedLabel: string; thumbnailUnavailable: string; onSelect: (target: StudioTarget) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const retried = useRef(false);
  const [thumbnail, setThumbnail] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const node = button.current;
    if (!node || !enabled || thumbnail || failed || (!wideEnough && !selected && !playing)) return;
    let active: AbortController | undefined;
    const load = (priority: number | null) => {
      if (priority === null) {
        active?.abort();
        active = undefined;
        return;
      }
      if (active) {
        thumbnails.prioritize(cut.source, cut.sourceInUs / 1e6, priority);
        return;
      }
      const request = new AbortController();
      active = request;
      void thumbnails.get(cut.source, cut.sourceInUs / 1e6, request.signal, priority).then((path) => {
        if (request.signal.aborted) return;
        if (path) setThumbnail(convertFileSrc(path));
        else setFailed(true);
      });
    };
    if (selected || playing) {
      load(2);
      return () => active?.abort();
    }
    const unobserve = observeShot(node, load);
    return () => { active?.abort(); unobserve(); };
  }, [cut.source, cut.sourceInUs, enabled, failed, thumbnail, thumbnails, observeShot, selected, playing, wideEnough]);
  const name = cut.source.split(/[\\/]/).pop() ?? cut.source;
  return <button type="button" ref={button} aria-pressed={selected} data-playing={playing || undefined}
    style={{ left: `${left}%`, width: `${width}%` }} title={`${name} · ${timeLabel}${cut.locked ? ` · ${lockedLabel}` : ''}`}
    aria-label={`${name} · ${timeLabel}${cut.locked ? ` · ${lockedLabel}` : ''}`}
    onClick={() => onSelect({ kind: 'cut', start: cut.startFrame })}>
    {thumbnail ? <img alt="" src={thumbnail} onError={() => {
      thumbnails.forget(cut.source, cut.sourceInUs / 1e6);
      setFailed(retried.current);
      retried.current = true;
      setThumbnail(undefined);
    }} /> : <span className="studio-strip-empty" title={failed ? thumbnailUnavailable : undefined} />}
    <span className="studio-strip-label">{cut.locked ? '🔒 ' : ''}{duration}</span>
  </button>;
});
