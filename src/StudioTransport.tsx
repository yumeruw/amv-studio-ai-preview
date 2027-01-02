import { useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react';
import { useInterfaceText, useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { studioMessages, studioTimestamp as stamp } from './studioMessages';

export default function StudioTransport({ player, duration, seek, start = 0, playbackError, children, disabled, precise, beforePlay, onRetry }: {
  player: RefObject<HTMLMediaElement | null>; duration: number; seek?: (time: number) => void; start?: number;
  playbackError?: string; children?: ReactNode; disabled?: boolean; precise?: boolean;
  beforePlay?: (media: HTMLMediaElement) => void;
  onRetry?: () => void;
}) {
  const { locale } = useLocale();
  const ui = useInterfaceText();
  const { t, percent } = useMemo(() => createLocalizer(locale, studioMessages), [locale]);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    const media = player.current;
    if (!media) return;
    const updateTime = () => setTime(Math.max(0, Math.min(duration, media.currentTime - start)));
    const updatePlaying = () => setPlaying(!media.paused && !media.ended);
    const updateVolume = () => { setVolume(media.volume); setMuted(media.muted); };
    const fail = () => setError(true);
    const reset = () => { setError(false); updatePlaying(); updateTime(); };
    const listeners = [['timeupdate', updateTime], ['seeking', updateTime], ['play', updatePlaying],
      ['emptied', reset], ['loadedmetadata', reset], ['playing', reset],
      ['pause', updatePlaying], ['ended', updatePlaying], ['volumechange', updateVolume], ['error', fail]] as const;
    updateTime();
    updatePlaying();
    updateVolume();
    for (const [event, listener] of listeners) media.addEventListener(event, listener);
    return () => { for (const [event, listener] of listeners) media.removeEventListener(event, listener); };
  }, [player, start, duration]);
  const playLabel = t(playing ? 'pause' : 'play');
  const muteLabel = t(muted ? 'unmute' : 'mute');
  return <div className="analysis-controls studio-transport">
    <button type="button" className="studio-primary" title={playLabel} aria-label={playLabel} disabled={disabled} onClick={() => {
      const media = player.current;
      if (!media) return;
      if (!media.paused) { media.pause(); return; }
      setError(false);
      beforePlay?.(media);
      void media.play().catch((cause) => { if (cause?.name !== 'AbortError') setError(true); });
    }}><span aria-hidden="true">{playing ? 'Ⅱ' : '▶'}</span></button>
    <span className="studio-transport-time">{stamp(time, precise)} / {stamp(duration, precise)}</span>
    <input className="studio-transport-seek" type="range" min={0} max={duration} step="any" value={Math.min(duration, time)}
      aria-label={t('seek')} aria-valuetext={stamp(time, true)} disabled={disabled} onChange={(event) => {
        const next = start + event.currentTarget.valueAsNumber;
        const media = player.current;
        if (!media || !Number.isFinite(next)) return;
        if (seek) seek(next);
        else media.currentTime = next;
        setTime(Math.max(0, Math.min(duration, media.currentTime - start)));
      }} />
    <div className="studio-transport-sound">
      <button type="button" title={muteLabel} aria-label={muteLabel} aria-pressed={muted} onClick={() => {
        if (player.current) player.current.muted = !player.current.muted;
      }}><svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M2 7h3l5-4v14l-5-4H2z" />
        <path d={muted ? 'm13 7 5 6m0-6-5 6' : 'M13 7a4 4 0 0 1 0 6m2-8a7 7 0 0 1 0 10'} />
      </svg></button>
      <input className="studio-transport-volume" type="range" min={0} max={1} step={0.01} value={volume}
        aria-label={t('volume')} aria-valuetext={percent(volume)} onChange={(event) => {
          if (!player.current) return;
          player.current.volume = event.currentTarget.valueAsNumber;
          if (player.current.volume > 0) player.current.muted = false;
        }} />
    </div>
    {children}
    {error && !disabled && <span role="alert">{playbackError ?? t('audioError')} {onRetry &&
      <button type="button" onClick={() => { setError(false); onRetry(); }}>{ui('retry')}</button>}</span>}
  </div>;
}
