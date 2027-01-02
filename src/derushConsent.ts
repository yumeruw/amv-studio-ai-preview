import { invoke } from '@tauri-apps/api/core';
import { analysisMessages } from './analysisMessages';
import { createLocalizer } from './localization';
import { readablePath } from './mediaImport';
import './theme.css';
import './DerushConsentDialog.css';

type ConsentRequest = { locale: 'fr' | 'en'; groups: Record<string, string[]>; import?: boolean };

function element(tag: string, value: string, className = '') {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = className;
  return node;
}

// Keep this entry independent of the editor, its lazy chunks and webview metadata.
async function showRequest() {
  const { locale, groups, import: importing } = await invoke<ConsentRequest>('read_derush_consent');
  const { t, count } = createLocalizer(locale, analysisMessages);
  const filesLabel = (n: number) => importing ? count('mediaFileOne', 'mediaFileOther', n) : count('videoOne', 'videoOther', n);
  document.documentElement.lang = locale;
  document.title = t('consentTitle');
  document.getElementById('title')!.textContent = document.title;
  document.getElementById('description')!.textContent = t(importing ? 'importConsent' : 'consentDescription');
  const list = document.getElementById('groups')!;
  list.setAttribute('aria-label', t('consentFolders'));
  let total = 0;
  const names = new Set<string>();
  const duplicates = new Set<string>();
  const folders = Object.entries(groups).map(([raw, files]) => {
    const folder = readablePath(raw);
    const name = folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;
    if (names.has(name)) duplicates.add(name);
    names.add(name);
    return { folder, name, files };
  });
  for (const { folder, name, files } of folders) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    const ambiguous = duplicates.has(name);
    const label = element('span', ambiguous ? folder : name, 'derush-consent-folder');
    if (ambiguous) label.classList.add('derush-consent-duplicate');
    label.title = folder;
    summary.append(label, element('span', filesLabel(files.length), 'derush-consent-count'));
    const entries = document.createElement('ul');
    details.append(summary);
    if (!ambiguous) details.append(element('p', folder, 'derush-consent-path'));
    details.append(entries);
    // Keep the full request available for inspection without building a
    // hidden DOM node for every clip when the dialog starts.
    details.addEventListener('toggle', () => {
      if (!details.open) { entries.replaceChildren(); return; }
      if (entries.hasChildNodes()) return;
      const fragment = document.createDocumentFragment();
      for (const file of files) fragment.append(element('li', file));
      entries.append(fragment);
    });
    list.append(details);
    total += files.length;
  }
  document.getElementById('total')!.textContent = filesLabel(total);
  const allow = document.querySelector<HTMLButtonElement>('#allow')!;
  const cancel = document.querySelector<HTMLButtonElement>('#cancel')!;
  allow.textContent = t('consentAllow');
  cancel.textContent = t('consentCancel');
  async function decide(event: Event, accepted: boolean) {
    if (!event.isTrusted || cancel.disabled || (accepted && allow.disabled)) return;
    cancel.disabled = allow.disabled = true;
    try {
      await invoke('resolve_derush_consent', { allow: accepted });
    } catch {
      const error = document.getElementById('error')!;
      error.textContent = t('consentUnavailable');
      error.hidden = false;
      cancel.disabled = false;
      cancel.focus();
    }
  }
  cancel.addEventListener('click', event => void decide(event, false));
  allow.addEventListener('click', event => void decide(event, true));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      void decide(event, false);
    }
  });
  cancel.disabled = false;
  allow.disabled = !total;
  cancel.focus();
  await invoke('derush_consent_ready');
}

// A load error never grants access. Native startup also has its own deadline
// in case the webview cannot run this script at all.
void showRequest().catch(() => invoke('resolve_derush_consent', { allow: false }).catch(() => {}));
