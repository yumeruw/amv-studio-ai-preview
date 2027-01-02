import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useInterfaceText, useLocale } from './LocaleProvider';
import { usePlayableMediaUrl } from './playableMedia';
import StudioTransport from './StudioTransport';

export default function SourceExcerpt({ source, sessionId, start, end, error, label, muted, className, playbackRate = 1 }: {
  source: string; sessionId: string; start: number; end: number; error: string; label?: string; muted?: boolean; className?: string;
  playbackRate?: number;
}) {
  const { locale } = useLocale();
  const ui = useInterfaceText();
  const [failed, setFailed] = useState<{ url?: string; start: number }>();
  const playback = usePlayableMediaUrl(source, sessionId, true);
  const player = useRef<HTMLVideoElement>(null);
  const timer = useRef<number | undefined>(undefined);
  // The cut itself belongs to the next shot. Keep the last seek strictly inside.
  const last = Math.max(start, end - 0.001);
  const cancelStop = () => window.clearTimeout(timer.current);
  function seek(video: HTMLVideoElement, time: number) {
    if (time >= last) video.pause();
    video.currentTime = Math.min(last, Math.max(start, time));
  }
  function preparePlayback(media: HTMLMediaElement) {
    // Rewind before play(). A queued seeked/timeupdate from the previous
    // stop can arrive before the browser dispatches its play event.
    cancelStop();
    if (media.currentTime < start || media.currentTime >= last - 1e-6) media.currentTime = start;
  }
  // timeupdate can be farther apart than two cuts. Schedule from the media
  // clock, and re-check it after buffering or a change of playback rate.
  function watchEnd(video: HTMLVideoElement) {
    cancelStop();
    // The decoder may already show the next frame before currentTime reaches
    // the cut. Pin the paused frame with an explicit seek, even at 1 ms left.
    const stopAt = last - Math.min(0.008, (last - start) / 4);
    if (video.currentTime >= last || (!video.paused && !video.seeking && video.currentTime >= stopAt)) {
      const playing = !video.paused;
      video.pause();
      if (playing || video.currentTime >= end) video.currentTime = last;
    } else if (!video.paused && !video.seeking && video.readyState >= 2 && video.playbackRate > 0) {
      timer.current = window.setTimeout(() => watchEnd(video), Math.max(4, (stopAt - video.currentTime) * 1000 / video.playbackRate));
    }
  }
  const initialize = useCallback((video: HTMLVideoElement) => {
    if (Number.isFinite(video.duration) && start >= video.duration) {
      setFailed({ url: playback?.url, start });
      return;
    }
    video.currentTime = start;
    video.playbackRate = playbackRate;
  }, [playback.url, start, playbackRate]);
  useLayoutEffect(() => {
    const video = player.current;
    if (video && video.readyState >= 1) initialize(video);
    return () => { cancelStop(); video?.pause(); };
  }, [initialize, end, failed]);
  if ((failed && failed.url === playback.url && failed.start === start) || playback.failed) return <p role="alert">
    {error} <button type="button" onClick={() => { setFailed(undefined); playback.retry(); }}>{ui('retry')}</button>
  </p>;
  const full = locale === 'fr' ? 'Plein écran' : 'Full screen';
  return <div className="source-excerpt">
    {playback.waiting && <span role="status">{ui('openingMedia')}</span>}
    <video ref={player} preload="metadata" playsInline muted={muted}
      className={className} aria-label={label} src={playback?.url}
      onError={() => setFailed({ url: playback?.url, start })}
      onLoadedMetadata={(event) => initialize(event.currentTarget)}
      onSeeking={({ currentTarget: video }) => {
        cancelStop();
        if (video.currentTime < start - 1e-6 || video.currentTime >= end) seek(video, video.currentTime);
      }}
      onPlay={({ currentTarget: video }) => {
        if (!video.paused) preparePlayback(video);
      }}
      onPause={cancelStop} onWaiting={cancelStop}
      onSeeked={event => watchEnd(event.currentTarget)}
      onPlaying={event => watchEnd(event.currentTarget)}
      onRateChange={event => watchEnd(event.currentTarget)}
      onTimeUpdate={event => watchEnd(event.currentTarget)}
      onClick={({ currentTarget: video }) => {
        if (!playback?.url) return;
        if (!video.paused) { video.pause(); return; }
        preparePlayback(video);
        void video.play().catch(cause => { if (cause?.name !== 'AbortError') setFailed({ url: playback.url, start }); });
      }} />
    <StudioTransport player={player} start={start} duration={end - start} precise beforePlay={preparePlayback}
      seek={time => { if (player.current) seek(player.current, time); }}
      playbackError={error} disabled={!playback?.url}>
      {document.fullscreenEnabled && <button type="button" aria-label={full} title={full} onClick={() => {
        const container = player.current?.parentElement;
        if (!container) return;
        void (document.fullscreenElement === container ? document.exitFullscreen() : container.requestFullscreen()).catch(() => undefined);
      }}>⛶</button>}
    </StudioTransport>
  </div>;
}
