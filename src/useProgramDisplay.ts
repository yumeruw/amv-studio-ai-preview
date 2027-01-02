import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { ClipTransform, ProjectDocument } from './projectApi';
import type { TransformPreview } from './clipTransform';
import type { TimelineMonitorClock } from './timelineMonitorClock';
import { publishAnalysisNotice } from './analysisTaskStatus';
import { useLocale } from './LocaleProvider';

export type Program = { project: ProjectDocument | null; sessionId?: string; proxies: Record<string,string> };
export type Transport = { playing: boolean; revision: number; rate: number };
export type ProgramMessage = { type: 'edit'; program: Program } | { type: 'transport'; transport: Transport; time: number } |
  { type: 'time'; time: number } | { type: 'close' } |
  { type: 'framing'; draft?: { id: string; transform: ClipTransform } };
type Link = { channel: BroadcastChannel; id: string; timeout: number; ready: boolean };
const closeLink = (link: Link) => {
  clearTimeout(link.timeout);
  link.channel.postMessage({ type: 'close' });
  link.channel.close();
  void invoke('close_program_display', { id: link.id }).catch(() => undefined);
};

export function useProgramDisplay({ project, sessionId, proxies, playing, revision, rate, clock, transformPreview }:
  Program & Transport & { clock: TimelineMonitorClock; transformPreview: TransformPreview }) {
  const { locale } = useLocale();
  const fr = locale === 'fr';
  const link = useRef<Link | null>(null);
  const [external, setExternal] = useState(false);
  const [full, setFull] = useState(false);
  const view = useRef<HTMLElement>(null);
  const state = useRef({ project, sessionId, proxies, playing, revision, rate, clock, transformPreview });
  state.current = { project, sessionId, proxies, playing, revision, rate, clock, transformPreview };
  const send = useCallback((message: ProgramMessage) => {
    if (link.current?.ready) link.current.channel.postMessage(message);
  }, []);
  const sendFraming = useCallback(() => {
    const value = state.current.transformPreview.read();
    send({ type: 'framing', draft: value && { id: value.clip.id, transform: value.transform } });
  }, [send]);
  const sendEdit = useCallback(() => {
    const { project, sessionId, proxies, transformPreview } = state.current;
    send({ type: 'edit', program: { project, sessionId, proxies } });
    if (transformPreview.read()) sendFraming();
  }, [send, sendFraming]);
  const sendPlayback = useCallback(() => {
    const { playing, revision, rate, clock } = state.current;
    send({ type: 'transport', transport: { playing, revision, rate }, time: clock.getSnapshot() });
  }, [send]);
  useEffect(() => sendEdit(), [project, sessionId, proxies, sendEdit]);
  useEffect(() => external ? transformPreview.subscribe(sendFraming) : undefined, [external, transformPreview, sendFraming]);
  useEffect(() => sendPlayback(), [playing, revision, rate, project, proxies, clock, sendPlayback]);
  useEffect(() => {
    if (!external) return;
    return clock.subscribe(() => send({ type: 'time', time: clock.getSnapshot() }));
  }, [external, clock, send]);
  useEffect(() => {
    const cleanup = () => {
      if (link.current) closeLink(link.current);
      link.current = null;
    };
    setExternal(false);
    window.addEventListener('pagehide', cleanup);
    return () => { window.removeEventListener('pagehide', cleanup); cleanup(); };
  }, [sessionId]);

  function stop() {
    if (link.current) closeLink(link.current);
    link.current = null;
    setExternal(false);
  }
  const toggleExternal = async () => {
    if (link.current) { stop(); return; }
    if (!sessionId || !project) return;
    const failure = (missing = false) => publishAnalysisNotice({ state: 'error', message: missing
      ? fr ? 'Aucun autre écran détecté. Vérifiez le mode Étendre de Windows.' : 'No second display found. Check your extended display settings.'
      : fr ? 'Impossible d’ouvrir l’aperçu sur le deuxième écran.' : 'Could not open the preview on the other display.' }, 6000);
    const id = crypto.randomUUID();
    const channel = new BroadcastChannel('program-' + id);
    const active: Link = { channel, id, timeout: 0, ready: false };
    link.current = active;
    setExternal(true);
    active.timeout = window.setTimeout(() => {
      if (link.current === active && !active.ready) { stop(); failure(); }
    }, 10000);
    channel.onmessage = ({ data }) => {
      if (link.current !== active) return;
      if (data === 'ready') {
        active.ready = true;
        clearTimeout(active.timeout);
        sendEdit();
        sendPlayback();
      } else if (data === 'exit') stop();
    };
    try {
      await invoke('open_program_display', { id });
      if (link.current !== active) void invoke('close_program_display', { id }).catch(() => undefined);
    } catch (error) {
      if (link.current === active) { stop(); failure(String(error) === 'noOtherMonitor'); }
    }
  };

  useEffect(() => {
    const change = () => setFull(!!view.current && document.fullscreenElement === view.current);
    document.addEventListener('fullscreenchange', change);
    return () => document.removeEventListener('fullscreenchange', change);
  }, []);
  const toggleFull = async () => {
    if (!view.current) return;
    if (full || document.fullscreenElement === view.current) {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
      setFull(false);
    } else {
      try { await view.current.requestFullscreen(); }
      catch { setFull(true); } // Window-filling mode on webviews without the Fullscreen API.
    }
  };
  return { view, full, toggleFull, external, toggleExternal };
}
