import { useEffect, useRef, useState } from 'react';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import MontageMonitor from './MontageMonitor';
import { createTimelineMonitorClock } from './timelineMonitorClock';
import { createTransformPreview } from './clipTransform';
import type { TimelineClip } from './projectApi';
import { projectExportDimensions } from './projectFormat';
import type { Program, ProgramMessage, Transport } from './useProgramDisplay';
import './EditorScreen.css';

export default function ProgramDisplay() {
  const [program, setProgram] = useState<Program>();
  const [transport, setTransport] = useState<Transport>({ playing: false, revision: 0, rate: 1 });
  const [preview] = useState(createTransformPreview);
  const [clock] = useState(() => createTimelineMonitorClock());
  const [error, setError] = useState('');
  useEffect(() => { setError(''); }, [transport.revision]);
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(''), 3500);
    return () => clearTimeout(timer);
  }, [error]);
  const exit = useRef<() => void>(() => {});
  useEffect(() => {
    let clips = new Map<string, TimelineClip>();
    const channel = new BroadcastChannel(getCurrentWebviewWindow().label);
    channel.onmessage = ({ data }: MessageEvent<ProgramMessage>) => {
      if (data.type === 'edit') {
        clips = new Map(data.program.project?.timeline.tracks.flatMap(track => track.clips.map(clip => [clip.id, clip] as const)));
        preview.write();
        setProgram(data.program);
        setError('');
      }
      if (data.type === 'framing') {
        const clip = data.draft && clips.get(data.draft.id);
        preview.write(clip && data.draft ? { clip, transform: data.draft.transform } : undefined);
      }
      if (data.type === 'transport') { setTransport(data.transport); clock.setTime(data.time); }
      if (data.type === 'time') clock.setTime(data.time);
      if (data.type === 'close') setProgram(undefined);
    };
    const close = () => channel.postMessage('exit');
    exit.current = close;
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    window.addEventListener('pagehide', close);
    window.addEventListener('keydown', key);
    channel.postMessage('ready');
    return () => {
      channel.close();
      window.removeEventListener('keydown', key);
      window.removeEventListener('pagehide', close);
    };
  }, [clock, preview]);
  const { width, height } = projectExportDimensions(program?.project?.resolution);
  const restoreOriginal = (id: string) => {
    setProgram(current => {
      if (!current?.proxies[id] || current.proxies[id] !== program?.proxies[id]) return current;
      const proxies = { ...current.proxies };
      delete proxies[id];
      return { ...current, proxies };
    });
  };
  return <main onDoubleClick={() => exit.current()} style={{ position:'fixed', inset:0, background:'#000', display:'grid', placeItems:'center' }}>
    <section style={{ width:'min(100vw, ' + (100*width/height) + 'vh)', aspectRatio: width + '/' + height, position:'relative' }}>
      {program?.project && <MontageMonitor externalDisplay transformPreview={preview} project={program.project} sessionId={program.sessionId}
        proxySources={program.proxies} timeClock={clock} playing={transport.playing} seekRevision={transport.revision}
        playbackRate={transport.rate} volume={0} muted onError={setError} onProxyFailure={restoreOriginal} />}
      {error && <div role="alert" style={{position:'absolute', bottom:0, color:'white', background:'#14121b'}}>{error}</div>}
    </section>
  </main>;
}
