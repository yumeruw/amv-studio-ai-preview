import './App.css';
import { readablePath } from './mediaImport';
import { ariaShortcut, editorShortcuts, resolveEditorCommand } from './editorShortcuts';
import type { Command } from './EditorTools';
import { readSetup } from './setupPreferences';
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties } from 'react';
import type { ProjectFormat } from './projectFormat';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { AppUpdateNotice } from './AppUpdateSettings';
import { initializeAppUpdates } from './appUpdates';
import { MediaDependencyControls, useMediaDependencies } from './DependencySetup';
import OperationErrorContent from './OperationErrorContent';
import { useInterfaceText, useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { agentStatus, preloadAgent, readAgentResources } from './localAgentApi';
import { homeMessages } from './homeMessages';
import { queueTimelineThumbnailTask } from './timelineThumbnailQueue';
import welcomeArtwork from './assets/branding/Sakura-home-4k.webp';
import amvMascotLogo from './assets/branding/amv-studio-mascot-ui.png';
import { removeProjectPathPreferences } from './studioProjectState';
import ProjectCreation, { createProjectInFolder, projectNameError } from './ProjectCreation';
import type { InsertShots } from './derushInsertion';
import {
  closeProjectSession,
  createDemoProject,
  createProjectFromDocumentAtPath,
  createDraftSession,
  discardProjectRecovery,
  errorMessage,
  getProjectThumbnail,
  listProjects,
  listProjectRecoveries,
  openRecentProjectFolder,
  openProjectAtPath,
  removeRecentProject,
  trashRecentProject,
  restoreProjectRecovery,
} from './projectApi';
import type {
  ProjectDocument,
  ProjectSessionInfo,
  ProjectSessionResponse,
  ProjectSummary,
  ProjectRecoverySummary,
} from './projectApi';

const InitialSetup = lazy(() => import('./InitialSetup'));
const SettingsScreen = lazy(() => import('./SettingsScreen'));
const loadEditor = () => import('./EditorScreen');
// A speculative request must not lock React.lazy into a rejected promise.
const prepareEditor = () => { void loadEditor().catch(() => undefined); };
const DerushWorkspace = lazy(() => import('./AnalysisWorkspace').then(({ DerushWorkspace }) => ({ default: DerushWorkspace })));
const HomePalette = lazy(() => import('./EditorTools').then(m => ({ default: m.CommandPalette })));
const HomeActivity = lazy(() => import('./ActivityCenter'));
const HomeActivityButton = lazy(() => import('./ActivityCenter').then(m => ({ default: m.ActivityTrigger })));
const AnalysisTaskIndicator = lazy(() => import('./AnalysisTaskIndicator'));
const NO_MEDIA: ProjectDocument['media'] = [];

function WorkspaceLoading({ label }: { label: string }) {
  return <main className="workspace-loading">
    <div role="status" className="workspace-loading-content">
      <img src={amvMascotLogo} width="42" height="42" alt="" />
      <strong>AMV STUDIO AI</strong>
      <span>{label}</span>
      <progress aria-label={label} />
    </div>
  </main>;
}

interface RecentProjectCardProps {
  project: ProjectSummary;
  opening: boolean;
  disabled: boolean;
  onOpen: () => void;
  onReveal: () => void;
  onRemove: () => void;
  onTrash: () => void;
}

const MAX_RECENT_THUMBNAILS = 60;
const projectThumbnailRequests = new Map<string, { version: number; request: Promise<string | null> }>();

function requestProjectThumbnail(path: string, version: number): Promise<string | null> {
  const existing = projectThumbnailRequests.get(path);
  if (existing?.version === version) {
    projectThumbnailRequests.delete(path);
    projectThumbnailRequests.set(path, existing);
    return existing.request;
  }
  const request = queueTimelineThumbnailTask(() => getProjectThumbnail(path), () => -1)
    .catch(() => null)
    .then((url) => {
      if (!url && projectThumbnailRequests.get(path)?.request === request) projectThumbnailRequests.delete(path);
      return url;
    });
  projectThumbnailRequests.delete(path);
  projectThumbnailRequests.set(path, { version, request });
  if (projectThumbnailRequests.size > MAX_RECENT_THUMBNAILS) {
    const oldest = projectThumbnailRequests.keys().next().value;
    if (oldest !== undefined) projectThumbnailRequests.delete(oldest);
  }
  return request;
}

function useHomeMessages() {
  const { locale } = useLocale();
  return useMemo(() => createLocalizer(locale, homeMessages), [locale]);
}

function RecentProjectCard({
  project,
  opening,
  disabled,
  onOpen,
  onReveal,
  onRemove,
  onTrash,
}: RecentProjectCardProps) {
  const { t, date } = useHomeMessages();
  const cardRef = useRef<HTMLLIElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    let cancelled = false;
    let requestedThumbnail = false;
    const loadThumbnail = () => {
      if (requestedThumbnail) return;
      requestedThumbnail = true;
      void requestProjectThumbnail(project.path, project.modified_at).then((url) => {
        if (!cancelled) setThumbnail(url);
      });
    };
    if (typeof IntersectionObserver === 'undefined') {
      loadThumbnail();
      return () => { cancelled = true; };
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        loadThumbnail();
        observer.disconnect();
      }
    }, { rootMargin: '120px' });
    observer.observe(card);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [project.path, project.modified_at]);

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [menuOpen]);

  const modifiedDate = new Date(project.modified_at);
  const dateLabel = Number.isNaN(modifiedDate.getTime())
    ? t('noDate')
    : t('changedOn', { date: date(modifiedDate) });

  return (
    <li className="recent-project-item" ref={cardRef}>
      <button
        type="button"
        className="recent-project-open"
        onClick={onOpen}
        disabled={disabled}
        aria-busy={opening}
        aria-label={t('openNamedProject', { name: project.name })}
      >
        <span className="recent-project-thumbnail" aria-hidden="true">
          {thumbnail ? (
            <img
              src={thumbnail}
              alt=""
              onError={() => {
                if (projectThumbnailRequests.get(project.path)?.version === project.modified_at) {
                  projectThumbnailRequests.delete(project.path);
                }
                setThumbnail(null);
              }}
            />
          ) : (
            <span className="recent-project-fallback">AMV</span>
          )}
        </span>
        <span className="recent-project-main">
          <span className="recent-project-name" title={project.name}>{project.name}</span>
          <span className="recent-project-date">{dateLabel}</span>
          <span className="recent-project-path" title={readablePath(project.path)}>{readablePath(project.path)}</span>
        </span>
        <span className="recent-project-open-indicator" aria-hidden="true">›</span>
      </button>
      <div className="recent-project-menu-wrap" ref={menuRef}>
        <button
          type="button"
          className="recent-project-menu-trigger"
          aria-label={t('projectActions', { name: project.name })}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
          disabled={disabled}
        >
          <span aria-hidden="true">···</span>
        </button>
        {menuOpen && (
          <div className="recent-project-menu" role="menu" aria-label={t('projectActions', { name: project.name })}>
            <button type="button" role="menuitem" disabled={disabled} onClick={() => { setMenuOpen(false); onOpen(); }}>{t('open')}</button>
            <button type="button" role="menuitem" disabled={disabled} onClick={() => { setMenuOpen(false); onReveal(); }}>{t('reveal')}</button>
            <button type="button" role="menuitem" disabled={disabled} onClick={() => { setMenuOpen(false); onRemove(); }}>{t('remove')}</button>
            <button type="button" role="menuitem" disabled={disabled} onClick={() => { setMenuOpen(false); onTrash(); }}>{t('trashProject')}</button>
          </div>
        )}
      </div>
    </li>
  );
}

const createDerushSessionDocument = (): ProjectDocument => {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    name: 'Dérushage',
    resolution: '1080p',
    fps: 30,
    created_at: now,
    modified_at: now,
    schema_version: 2,
    media: [],
    timeline: { tracks: [] },
  };
};

function App() {
  const { t, count } = useHomeMessages();
  const ui = useInterfaceText();
  const { locale } = useLocale();
  const [view, setView] = useState<'setup' | 'welcome' | 'projects' | 'editor' | 'settings' | 'derush'>(() =>
    readSetup(() => localStorage)?.configured ? 'welcome' : 'setup');
  const [homeTool, setHomeTool] = useState<'palette' | 'activity'>();
  const [settingsReturnView, setSettingsReturnView] = useState<'welcome' | 'projects' | 'derush'>('welcome');
  const [initialSettingsSection, setInitialSettingsSection] = useState<'updates' | 'cuts' | 'images'>();
  const [newProjectName, setNewProjectName] = useState<string | null>(null);
  const [creationError, setCreationError] = useState<string | null>(null);
  const [currentProject, setCurrentProject] = useState<ProjectDocument | null>(null);
  const [EditorScreen, setEditorScreen] = useState<typeof import('./EditorScreen').default>();
  const [activeSession, setActiveSession] = useState<ProjectSessionInfo | null>(null);
  const [derushSession, setDerushSession] = useState<string>();
  const [derushError, setDerushError] = useState<string>();
  const derushStarting = useRef(false);
  const [editorDerushHost, setEditorDerushHost] = useState<HTMLDivElement | null>(null);
  const [standaloneDerushHost, setStandaloneDerushHost] = useState<HTMLDivElement | null>(null);
  const [derushMount] = useState(() => {
    const element = document.createElement('div');
    element.className = 'derush-workspace-mount';
    return element;
  });
  const derushParking = useRef<HTMLDivElement>(null);
  const derushInsert = useRef<InsertShots | null>(null);
  const editorCutsSettings = useRef<((section?: 'cuts' | 'images') => void) | null>(null);
  const derushFromEditor = view === 'editor' && editorDerushHost !== null;
  const derushVisible = view === 'derush' || derushFromEditor;
  const [recentProjects, setRecentProjects] = useState<ProjectSummary[]>([]);
  const [projectFilter, setProjectFilter] = useState('');
  const filterInput = useRef<HTMLInputElement>(null);
  const filteredProjects = useMemo(() => {
    const normalize = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    const words = normalize(projectFilter.trim()).split(/\s+/);
    if (!words[0]) return recentProjects;
    return recentProjects.filter(({ name, path }) => {
      const text = normalize(name + ' ' + path);
      return words.every((word) => text.includes(word));
    });
  }, [projectFilter, recentProjects]);
  const [recoveries, setRecoveries] = useState<ProjectRecoverySummary[]>([]);
  const [recoveryWarnings, setRecoveryWarnings] = useState<string[]>([]);
  const [showRecoveryDialog, setShowRecoveryDialog] = useState(false);
  const [restoringRecoveryId, setRestoringRecoveryId] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [activeRecoveryId, setActiveRecoveryId] = useState<string | null>(null);
  const [recoveredSourceChanged, setRecoveredSourceChanged] = useState(false);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [recentActionError, setRecentActionError] = useState<string | null>(null);
  const [openingProjectId, setOpeningProjectId] = useState<string | null>(null);
  const openingProjectRef = useRef(false);
  const switchingSessionRef = useRef(false);
  const closingEditorRef = useRef(false);
  const activeSessionRef = useRef<ProjectSessionInfo | null>(null);
  const preloadStarted = useRef(false);
  const setupRequired = view === 'setup';
  const mediaDependencies = useMediaDependencies(!setupRequired);

  useEffect(initializeAppUpdates, []);
  useLayoutEffect(() => {
    const destination = (view === 'derush' ? standaloneDerushHost : derushFromEditor ? editorDerushHost : null)
      ?? derushParking.current;
    if (destination && derushMount.parentElement !== destination) destination.append(derushMount);
  }, [derushMount, view, derushFromEditor, editorDerushHost, standaloneDerushHost]);

  const prepareDerush = useCallback(async () => {
    if (derushSession || derushStarting.current) return;
    derushStarting.current = true;
    setDerushError(undefined);
    try {
      const session = await createDraftSession(createDerushSessionDocument());
      setDerushSession(session.session_id);
    } catch (cause) {
      setDerushError(errorMessage(cause, t('openDerushFailed')));
    } finally {
      derushStarting.current = false;
    }
  }, [derushSession, t]);
  useEffect(() => { if (derushVisible) void prepareDerush(); }, [derushVisible, prepareDerush]);

  const openUpdateSettings = (returnView: 'welcome' | 'projects') => {
    setSettingsReturnView(returnView);
    setInitialSettingsSection('updates');
    setView('settings');
  };

  useEffect(() => {
    if (setupRequired || preloadStarted.current) return;
    preloadStarted.current = true;
    const resources = readAgentResources();
    if (!resources.preload || resources.mode === 'economy') return;
    void agentStatus().then(async (packs) => {
      const installed = packs.filter((pack) => pack.installed);
      const preferred = installed.find((pack) => pack.recommended) ?? installed[0];
      if (preferred) await preloadAgent(crypto.randomUUID(), preferred.device, resources);
    }).catch(() => { /* The agent settings expose the current runtime state. */ });
  }, [setupRequired]);

  const refreshProjects = useCallback(async () => {
    setLoading(true);
    try {
      setRecentProjects(await listProjects());
      setListError(null);
    } catch (cause) {
      setListError(errorMessage(cause, t('loadError')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  const refreshRecoveries = useCallback(async (offerOnArrival = false) => {
    try {
      const result = await listProjectRecoveries();
      setRecoveries(result.snapshots);
      setRecoveryWarnings(result.warnings);
      if (offerOnArrival && result.snapshots.length) setShowRecoveryDialog(true);
    } catch (cause) {
      setRecoveryWarnings([errorMessage(cause, t('recoveryCheckError'))]);
    }
  }, [t]);

  useEffect(() => {
    if (setupRequired) return;
    // StrictMode immediately cleans up its first mount in development.
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      void refreshProjects();
      void refreshRecoveries(true);
    });
    const frame = requestAnimationFrame(() => { if (active) prepareEditor(); });
    return () => { active = false; cancelAnimationFrame(frame); };
  }, [setupRequired, refreshProjects, refreshRecoveries]);

  const handleRestoreRecovery = async (recoveryId: string) => {
    if (openingProjectRef.current) return;
    prepareEditor();
    openingProjectRef.current = true;
    setRestoringRecoveryId(recoveryId);
    setRecoveryError(null);
    let restoredSessionId: string | undefined;
    try {
      const restored = await restoreProjectRecovery(recoveryId, locale);
      restoredSessionId = restored.session_id ?? undefined;
      if (restored.path && restoredSessionId) {
        await activateSession({ session_id: restoredSessionId, path: restored.path, document: restored.document });
        setActiveRecoveryId(restored.recovery_id);
        setRecoveredSourceChanged(restored.source_changed);
      } else {
        const selected = await saveDialog({
          title: t('saveRecoveredProject'),
          defaultPath: `${restored.document.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')}.amvproj`,
          filters: [{ name: t('projectFileType'), extensions: ['amvproj'] }],
        });
        if (!selected) return;
        const path = /\.amvproj$/i.test(selected) ? selected : `${selected}.amvproj`;
        await activateSession(await createProjectFromDocumentAtPath(
          path, restored.document, restored.recovery_id, restoredSessionId,
        ));
        void refreshProjects();
        void refreshRecoveries();
      }
      setShowRecoveryDialog(false);
    } catch (cause) {
      setRecoveryError(errorMessage(cause, t('recoveryRestoreError')));
      await refreshRecoveries();
    } finally {
      if (restoredSessionId && activeSessionRef.current?.session_id !== restoredSessionId) {
        await closeProjectSession(restoredSessionId).catch(() => undefined);
      }
      openingProjectRef.current = false;
      setRestoringRecoveryId(null);
    }
  };

  const handleIgnoreRecovery = async (recovery: ProjectRecoverySummary) => {
    if (openingProjectRef.current) return;
    const confirmed = window.confirm(t('confirmDiscard', { name: recovery.project_name }));
    if (!confirmed) return;
    openingProjectRef.current = true;
    setRecoveryError(null);
    try {
      // Discard only the version the user saw. The backend preserves newer
      // writes under the same id, so reload the list even on success.
      await discardProjectRecovery(recovery.recovery_id, recovery.captured_at);
      await refreshRecoveries();
    } catch (cause) {
      setRecoveryError(errorMessage(cause, t('recoveryDiscardError')));
    } finally {
      openingProjectRef.current = false;
    }
  };

  const activateSession = async (response: ProjectSessionResponse) => {
    if (switchingSessionRef.current) {
      throw new Error(t('switchBusy'));
    }
    switchingSessionRef.current = true;
    const nextSession = {
      session_id: response.session_id,
      path: response.path,
    };
    try {
      const previous = activeSessionRef.current;
      // Keep the initiating screen visible until the editor is ready. Swapping
      // to a Suspense fallback here adds a second, throttled React commit.
      if (!EditorScreen) {
        try {
          const editor = await loadEditor();
          setEditorScreen(() => editor.default);
        } catch (cause) {
          if (previous?.session_id !== nextSession.session_id) {
            await closeProjectSession(nextSession.session_id).catch(() => undefined);
          }
          throw cause;
        }
      }
      if (previous && previous.session_id !== nextSession.session_id) {
        try {
          await closeProjectSession(previous.session_id);
        } catch (cause) {
          try {
            await closeProjectSession(nextSession.session_id);
          } catch {
            // Keep the original editor active; the failed new session is reported below.
          }
          throw new Error(t('closePreviousError', { details: errorMessage(cause, t('unknownError')) }));
        }
      }

      activeSessionRef.current = nextSession;
      setActiveSession(nextSession);
      setCurrentProject(response.document);
      setActiveRecoveryId(null);
      setRecoveredSourceChanged(false);
      setView('editor');
    } finally {
      switchingSessionRef.current = false;
    }
  };

  const handleOpenProject = async (path: string | null, operationId: string) => {
    if (openingProjectRef.current) return;
    prepareEditor();

    openingProjectRef.current = true;
    setOpeningProjectId(operationId);
    setOpenError(null);
    try {
      const session = await (path === null ? createDemoProject(locale) : openProjectAtPath(path, locale));
      await activateSession(session);
      if (path === null) void refreshProjects();
    } catch (cause) {
      setOpenError(errorMessage(cause, t('openError')));
      void refreshProjects();
    } finally {
      openingProjectRef.current = false;
      setOpeningProjectId(null);
    }
  };

  const handleBrowseForProject = async () => {
    if (openingProjectRef.current) return;
    prepareEditor();
    openingProjectRef.current = true;
    setOpeningProjectId('file-picker');
    setOpenError(null);
    try {
      const selected = await openDialog({
        multiple: false,
        directory: false,
        title: t('projectPicker'),
        filters: [{ name: t('projectFileType'), extensions: ['amvproj'] }],
      });
      const path = Array.isArray(selected) ? selected[0] : selected;
      if (typeof path === 'string') {
        await activateSession(await openProjectAtPath(path, locale));
      }
    } catch (cause) {
      setOpenError(errorMessage(cause, t('openError')));
      void refreshProjects();
    } finally {
      openingProjectRef.current = false;
      setOpeningProjectId(null);
    }
  };

  const handleRevealRecentProject = async (path: string) => {
    setRecentActionError(null);
    try {
      await openRecentProjectFolder(path);
    } catch (cause) {
      setRecentActionError(errorMessage(cause, t('revealError')));
    }
  };

  const handleRemoveRecentProject = async (project: ProjectSummary) => {
    setRecentActionError(null);
    try {
      await removeRecentProject(project.path);
      projectThumbnailRequests.delete(project.path);
      setRecentProjects((projects) => projects.filter((item) => item.path !== project.path));
    } catch (cause) {
      setRecentActionError(errorMessage(cause, t('removeError')));
    }
  };

  const handleTrashRecentProject = async (project: ProjectSummary) => {
    if (openingProjectRef.current) return;
    openingProjectRef.current = true;
    setOpeningProjectId('trash');
    setRecentActionError(null);
    try {
      if (await trashRecentProject(project.path, locale)) {
        projectThumbnailRequests.delete(project.path);
        removeProjectPathPreferences(project.path);
      }
    } catch (cause) {
      setRecentActionError(errorMessage(cause, t('trashProjectError')));
    } finally {
      openingProjectRef.current = false;
      setOpeningProjectId(null);
      void refreshProjects();
    }
  };

  const closeEditor = async () => {
    if (closingEditorRef.current) {
      throw new Error(t('closeBusy'));
    }
    closingEditorRef.current = true;
    try {
      const session = activeSessionRef.current;
      if (session) await closeProjectSession(session.session_id);

      activeSessionRef.current = null;
      setActiveSession(null);
      setCurrentProject(null);
      setActiveRecoveryId(null);
      setRecoveredSourceChanged(false);
      setView('welcome');
      void refreshProjects();
    } finally {
      closingEditorRef.current = false;
    }
  };

  const handleCreateProject = async (format: ProjectFormat) => {
    if (openingProjectRef.current || newProjectName === null) return;
    const name = newProjectName.trim();
    const problem = projectNameError(name);
    if (problem) {
      setCreationError(ui(problem));
      return;
    }
    openingProjectRef.current = true;
    setOpeningProjectId('create');
    setCreationError(null);
    try {
      const created = await createProjectInFolder(name, ui, format);
      if (!created) return;
      await activateSession(created);
      setNewProjectName(null);
      void refreshProjects();
    } catch (cause) {
      setCreationError(errorMessage(cause, ui('projectFileFailed')));
    } finally {
      openingProjectRef.current = false;
      setOpeningProjectId(null);
    }
  };

  const startNewProject = () => {
    prepareEditor();
    setCreationError(null);
    setNewProjectName('');
  };
  const browseFromShortcut = useEffectEvent(handleBrowseForProject);
  useEffect(() => {
    if ((view !== 'welcome' && view !== 'projects' && view !== 'derush') || homeTool || showRecoveryDialog || newProjectName !== null || openingProjectId !== null) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open],[aria-modal="true"]')) return;
      if (resolveEditorCommand(event) === 'palette' && (event.ctrlKey || event.metaKey ||
        !(event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable=true]')))) {
        event.preventDefault();
        if (!event.repeat) setHomeTool('palette');
        return;
      }
      if (view === 'derush' || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key === 'f' && view === 'projects') {
        event.preventDefault();
        filterInput.current?.select();
      } else if (key === 'n' || key === 'o') {
        event.preventDefault();
        if (event.repeat || openingProjectRef.current) return;
        if (key === 'n') startNewProject();
        else void browseFromShortcut();
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [view, homeTool, showRecoveryDialog, newProjectName, openingProjectId]);

  const openHomeSettings = () => {
    setSettingsReturnView(view === 'projects' || view === 'derush' ? view : 'welcome');
    setInitialSettingsSection(undefined);
    setView('settings');
  };
  const homeCommands = (): Command[] => {
    const group = t('home');
    const actions: Command[] = [
      { group, label: t('create'), shortcut: view === 'derush' ? undefined : t('shortcutNew'), onSelect: startNewProject },
      { group, label: t('openProject'), shortcut: view === 'derush' ? undefined : t('shortcutOpen'), onSelect: () => void handleBrowseForProject() },
      { group, label: t('demo'), terms: t('demoHint'), onSelect: () => void handleOpenProject(null, 'demo') },
      { group, label: t('recent'), onSelect: () => { setProjectFilter(''); setView('projects'); } },
      { group, label: t('settings'), terms: 'moteurs engines paramètres', onSelect: openHomeSettings },
      { group, label: ui('activityTitle'), terms: 'historique history', onSelect: () => setHomeTool('activity') },
    ];
    if (view !== 'derush') actions.push({ group, label: t('openDerush'), terms: 'plans scènes shots', onSelect: () => setView('derush') });
    if (view !== 'welcome') actions.push({ group, label: t('home'), onSelect: () => setView('welcome') });
    return actions.concat(recentProjects.slice(0, 30).map(p => ({
      group: t('recent'), label: p.name, detail: readablePath(p.path), onSelect: () => void handleOpenProject(p.path, p.path),
    })));
  };
  const homeTools = view !== 'editor' && view !== 'settings' && view !== 'setup' && <div className="home-tools">
    <button type="button" className="command-search" aria-label={ui('findCommand')} title={ui('findCommand')}
      disabled={openingProjectId !== null} aria-keyshortcuts={ariaShortcut('palette')} onClick={() => setHomeTool('palette')}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="10" cy="10" r="6.8"/><path d="m15 15 6 6"/></svg>
      <kbd>{editorShortcuts(locale).find(s => s.id === 'palette')?.keys}</kbd>
    </button>
    <Suspense fallback={null}><HomeActivityButton onOpen={() => setHomeTool('activity')} /></Suspense>
  </div>;

  const renderView = () => {
  if (view === 'setup') return <Suspense fallback={<WorkspaceLoading label={t('setupLoading')} />}>
    <InitialSetup onFinish={() => setView('welcome')} />
  </Suspense>;

  if (view === 'editor' && EditorScreen) {
    return <EditorScreen
        project={currentProject}
        session={activeSession}
        mediaDependencies={mediaDependencies}
        onProjectChanged={setCurrentProject}
        onProjectOpened={activateSession}
        onSaved={refreshProjects}
        recoveryId={activeRecoveryId}
        recoveryCapturedAt={activeRecoveryId ? recoveries.find((copy) => copy.recovery_id === activeRecoveryId)?.captured_at : undefined}
        recovered={activeRecoveryId !== null}
        recoveredSourceChanged={recoveredSourceChanged}
        onRecoveryResolved={() => {
          setActiveRecoveryId(null);
          void refreshRecoveries();
        }}
        onBack={closeEditor}
        onDerushHost={setEditorDerushHost}
        derushInsert={derushInsert}
        derushCutsSettings={editorCutsSettings}
      />;
  }

  if (view === 'settings') {
    return <Suspense fallback={<WorkspaceLoading label={t('settingsLoading')} />}>
      <SettingsScreen initialSection={initialSettingsSection}
        mediaDependencies={mediaDependencies} onBack={() => setView(settingsReturnView)} />
    </Suspense>;
  }

  if (view === 'derush') {
    return <div className="app home-screen derush-standalone">
      <header className="home-topbar">
        <button type="button" className="home-back-button" onClick={() => setView('welcome')}>
          <span aria-hidden="true">←</span> {t('home')}
        </button>
        <strong>{t('openDerush')}</strong>
        {homeTools}
      </header>
      <Suspense fallback={null}><AnalysisTaskIndicator shotsOpen /></Suspense>
      <div className="derush-standalone-host" ref={setStandaloneDerushHost} />
    </div>;
  }

  if (view === 'welcome') {
    const lastProject = recentProjects[0];
    return (
      <div className="app welcome-screen">
        <header className="welcome-topbar">
          <div className="welcome-brand">
            <img className="welcome-brand-mark" src={amvMascotLogo} alt="" />
            <span>AMV STUDIO AI</span>
          </div>
          <div className="home-tools"><span className="welcome-signature">MADE BY YUMERUW</span>{homeTools}</div>
        </header>
        <main
          className="welcome-main"
          style={{ '--welcome-artwork': `url("${welcomeArtwork}")` } as CSSProperties}
        >
          <h1>{t('welcomeTitle')}</h1>
          <p>{t('welcomeDescription')}</p>
          <div className="welcome-actions">
            <button
              type="button"
              className="welcome-launch"
              onClick={startNewProject}
              aria-keyshortcuts="Control+N"
              disabled={openingProjectId !== null}
            >
              <span aria-hidden="true">＋</span> {t('create')} <kbd>{t('shortcutNew')}</kbd>
            </button>
            <button type="button" className="welcome-open" aria-keyshortcuts="Control+O"
              onClick={() => void handleBrowseForProject()} disabled={openingProjectId !== null}>
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 19V5h7l2 3h8v3M3 19l3-8h16l-3 8Z" /></svg>
              {t(openingProjectId === 'file-picker' ? 'opening' : 'openProject')} <kbd>{t('shortcutOpen')}</kbd>
            </button>
          </div>
          <div className="welcome-history">
            {lastProject && (
            <button
              type="button"
              className="welcome-resume"
              onClick={() => void handleOpenProject(lastProject.path, lastProject.path)}
              disabled={loading || openingProjectId !== null}
              aria-busy={openingProjectId === lastProject.path}
              title={readablePath(lastProject.path)}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M7 4v16l13-8Z" /></svg>
              <span>{t(openingProjectId === lastProject.path ? 'opening' : 'resume')}
                <strong>{lastProject.name}</strong></span>
            </button>
            )}
            <button
              type="button"
              className="welcome-recent"
              disabled={openingProjectId !== null}
              onClick={() => { setProjectFilter(''); setView('projects'); }}
            >
              <svg className="welcome-recent-icon" viewBox="0 0 24 24" aria-hidden="true">
                <rect x="3.5" y="4" width="17" height="16" rx="2" />
                <path d="M8 4v16M16 4v16M3.5 9h4.5m8 0h4.5M3.5 15h4.5m8 0h4.5" />
              </svg>
              <span>{t('recent')}</span>
            </button>
          </div>
          <MediaDependencyControls status={mediaDependencies} onlyIfNeeded />
          <AppUpdateNotice open={() => openUpdateSettings('welcome')} />
          {openError && <div className="welcome-error" role="alert"><OperationErrorContent error={openError} fallback={t('openError')} /></div>}
          {listError && <div className="welcome-error" role="alert"><OperationErrorContent error={listError} fallback={t('loadError')} /></div>}
          <nav className="welcome-secondary" aria-label={t('actions')}>
            <button type="button" disabled={openingProjectId !== null} onClick={() => setView('derush')}>
              <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 4v16M17 4v16M2 9h5m10 0h5M2 15h5m10 0h5" /></svg>
              {t('openDerush')}
            </button>
            <button type="button" className="welcome-demo" title={t('demoHint')}
              disabled={openingProjectId !== null} aria-busy={openingProjectId === 'demo'}
              onClick={() => void handleOpenProject(null, 'demo')}>
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 9h18v11H3zM3 9l-1-4 18-3 1 4zM7 4l3 3m4-4 3 3M10 12l5 2.5-5 2.5z" /></svg>
              {t(openingProjectId === 'demo' ? 'demoOpening' : 'demo')}
            </button>
            {recoveries.length > 0 && (
              <button type="button" onClick={() => setShowRecoveryDialog(true)}>
                <span aria-hidden="true">↻</span> {count('recoveryOne', 'recoveryOther', recoveries.length)}
              </button>
            )}
            <button
              type="button"
              disabled={openingProjectId !== null}
              onClick={() => {
                setSettingsReturnView('welcome');
                setInitialSettingsSection(undefined);
                setView('settings');
              }}
            >
              <span aria-hidden="true">⚙</span> {t('settings')}
            </button>
          </nav>
          <div className="welcome-loading" aria-live="polite">
            {openingProjectId === lastProject?.path ? t('editorLoading') : loading && t('refreshRecent')}
          </div>
          {recoveryWarnings.map((warning, index) => <div key={index} className="recovery-warning" role="status"><OperationErrorContent error={warning} fallback={t('recoveryCheckError')} /></div>)}
          {recoveryError && <div className="recovery-warning" role="alert"><OperationErrorContent error={recoveryError} fallback={t('recoveryRestoreError')} /></div>}
        </main>
        {showRecoveryDialog && <RecoveryDialog
          recoveries={recoveries}
          warnings={recoveryWarnings}
          error={recoveryError}
          busyId={restoringRecoveryId}
          onRestore={(id) => void handleRestoreRecovery(id)}
          onIgnore={(item) => void handleIgnoreRecovery(item)}
          onLater={() => setShowRecoveryDialog(false)}
        />}
      </div>
    );
  }

  return (
    <div className="app home-screen">
      <header className="home-topbar">
        <button type="button" className="home-back-button" onClick={() => setView('welcome')}>
          <span aria-hidden="true">←</span> {t('home')}
        </button>
        <div className="home-brand">
          <img className="home-brand-mark" src={amvMascotLogo} alt="" />
          <span>AMV STUDIO AI</span>
        </div>
        <div className="home-tools"><span className="home-topbar-label">MADE BY YUMERUW</span>{homeTools}</div>
        {derushSession && <Suspense fallback={null}><AnalysisTaskIndicator onNavigate={() => setView('derush')} /></Suspense>}
      </header>

      <main className="home-main">
        <AppUpdateNotice open={() => openUpdateSettings('projects')} />
        <section className="home-welcome">
          <div>
            <h1>{t('recent')}</h1>
            <p>{t('recentHint')}</p>
          </div>
          <div className="home-primary-actions">
            {recoveries.length > 0 && <button type="button" className="home-open-button"
              onClick={() => setShowRecoveryDialog(true)}>{count('recoveryOne', 'recoveryOther', recoveries.length)}</button>}
            <button
              type="button"
              className="home-create-button"
              onClick={startNewProject}
              disabled={openingProjectId !== null}
            >
              <span aria-hidden="true">＋</span> {t('create')}
            </button>
            <button
              type="button"
              className="home-open-button"
              onClick={() => void handleBrowseForProject()}
              disabled={openingProjectId !== null}
            >
              {t(openingProjectId === 'file-picker' ? 'opening' : 'openProject')}
            </button>
          </div>
        </section>

        <section className="home-recent-section" aria-labelledby="recent-projects-title">
          <div className="home-section-heading">
            <h2 id="recent-projects-title">{t('projectList')}</h2>
            {recentProjects.length > 0 && <input ref={filterInput} type="search" className="project-filter"
              placeholder={t('filterProjects')} aria-label={t('filterProjects')} aria-keyshortcuts="Control+F"
              value={projectFilter} onChange={(event) => setProjectFilter(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && filteredProjects.length === 1) {
                  const path = filteredProjects[0]!.path;
                  void handleOpenProject(path, path);
                }
              }} />}
            <span className="home-project-count" aria-live="polite">{count('projectOne', 'projectOther', filteredProjects.length)}</span>
          </div>
          {listError && <div className="home-error" role="alert"><OperationErrorContent error={listError} fallback={t('loadError')} /></div>}
          {openError && <div className="home-error" role="alert"><OperationErrorContent error={openError} fallback={t('openError')} /></div>}
          {recentActionError && <div className="home-error" role="alert"><OperationErrorContent error={recentActionError} fallback={t('unknownError')} /></div>}
          {loading ? (
            <div className="home-empty-state">{t('loadingProjects')}</div>
          ) : recentProjects.length === 0 ? (
            <div className="home-empty-state">
              <span className="home-empty-icon" aria-hidden="true">▱</span>
              <strong>{t('noRecent')}</strong>
              <span>{t('emptyHint')}</span>
            </div>
          ) : !filteredProjects.length ? (
            <div className="home-empty-state">
              <span>{t('noMatches')}</span>
              <button type="button" className="home-open-button" onClick={() => {
                setProjectFilter('');
                filterInput.current?.focus();
              }}>{t('clearFilter')}</button>
            </div>
          ) : (
            <ul className="recent-project-list">
              {filteredProjects.map((project) => (
                <RecentProjectCard
                  key={project.path}
                  project={project}
                  opening={openingProjectId === project.path}
                  disabled={openingProjectId !== null}
                  onOpen={() => void handleOpenProject(project.path, project.path)}
                  onReveal={() => void handleRevealRecentProject(project.path)}
                  onRemove={() => void handleRemoveRecentProject(project)}
                  onTrash={() => void handleTrashRecentProject(project)}
                />
              ))}
            </ul>
          )}
        </section>

      </main>
      {showRecoveryDialog && <RecoveryDialog
        recoveries={recoveries}
        warnings={recoveryWarnings}
        error={recoveryError}
        busyId={restoringRecoveryId}
        onRestore={(id) => void handleRestoreRecovery(id)}
        onIgnore={(item) => void handleIgnoreRecovery(item)}
        onLater={() => setShowRecoveryDialog(false)}
      />}
    </div>
  );
  };
  return <>
    {renderView()}
    {homeTools && homeTool && <Suspense fallback={null}>
      {homeTool === 'palette'
        ? <HomePalette items={homeCommands()} placeholder={t('commandPrompt')} close={() => setHomeTool(undefined)} />
        : <HomeActivity close={() => setHomeTool(undefined)} settings={openHomeSettings} />}
    </Suspense>}
    {newProjectName !== null && <ProjectCreation name={newProjectName} busy={openingProjectId === 'create'}
      error={creationError} onName={setNewProjectName} onSubmit={handleCreateProject} onClose={() => setNewProjectName(null)} />}
    {view === 'welcome' && derushSession && <div className="home-analysis-status">
      <Suspense fallback={null}><AnalysisTaskIndicator onNavigate={() => setView('derush')} /></Suspense>
    </div>}
    <div hidden ref={derushParking} />
    {(derushSession || derushVisible) && createPortal(
      <Suspense fallback={derushVisible ? <p role="status">{t('openDerushLoading')}</p> : null}>
        {derushSession ? <DerushWorkspace enabled={derushVisible}
          sessionId={derushSession} mediaDependencies={mediaDependencies}
          projectSessionId={derushFromEditor ? activeSession?.session_id : undefined}
          projectPath={derushFromEditor ? activeSession?.path : undefined}
          media={derushFromEditor ? currentProject?.media ?? NO_MEDIA : NO_MEDIA}
          project={derushFromEditor ? currentProject ?? undefined : undefined}
          onInsert={derushFromEditor ? async (source, scene, following) => {
            if (!derushInsert.current) throw new Error(ui('destinationChanged'));
            await derushInsert.current(source, scene, following);
          } : undefined}
          onOpenCutsSettings={(section = 'cuts') => {
            if (derushFromEditor) editorCutsSettings.current?.(section);
            else {
              setSettingsReturnView('derush');
              setInitialSettingsSection(section);
              setView('settings');
            }
          }} /> : derushError
          ? <div role="alert"><OperationErrorContent error={derushError} fallback={t('openDerushFailed')} />
            <button type="button" onClick={() => void prepareDerush()}>{ui('retry')}</button></div>
          : <p role="status">{t('openDerushLoading')}</p>}
      </Suspense>, derushMount)}
  </>;
}

function RecoveryDialog({
  recoveries,
  warnings,
  error,
  busyId,
  onRestore,
  onIgnore,
  onLater,
}: {
  recoveries: ProjectRecoverySummary[];
  warnings: string[];
  error: string | null;
  busyId: string | null;
  onRestore: (id: string) => void;
  onIgnore: (recovery: ProjectRecoverySummary) => void;
  onLater: () => void;
}) {
  const { t, date } = useHomeMessages();
  const formatDate = (timestamp: number) => {
    const parsed = new Date(timestamp);
    return Number.isNaN(parsed.getTime()) ? t('noDate') : date(parsed);
  };
  return (
    <div className="recovery-dialog-backdrop">
      <section className="recovery-dialog" role="dialog" aria-modal="true" aria-labelledby="recovery-title">
        <span className="recovery-dialog-eyebrow">{t('automaticRecovery')}</span>
        <h2 id="recovery-title">{t('recoveryTitle')}</h2>
        <p className="recovery-dialog-intro">{t('recoveryIntro')}</p>
        {error && <div className="recovery-warning" role="alert"><OperationErrorContent error={error} fallback={t('recoveryRestoreError')} /></div>}
        {warnings.map((warning) => <div className="recovery-warning" key={warning} role="status"><OperationErrorContent error={warning} fallback={t('recoveryCheckError')} /></div>)}
        <div className="recovery-list">
          {recoveries.length === 0 ? <p>{t('noRecovery')}</p> : recoveries.map((item) => (
            <article className="recovery-item" key={item.recovery_id}>
              <div className="recovery-item-info">
                <strong>{item.project_name}</strong>
                <span>{t('capturedAt', { date: formatDate(item.captured_at) })}</span>
                <span>{item.last_saved_at ? t('savedAt', { date: formatDate(item.last_saved_at) }) : t('neverSaved')}</span>
                <span className={`recovery-source-state ${item.source_state}`}>
                  {t(item.source_state === 'unchanged' ? 'sourceUnchanged'
                    : item.source_state === 'changed' ? 'sourceChanged'
                      : item.source_state === 'missing' ? 'sourceMissing' : 'sourceFree')}
                </span>
              </div>
              <div className="recovery-item-actions">
                <button type="button" className="recovery-restore" onClick={() => onRestore(item.recovery_id)} disabled={busyId !== null}>
                  {t(busyId === item.recovery_id ? 'restoring' : 'restore')}
                </button>
                <button type="button" className="recovery-ignore" onClick={() => onIgnore(item)} disabled={busyId !== null}>{t('ignore')}</button>
              </div>
            </article>
          ))}
        </div>
        <button type="button" className="recovery-later" onClick={onLater} disabled={busyId !== null}>{t('later')}</button>
      </section>
    </div>
  );
}

export default App;
