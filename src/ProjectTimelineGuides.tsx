import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useInterfaceText, useLocale } from './LocaleProvider';
import { allowAudioPreview, analyzeMusic, cancelMusicAnalysis, type ProjectDocument, type TimelineMarker } from './projectApi';
import { recordNotice, setAnalysisTask } from './analysisTaskStatus';
import { timelineFramePositionLabel } from './timelineDrag';
import { timelineGuides, timelineGuidesBetween, timelineMusicSource, type TimelineGuide, type TimelineRhythm } from './timelineGuides';

export function useTimelineRhythm(project: ProjectDocument, sessionId: string, selected: string | null, track: string | null,
  status: (message: string) => void, error: (message: string) => void) {
  const ui = useInterfaceText();
  const request = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [analysis, setAnalysis] = useState<TimelineRhythm | null>(null);
  const source = useMemo(() => timelineMusicSource(project, selected, track), [project, selected, track]);
  const guides = useMemo(() => timelineGuides(project, enabled ? analysis : null), [project, enabled, analysis]);
  const cancel = () => {
    const id = request.current;
    request.current = null;
    if (id) {
      setAnalysisTask(id, null);
      void cancelMusicAnalysis(id).catch(() => undefined);
    }
  };
  useEffect(() => {
    setEnabled(false);
    setBusy(false);
    setAnalysis(null);
    return cancel;
  }, [project.id, sessionId]);
  useEffect(() => {
    if (enabled && analysis && !project.media.some((media) =>
      media.id === analysis.mediaId && media.path === analysis.path && !media.missing)) setEnabled(false);
  }, [analysis, enabled, project.media]);

  const toggle = async () => {
    if (request.current) {
      cancel();
      setBusy(false);
      return;
    }
    if (enabled) { setEnabled(false); return; }
    if (!source || !sessionId) { error(ui('timelineBeatMissing')); return; }
    if (analysis?.mediaId === source.id && analysis.path === source.path) {
      setEnabled(true);
      return;
    }
    const id = crypto.randomUUID();
    request.current = id;
    setBusy(true);
    setAnalysisTask(id, { kind: 'montage', label: ui('timelineBeatLabel') + ' · ' + source.name,
      cancel: () => { if (request.current === id) { cancel(); setBusy(false); } } });
    try {
      // The selected song may not have been played in this session yet.
      const path = await allowAudioPreview(source.path, sessionId);
      if (request.current !== id) return;
      const result = await analyzeMusic(path, sessionId, id, { engine: 'rust', device: 'cpu' });
      if (request.current !== id) return;
      const { beats_seconds, downbeats_seconds } = result;
      if (!beats_seconds.length && !downbeats_seconds.length) {
        recordNotice({ state: 'error', message: ui('timelineBeatNone'), details: source.name });
        error(ui('timelineBeatNone'));
        return;
      }
      setAnalysis({ mediaId: source.id, path: source.path, beats_seconds, downbeats_seconds });
      setEnabled(true);
      const ready = ui('timelineBeatReady', { value: source.name });
      recordNotice({ state: 'completed', message: ready });
      status(ready);
    } catch {
      if (request.current === id) {
        recordNotice({ state: 'error', message: ui('timelineBeatFailed'), details: source.name });
        error(ui('timelineBeatFailed'));
      }
    } finally {
      if (request.current === id) {
        request.current = null;
        setAnalysisTask(id, null);
        setBusy(false);
      }
    }
  };
  const hint = busy ? ui('timelineBeatCancel') : enabled ? ui('timelineBeatStop')
    : source ? ui('timelineBeatStart', { value: source.name }) : ui('timelineBeatMissing');
  return { guides, enabled, busy, toggle, hint, available: enabled || busy || Boolean(sessionId && source) };
}

/** Scroll invalidates the guide layer only, never the editor or its clip renderers. */
export function ProjectTimelineGuides({ guides, scrollRef, positionRef, width, scale, left, fps, onSeek, onEdit }: {
  guides: readonly TimelineGuide[];
  scrollRef: React.Ref<(position: number) => void>;
  positionRef: React.RefObject<number>;
  width: number;
  scale: number;
  left: number;
  fps: number;
  onSeek: (seconds: number) => void;
  onEdit: (marker: TimelineMarker) => void;
}) {
  const [scroll, setScroll] = useState(positionRef.current);
  useImperativeHandle(scrollRef, () => setScroll, []);
  const ui = useInterfaceText();
  const { locale } = useLocale();
  const visible = timelineGuidesBetween(guides, Math.max(0, scroll - 8) / scale, (scroll + width - left + 8) / scale);
  let lastBeat = -Infinity;
  return <div className="timeline-guides" style={{ left: left - 8 }}>
    {visible.map((guide) => {
      const x = guide.seconds * scale - scroll + 8;
      const marker = guide.marker;
      if (!marker) {
        // Keep the ruler readable when zoomed out. Snapping still uses every beat.
        if (x - lastBeat < (guide.strong ? 3 : 8)) return null;
        lastBeat = x;
        return <i key={guide.clipId + ':' + guide.seconds} aria-hidden="true"
          className={guide.strong ? 'timeline-beat downbeat' : 'timeline-beat'} style={{ left: x }} />;
      }
      const label = marker.label + ' · ' + timelineFramePositionLabel(guide.seconds, fps, locale);
      return <div key={marker.id} className="timeline-marker" style={{ left: x }}>
        <button type="button" aria-label={label} title={label + ' · ' + ui('timelineMarkerHint')}
          onClick={(event) => { onSeek(guide.seconds); event.currentTarget.blur(); }}
          onDoubleClick={() => onEdit(marker)}
          onContextMenu={(event) => { event.stopPropagation(); event.preventDefault(); onEdit(marker); }} />
      </div>;
    })}
  </div>;
}

export function TimelineMarkerEditor({ marker, onClose, onSave }: {
  marker: TimelineMarker;
  onClose: () => void;
  onSave: (name: string | null) => void;
}) {
  const ui = useInterfaceText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(marker.label);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector('input')?.select();
    return () => element.close();
  }, []);
  return createPortal(<dialog ref={dialog} className="timeline-marker-dialog" aria-label={ui('timelineMarkerName')}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <form onSubmit={(event) => { event.preventDefault(); if (value.trim()) onSave(value.trim()); }}>
      <label>{ui('timelineMarkerName')}
        <input value={value} maxLength={100} onChange={(event) => setValue(event.target.value)} />
      </label>
      <div>
        <button type="button" onClick={() => onSave(null)}>{ui('delete')}</button>
        <button type="button" onClick={onClose}>{ui('cancel')}</button>
        <button type="submit" disabled={!value.trim()}>{ui('save')}</button>
      </div>
    </form>
  </dialog>, document.body);
}
