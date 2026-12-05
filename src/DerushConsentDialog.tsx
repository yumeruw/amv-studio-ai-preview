import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { analysisMessages } from './analysisMessages';
import { createLocalizer } from './localization';
import './DerushConsentDialog.css';

type ConsentRequest = { locale: 'fr' | 'en'; groups: Record<string, string[]> };

export default function DerushConsentDialog() {
  const [request, setRequest] = useState<ConsentRequest>();
  const [failed, setFailed] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const locale = request?.locale ?? 'fr';
  const { t, count } = createLocalizer(locale, analysisMessages);

  useEffect(() => {
    let active = true;
    void invoke<ConsentRequest>('read_derush_consent').then((value) => {
      if (!active) return;
      document.documentElement.lang = value.locale;
      setRequest(value);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, []);

  const decide = async (allow: boolean) => {
    if (deciding) return;
    setDeciding(true);
    try {
      await invoke('resolve_derush_consent', { allow });
    } catch {
      setFailed(true);
      setDeciding(false);
    }
  };

  const groups = Object.entries(request?.groups ?? {});
  const total = groups.reduce((sum, [, files]) => sum + files.length, 0);
  const countVideos = (value: number) => count('videoOne', 'videoOther', value);
  return <main className="derush-consent" role="dialog" aria-modal="true" aria-labelledby="derush-consent-title"
    aria-describedby="derush-consent-description" onKeyDown={(event) => {
      if (event.key === 'Escape' && event.isTrusted) {
        event.preventDefault();
        void decide(false);
      }
    }}>
    <header>
      <h1 id="derush-consent-title">{t('consentTitle')}</h1>
      <p id="derush-consent-description">{t('consentDescription')}</p>
    </header>
    {failed && <p role="alert">{t('consentUnavailable')}</p>}
    {request && <section className="derush-consent-groups" aria-label={t('consentFolders')} tabIndex={0}>
      {groups.map(([folder, files]) => {
        const name = folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;
        return <details key={folder}>
          <summary>
            <span className="derush-consent-folder" title={folder}>{name}</span>
            <span className="derush-consent-count">{countVideos(files.length)}</span>
          </summary>
          <p className="derush-consent-path">{folder}</p>
          <ul>{files.map((file) => <li key={file}>{file}</li>)}</ul>
        </details>;
      })}
    </section>}
    <footer>
      <span>{request && countVideos(total)}</span>
      <button type="button" autoFocus disabled={deciding} onClick={(event) => {
        if (event.isTrusted) void decide(false);
      }}>{t('consentCancel')}</button>
      <button type="button" disabled={!total || failed || deciding} onClick={(event) => {
        if (event.isTrusted) void decide(true);
      }}>{t('consentAllow')}</button>
    </footer>
  </main>;
}
