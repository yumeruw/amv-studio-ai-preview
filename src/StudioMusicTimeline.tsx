import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { playableMediaUrl, usePlayableMediaUrl } from './playableMedia';
import { allowVideoPreview, cancelProxyVideo, generateProxyVideo, getAudioWaveform, streamVideoThumbnails, type MusicAnalysis } from './projectApi';
import { projectFramesToSeconds, secondsToProjectFrames } from './frameRate';
import { timelineRulerStep } from './timelineDrag';
import { createStudioThumbnailCache } from './studioThumbnails';
import { autoPreviewHeight, startStudioPreview, type StudioPreviewHeight, type StudioPreviewOutput, type StudioPreviewProxy } from './studioPreview';
import StudioTransport from './StudioTransport';
import { musicIntensityDisplayLevel } from './musicIntensityDisplay';
import type { MontageCut, MontagePlan } from './automaticMontage';
import { useInterfaceText, useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { analysisMessages } from './analysisMessages';
import type { NamedStudioSection, StudioTarget } from './studioDirection';
import { parseStudioTimestamp, sectionKind, studioMessages, studioSectionColor, studioTimestamp as stamp } from './studioMessages';

type PreviewQuality = 'original' | 'auto' | '480' | '720';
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

export default function StudioMusicTimeline({ enabled, source, projectPath, sessionId, analysis, plan, fps, sections, selection, seekRequest, onSelect, auditioning, onCloseAudition }: {
  enabled: boolean; source: string; projectPath?: string; sessionId: string; analysis: MusicAnalysis; plan?: MontagePlan;
  fps: number; sections: NamedStudioSection[]; selection?: StudioTarget; seekRequest?: { frame: number; preview?: boolean }; auditioning: boolean;
  onSelect: (target: StudioTarget, frame?: number) => void;
  onCloseAudition: () => void;
}) {
  const { locale } = useLocale();
  const ui = useInterfaceText();
  const thumbnailUnavailable = ui('thumbnailUnavailable');
  const { t, count, preciseNumber } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const { t: studioText, seconds: formatSeconds } = useMemo(() => createLocalizer(locale, studioMessages), [locale]);
  const audio = useRef<HTMLAudioElement>(null);
  const audioPlayback = usePlayableMediaUrl(source, sessionId);
  const canvas = useRef<HTMLCanvasElement>(null);
  const playhead = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const firstVideo = useRef<HTMLVideoElement>(null);
  const secondVideo = useRef<HTMLVideoElement>(null);
  const previewArea = useRef<HTMLDivElement>(null);
  const thumbnails = useMemo(() => createStudioThumbnailCache(
    (path, instants, onFrame, signal) => streamVideoThumbnails(path, instants, sessionId, onFrame, signal)), [sessionId]);
  const observeShot = useMemo(() => stripVisibility(() => scroller.current), []);
  const { previewUrls, proxyUrls } = useMemo(() => ({
    projectPath, sessionId, previewUrls: new Map<string, Promise<string>>(), proxyUrls: new Map<string, string>(),
  }), [projectPath, sessionId]);
  const proxyFor = useRef<((source: string) => StudioPreviewProxy) | undefined>(undefined);
  const [autoHeight, setAutoHeight] = useState<StudioPreviewHeight>();
  const [output, setOutput] = useState<StudioPreviewOutput>();
  const appliedSeek = useRef<typeof seekRequest>(undefined);
  const [preview, setPreview] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [quality, setQuality] = useState<PreviewQuality>(() => {
    try {
      const saved = localStorage.getItem(previewPreference);
      if (saved === '480' || saved === '720' || saved === 'auto') return saved;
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
  const [loop, setLoop] = useState(false);
  const passage = selection?.kind === 'section' ? sections.find(item => item.id === selection.id) : undefined;
  const loopStart = (passage?.start ?? selectedShot?.cut.startFrame ?? 0) * frameSeconds;
  const loopEnd = Math.min(duration, passage ? passage.end * frameSeconds : loopStart + (selectedShot?.cut.frames ?? 0) * frameSeconds);
  const canLoop = enabled && !auditioning && loopEnd > loopStart;
  const looping = loop && canLoop;
  useEffect(() => { if (!canLoop) setLoop(false); }, [canLoop]);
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
    if (looping && (position < loopStart - 1e-7 || position >= loopEnd)) setLoop(false);
    if (music.currentTime !== position) music.currentTime = position;
  }, [duration, looping, loopStart, loopEnd]);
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
    const position = projectFramesToSeconds(seekRequest.frame, activeFps);
    if (seekRequest.preview) {
      audio.current?.pause();
      setPreview(true);
    }
    seek(position);
    scrollToTime(position);
  }, [seekRequest, enabled, activeFps, seek, audioPlayback?.url, scrollToTime]);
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
      const level = musicIntensityDisplayLevel(rms, analysis.energy_engine ?? analysis.rhythm_engine);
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
    void getAudioWaveform(source, sessionId)
      .then((url) => { if (current) setWaveformFallback(url); })
      .catch(() => { if (current) setWaveformFallback(''); });
    return () => { current = false; };
  }, [source, sessionId, analysis.waveform.length]);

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
      if (looping && !music.paused && !music.seeking && music.currentTime >= loopEnd) music.currentTime = loopStart;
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
    const ended = () => {
      stop();
      if (!looping || !music.ended || loopStart >= music.duration) return;
      music.currentTime = loopStart;
      void music.play().catch(cause => {
        if (cause?.name !== 'AbortError') { setLoop(false); setPreviewError(true); }
      });
    };
    music.addEventListener('ended', ended);
    music.addEventListener('seeking', update);
    music.addEventListener('seeked', update);
    return () => {
      cancelAnimationFrame(frame);
      music.removeEventListener('play', start);
      music.removeEventListener('pause', stop);
      music.removeEventListener('ended', ended);
      music.removeEventListener('seeking', update);
      music.removeEventListener('seeked', update);
    };
  }, [duration, enabled, looping, loopStart, loopEnd]);

  const original = useCallback((path: string) => {
    const cached = previewUrls.get(path);
    if (cached) return cached;
    const request = allowVideoPreview(path, sessionId);
    previewUrls.set(path, request);
    void request.catch(() => previewUrls.delete(path));
    return request;
  }, [previewUrls, sessionId]);
  const showPreview = Boolean(preview && plan && enabled && !auditioning);
  useEffect(() => {
    if (!showPreview) { setExpanded(false); return; }
    if (!expanded) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setExpanded(false); }
    };
    window.addEventListener('keydown', close, true);
    return () => window.removeEventListener('keydown', close, true);
  }, [showPreview, expanded]);
  const openPreview = () => {
    if (auditioning) onCloseAudition();
    setPreviewError(false);
    setPreview(true);
  };
  const height = quality === 'auto' ? autoHeight : quality === '480' ? 480 : quality === '720' ? 720 : undefined;
  useEffect(() => {
    const area = previewArea.current;
    if (quality !== 'auto' || !showPreview || !area) return;
    let timer: number | undefined;
    const measure = () => {
      if (area.clientWidth && area.clientHeight) {
        setAutoHeight(autoPreviewHeight(area.clientWidth, area.clientHeight, window.devicePixelRatio || 1));
      }
    };
    const resize = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(measure, 180);
    };
    measure();
    const observer = new ResizeObserver(resize);
    observer.observe(area);
    window.addEventListener('resize', resize);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', resize);
      window.clearTimeout(timer);
      setAutoHeight(undefined);
    };
  }, [quality, showPreview]);

  // Keep the media clock alive on quality changes. Only the proxy job changes,
  // and a completed URL can be reused within this project session.
  useEffect(() => {
    if (!showPreview || !height) return;
    const targets = new Map<string, StudioPreviewProxy>();
    let job: string | undefined;
    let cancelled = false;
    proxyFor.current = (path) => {
      const key = height + ':' + path;
      let target = targets.get(path);
      if (!target) {
        target = { height, url: proxyUrls.get(key), reject: () => proxyUrls.delete(key) };
        targets.set(path, target);
      }
      if (!job && !target.failed && !target.url) {
        const id = crypto.randomUUID();
        job = id;
        void original(path).then(async (source) => {
          if (cancelled) return;
          const proxy = await generateProxyVideo(source, sessionId, id, height);
          if (cancelled) return;
          const url = await playableMediaUrl(proxy, sessionId);
          if (cancelled) return;
          target.url = url;
          proxyUrls.set(key, url);
        }).catch(() => { target.failed = true; }).finally(() => { job = undefined; });
      }
      return target;
    };
    return () => {
      cancelled = true;
      proxyFor.current = undefined;
      if (job) void cancelProxyVideo(job).catch(() => undefined);
    };
  }, [showPreview, height, sessionId, original, proxyUrls]);

  useEffect(() => {
    const music = audio.current;
    const first = firstVideo.current;
    const second = secondVideo.current;
    if (!enabled || auditioning) music?.pause();
    setOutput(undefined);
    if (!showPreview || !plan || !music || !first || !second) return;
    setPreviewError(false);
    return startStudioPreview(music, [first, second], plan, (path) => original(path).then((source) => playableMediaUrl(source, sessionId)),
      setCutIndex, setPreviewError, (path) => proxyFor.current?.(path), setOutput);
  }, [plan, showPreview, enabled, auditioning, original, sessionId]);

  return <div className="studio-editor" data-expanded={showPreview && expanded || undefined}>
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
      <span>{studioText((analysis.energy_engine ?? analysis.rhythm_engine) === 'librosa' ? 'relativeEnergy' : 'rms')}</span>
      {analysis.drops_seconds.length > 0 && <span>{studioText('impact')}</span>}</div>
    {showPreview && <div ref={previewArea} className="studio-proposal-preview" data-quality={quality}
      role="group" aria-label={studioText('preview')}>
      <video ref={firstVideo} muted playsInline preload="auto" aria-hidden="true" />
      <video ref={secondVideo} muted playsInline preload="auto" aria-hidden="true" />
      {previewError && <p role="status">{studioText('previewError')}</p>}
    </div>}
    {audioPlayback.waiting && <p role="status">{ui('openingMedia')}</p>}
    {audioPlayback.failed && <p role="alert">{studioText('audioError')} <button type="button"
      onClick={audioPlayback.retry}>{ui('retry')}</button></p>}
    <StudioTransport player={audio} duration={duration} seek={seek} disabled={!audioPlayback?.url}
      onRetry={audioPlayback.retry}
      beforePlay={media => {
        if (looping && (media.currentTime < loopStart || media.currentTime >= loopEnd)) media.currentTime = loopStart;
      }}>
      {canLoop && <button type="button" disabled={!audioPlayback?.url} aria-pressed={looping} onClick={() => {
        if (!looping) seek(loopStart);
        setLoop(!looping);
      }}>{studioText(passage ? 'loopSection' : 'loopShot')}</button>}
      {plan && <>
        <button aria-pressed={showPreview} onClick={() => showPreview ? setPreview(false) : openPreview()}>
          {auditioning ? studioText('preview') : t(showPreview ? 'closePreview' : 'playPreview')}
        </button>
        {showPreview && <button type="button" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>
          {studioText(expanded ? 'shrinkPreview' : 'expandPreview')}
        </button>}
        <label title={studioText('qualityHelp')}>{studioText('previewQuality')} <select className="studio-preview-quality" value={quality} onChange={(event) => {
          const value = event.currentTarget.value as PreviewQuality;
          if (auditioning) openPreview();
          setQuality(value);
          try { localStorage.setItem(previewPreference, value); } catch { /* The selection still applies to this session. */ }
        }}>
          <option value="original">{studioText('previewOriginal')}</option>
          <option value="auto">{studioText('previewAuto')}{quality === 'auto' && autoHeight ? ' · ' + autoHeight + 'p' : ''}</option>
          <option value="480">{studioText('preview480')}</option><option value="720">{studioText('preview720')}</option>
        </select></label>
        {showPreview && output && !previewError && <span className="studio-preview-output" role="status" data-state={output.state}>
          {output.width} × {output.height}
          {output.state === 'preparing' && ' · ' + studioText('previewPreparing', { quality: output.target + 'p' })}
          {output.state === 'fallback' && ' · ' + studioText('previewFallback', { quality: output.target + 'p' })}
        </span>}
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
        if (path) setThumbnail(path);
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
