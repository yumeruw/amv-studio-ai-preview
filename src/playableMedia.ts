import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { allowVideoPreview } from './projectApi';

export function playableMediaUrl(path: string, sessionId: string) {
  return invoke<string>('playable_media_url', { path, sessionId });
}

export function usePlayableMediaUrl(source: string, sessionId: string, authorizeVideo = false) {
  const [result, setResult] = useState<{ source: string; sessionId: string; url?: string; failed?: boolean }>();
  useEffect(() => {
    let active = true;
    const authorized = authorizeVideo ? allowVideoPreview(source, sessionId) : Promise.resolve(source);
    void authorized.then((path) => playableMediaUrl(path, sessionId)).then(
      (url) => { if (active) setResult({ source, sessionId, url }); },
      () => { if (active) setResult({ source, sessionId, failed: true }); },
    );
    return () => { active = false; };
  }, [source, sessionId, authorizeVideo]);
  return result?.source === source && result.sessionId === sessionId ? result : undefined;
}
