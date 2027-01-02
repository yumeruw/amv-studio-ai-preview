import { invoke } from '@tauri-apps/api/core';
import { useEffect, useMemo, useState } from 'react';
import { allowVideoPreview } from './projectApi';

export function playableMediaUrl(path: string, sessionId: string) {
  return invoke<string>('playable_media_url', { path, sessionId });
}

export function usePlayableMediaUrl(source: string, sessionId: string, authorizeVideo = false) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({ source, sessionId, authorizeVideo, attempt }), [source, sessionId, authorizeVideo, attempt]);
  const [result, setResult] = useState<{ request: typeof request; url?: string; failed?: boolean; waiting?: boolean }>();
  useEffect(() => {
    let active = true;
    const slow = window.setTimeout(() => setResult({ request, waiting: true }), 1500);
    const finish = (url?: string) => {
      if (!active) return;
      active = false;
      window.clearTimeout(slow);
      window.clearTimeout(timeout);
      setResult({ request, url, failed: !url });
    };
    const timeout = window.setTimeout(() => finish(), 20000);
    const authorized = request.authorizeVideo ? allowVideoPreview(request.source, request.sessionId) : Promise.resolve(request.source);
    void authorized.then(path => active ? playableMediaUrl(path, request.sessionId) : undefined)
      .then(finish, () => finish());
    return () => {
      active = false;
      window.clearTimeout(slow);
      window.clearTimeout(timeout);
    };
  }, [request]);
  const current = result?.request === request ? result : undefined;
  return { url: current?.url, failed: current?.failed, waiting: current?.waiting, retry: () => setAttempt(n => n + 1) };
}
