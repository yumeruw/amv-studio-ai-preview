import { open } from '@tauri-apps/plugin-dialog';
import type { FormEvent } from 'react';
import type { InterfaceText } from './interfaceMessages';
import { useInterfaceText } from './LocaleProvider';
import OperationErrorContent from './OperationErrorContent';
import { createProjectAtPath } from './projectApi';
import './ProjectCreation.css';

export function projectNameError(name: string) {
  if (!name) return 'nameRequired';
  if (name.length > 255) return 'nameTooLong';
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name) || /[. ]$/.test(name)) return 'invalidProjectName';
  return undefined;
}

export async function createProjectInFolder(name: string, ui: InterfaceText) {
  const selected = await open({ multiple: false, directory: true, title: ui('chooseNewProjectFolder') });
  const folder = Array.isArray(selected) ? selected[0] : selected;
  if (typeof folder !== 'string') return;
  const file = name.toLowerCase().endsWith('.amvproj') ? name : `${name}.amvproj`;
  const separator = folder.includes('\\') ? '\\' : '/';
  return createProjectAtPath(`${folder.replace(/[\\/]+$/, '')}${separator}${file}`, { name });
}

export default function ProjectCreation({ name, busy, error, onName, onSubmit, onClose }: {
  name: string;
  busy: boolean;
  error?: string | null;
  onName: (name: string) => void;
  onSubmit: (event: FormEvent) => void;
  onClose: () => void;
}) {
  const ui = useInterfaceText();
  return <div className="project-setup-backdrop">
    <form className="project-setup" role="dialog" aria-modal="true" aria-labelledby="create-project-title"
      onSubmit={onSubmit}>
      <div className="setup-heading">
        <div>
          <h2 id="create-project-title">{ui('newProject')}</h2>
          <p>{ui('enterProjectName')}</p>
        </div>
        <button type="button" onClick={onClose} disabled={busy} aria-label={ui('close')}>✕</button>
      </div>
      {error && <div className="error" role="alert"><OperationErrorContent error={error} fallback={ui('projectFileFailed')} /></div>}
      <label htmlFor="editor-project-name">{ui('projectName')}</label>
      <input id="editor-project-name" value={name} onChange={(event) => onName(event.target.value)} maxLength={255} disabled={busy} autoFocus />
      <div className="setup-actions">
        <button type="button" onClick={onClose} disabled={busy}>{ui('cancel')}</button>
        <button type="submit" disabled={busy || !name.trim()}>{busy ? ui('creatingProject') : ui('createProject')}</button>
      </div>
    </form>
  </div>;
}
