import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';

// Keep file paths for native media commands. Only HTML media elements use
// the playback URL, which differs from the asset URL on Linux.
export async function playableMediaUrl(path: string) {
  const url = await invoke<string | null>('playable_media_url', { path });
  return url ?? convertFileSrc(path);
}

export function usePlayableMediaUrl(source: string) {
  const [result, setResult] = useState<{ source: string; url?: string; failed?: boolean }>();
  useEffect(() => {
    let active = true;
    void playableMediaUrl(source).then(
      (url) => { if (active) setResult({ source, url }); },
      () => { if (active) setResult({ source, failed: true }); },
    );
    return () => { active = false; };
  }, [source]);
  return result?.source === source ? result : undefined;
}
