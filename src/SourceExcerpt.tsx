import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { usePlayableMediaUrl } from './playableMedia';

export default function SourceExcerpt({ source, start, end, error, label, muted, className, renderControls, playbackRate = 1 }: {
  source: string; start: number; end: number; error: string; label?: string; muted?: boolean; className?: string;
  playbackRate?: number;
  renderControls?: (player: RefObject<HTMLVideoElement | null>) => ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  const playback = usePlayableMediaUrl(source);
  const player = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = player.current;
    if (video && video.readyState >= 1) {
      video.pause();
      video.currentTime = start;
      video.playbackRate = playbackRate;
    }
  }, [start, end, playbackRate]);
  if (failed || playback?.failed) return <p role="alert">{error}</p>;
  return <><video ref={player} controls={!renderControls} preload="metadata" playsInline muted={muted}
    className={className} aria-label={label} src={playback?.url}
    onError={() => setFailed(true)}
    onLoadedMetadata={(event) => { event.currentTarget.currentTime = start; event.currentTarget.playbackRate = playbackRate; }}
    onSeeking={(event) => {
      const video = event.currentTarget;
      if (video.currentTime < start) video.currentTime = start;
      if (video.currentTime >= end) video.pause();
    }}
    onPlay={(event) => {
      const video = event.currentTarget;
      if (video.currentTime < start || video.currentTime >= end) video.currentTime = start;
    }}
    onTimeUpdate={(event) => { if (event.currentTarget.currentTime >= end) event.currentTarget.pause(); }} />
    {renderControls?.(player)}
  </>;
}
