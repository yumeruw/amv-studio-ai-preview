import { open } from '@tauri-apps/plugin-dialog';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { InterfaceText } from './interfaceMessages';
import { useInterfaceLocalizer } from './LocaleProvider';
import OperationErrorContent from './OperationErrorContent';
import { createProjectAtPath } from './projectApi';
import { projectFpsChoices } from './frameRate';
import {
  orientations, projectExportDimensions, projectResolution, projectSizes,
  type Orientation, type ProjectFormat, type ProjectSize,
} from './projectFormat';
import './ProjectCreation.css';

export function projectNameError(name: string) {
  if (!name) return 'nameRequired';
  if (name.length > 255) return 'nameTooLong';
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name) || /[. ]$/.test(name)) return 'invalidProjectName';
  return undefined;
}

export async function createProjectInFolder(name: string, ui: InterfaceText, format: ProjectFormat) {
  const selected = await open({ multiple: false, directory: true, title: ui('chooseNewProjectFolder') });
  const folder = Array.isArray(selected) ? selected[0] : selected;
  if (typeof folder !== 'string') return;
  const file = name.toLowerCase().endsWith('.amvproj') ? name : `${name}.amvproj`;
  const separator = folder.includes('\\') ? '\\' : '/';
  return createProjectAtPath(`${folder.replace(/[\\/]+$/, '')}${separator}${file}`, { name, ...format });
}

export function ProjectDialog({ children, busy, onClose, titleId, alert = false }: {
  children: ReactNode;
  busy: boolean;
  onClose: () => void;
  titleId: string;
  alert?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    // Keep editing is the safe default when a draft has unsaved changes.
    element.querySelector<HTMLElement>(alert ? 'button' : 'input')?.focus();
    return () => element.close();
  }, [alert]);
  return <dialog ref={dialog} className="project-setup-backdrop" aria-labelledby={titleId}
    role={alert ? 'alertdialog' : 'dialog'}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    {children}
  </dialog>;
}

export default function ProjectCreation({ name, busy, error, onName, onSubmit, onClose }: {
  name: string;
  busy: boolean;
  error?: string | null;
  onName: (name: string) => void;
  onSubmit: (format: ProjectFormat) => void;
  onClose: () => void;
}) {
  const { t: ui, preciseNumber } = useInterfaceLocalizer();
  const [orientation, setOrientation] = useState<Orientation>('landscape');
  const [size, setSize] = useState<ProjectSize>(1080);
  const [fps, setFps] = useState(30);
  return <ProjectDialog titleId="create-project-title" busy={busy} onClose={onClose}>
    <form className="project-setup" onSubmit={(event) => {
      event.preventDefault();
      if (!busy) onSubmit({ resolution: projectResolution(orientation, size), fps });
    }}>
      <div className="setup-heading">
        <h2 id="create-project-title">{ui('newProject')}</h2>
        <button type="button" onClick={onClose} disabled={busy} aria-label={ui('close')}>✕</button>
      </div>
      {error && <div className="error" role="alert"><OperationErrorContent error={error} fallback={ui('projectFileFailed')} /></div>}
      <label htmlFor="editor-project-name">{ui('projectName')}</label>
      <input id="editor-project-name" value={name} onChange={(event) => onName(event.target.value)} maxLength={255} disabled={busy} autoFocus />
      <fieldset className="project-orientation" disabled={busy}>
        <legend>{ui('projectOrientation')}</legend>
        <div>
          {orientations.map((shape) => <label key={shape}>
            <input type="radio" name="project-shape" value={shape} checked={orientation === shape}
              onChange={() => setOrientation(shape)} />
            <span>
              <i aria-hidden="true" className={shape} />
              {ui(shape)}
              <small>{shape === 'portrait' ? '9:16' : shape === 'square' ? '1:1' : '16:9'}</small>
            </span>
          </label>)}
        </div>
      </fieldset>
      <div className="project-format-settings">
        <label>{ui('projectResolution')}
          <select id="project-resolution" value={size} disabled={busy}
            onChange={(event) => setSize(Number(event.target.value) as ProjectSize)}>
            {projectSizes.map((value) => <option key={value} value={value}>
              {ui('projectDimensions', projectExportDimensions(projectResolution(orientation, value)))}
            </option>)}
          </select>
        </label>
        <label>{ui('projectFrameRate')}
          <select id="project-fps" value={fps} disabled={busy}
            onChange={(event) => setFps(Number(event.target.value))}>
            {projectFpsChoices.map((rate) => <option key={rate} value={rate}>
              {ui('frameRateRational', { rate: preciseNumber(rate) })}
            </option>)}
          </select>
        </label>
      </div>
      <p className="project-framing-hint">{ui('projectFramingHint')}</p>
      <div className="setup-actions">
        <button type="button" onClick={onClose} disabled={busy}>{ui('cancel')}</button>
        <button type="submit" disabled={busy || !name.trim()}>{busy ? ui('creatingProject') : ui('createProject')}</button>
      </div>
    </form>
  </ProjectDialog>;
}
