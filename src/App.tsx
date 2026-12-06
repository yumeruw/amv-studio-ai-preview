import './App.css';
import InitialSetup from './InitialSetup';
import { readSetup } from './setupPreferences';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties, FormEvent } from 'react';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import SettingsScreen from './SettingsScreen';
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
import type { ShotRange } from './AnalysisWorkspace';
import {
  closeProjectSession,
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

const EditorScreen = lazy(() => import('./EditorScreen'));
const DerushWorkspace = lazy(() => import('./AnalysisWorkspace').then(({ DerushWorkspace }) => ({ default: DerushWorkspace })));
const AnalysisTaskIndicator = lazy(() => import('./AnalysisWorkspace').then(({ AnalysisTaskIndicator }) => ({ default: AnalysisTaskIndicator })));
const NO_MEDIA: ProjectDocument['media'] = [];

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
          <span className="recent-project-path" title={project.path}>{project.path}</span>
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
  const [settingsReturnView, setSettingsReturnView] = useState<'welcome' | 'projects' | 'derush'>('welcome');
  const [initialSettingsSection, setInitialSettingsSection] = useState<'updates' | 'cuts'>();
  const [newProjectName, setNewProjectName] = useState<string | null>(null);
  const [creationError, setCreationError] = useState<string | null>(null);
  const [currentProject, setCurrentProject] = useState<ProjectDocument | null>(null);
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
  const derushInsert = useRef<((source: string, scene: ShotRange) => Promise<void>) | null>(null);
  const editorCutsSettings = useRef<(() => void) | null>(null);
  const derushFromEditor = view === 'editor' && editorDerushHost !== null;
  const derushVisible = view === 'derush' || derushFromEditor;
  const [recentProjects, setRecentProjects] = useState<ProjectSummary[]>([]);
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
    void refreshProjects();
    void refreshRecoveries(true);
  }, [setupRequired, refreshProjects, refreshRecoveries]);

  const handleRestoreRecovery = async (recoveryId: string) => {
    if (openingProjectRef.current) return;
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
    const confirmed = window.confirm(t('confirmDiscard', { name: recovery.project_name }));
    if (!confirmed) return;
    setRecoveryError(null);
    try {
      await discardProjectRecovery(recovery.recovery_id);
      setRecoveries((items) => items.filter((item) => item.recovery_id !== recovery.recovery_id));
    } catch (cause) {
      setRecoveryError(errorMessage(cause, t('recoveryDiscardError')));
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

  const handleOpenProject = async (path: string, operationId: string) => {
    if (openingProjectRef.current) return;

    openingProjectRef.current = true;
    setOpeningProjectId(operationId);
    setOpenError(null);
    try {
      await activateSession(await openProjectAtPath(path, locale));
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

  const handleCreateProject = async (event: FormEvent) => {
    event.preventDefault();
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
      const created = await createProjectInFolder(name, ui);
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

  const renderView = () => {
  if (view === 'setup') return <InitialSetup onFinish={() => setView('welcome')} />;

  if (view === 'editor') {
    return <Suspense fallback={<div className="app home-screen">
      <header className="home-topbar">
        <button type="button" className="home-back-button" onClick={() => {
          void closeEditor().catch((cause) => setOpenError(errorMessage(cause, t('closeBusy'))));
        }}>
          <span aria-hidden="true">←</span> {t('home')}
        </button>
      </header>
      <main className="home-main">
        <p role="status">{t('editorLoading')}</p>
        {openError && <div className="welcome-error" role="alert"><OperationErrorContent error={openError} fallback={t('openError')} /></div>}
      </main>
    </div>}>
      <EditorScreen
        project={currentProject}
        session={activeSession}
        mediaDependencies={mediaDependencies}
        onProjectChanged={setCurrentProject}
        onProjectOpened={activateSession}
        onSaved={refreshProjects}
        recoveryId={activeRecoveryId}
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
      />
    </Suspense>;
  }

  if (view === 'settings') {
    return <SettingsScreen initialSection={initialSettingsSection}
      mediaDependencies={mediaDependencies} onBack={() => setView(settingsReturnView)} />;
  }

  if (view === 'derush') {
    return <div className="app home-screen derush-standalone">
      <header className="home-topbar">
        <button type="button" className="home-back-button" onClick={() => setView('welcome')}>
          <span aria-hidden="true">←</span> {t('home')}
        </button>
        <strong>{t('openDerush')}</strong>
        <Suspense fallback={null}><AnalysisTaskIndicator /></Suspense>
      </header>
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
          <span className="welcome-signature">MADE BY YUMERUW</span>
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
              onClick={() => setView('projects')}
              disabled={openingProjectId !== null}
            >
              {t('startEditing')} <span aria-hidden="true">→</span>
            </button>
            <button
              type="button"
              className="welcome-resume"
              onClick={() => lastProject && void handleOpenProject(lastProject.path, lastProject.path)}
              disabled={!lastProject || loading || openingProjectId !== null}
              aria-busy={openingProjectId === lastProject?.path}
            >
              {t(openingProjectId === lastProject?.path ? 'opening' : 'resume')}
              {lastProject && <small>{lastProject.name}</small>}
              {!lastProject && !loading && <small>{t('noRecent')}</small>}
            </button>
            <button
              type="button"
              className="welcome-recent"
              onClick={() => setView('projects')}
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
            <button type="button" onClick={() => setView('derush')}>{t('openDerush')}</button>
            {recoveries.length > 0 && (
              <button type="button" onClick={() => setShowRecoveryDialog(true)}>
                <span aria-hidden="true">↻</span> {count('recoveryOne', 'recoveryOther', recoveries.length)}
              </button>
            )}
            <button
              type="button"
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
            {loading && t('refreshRecent')}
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
        <span className="home-topbar-label">MADE BY YUMERUW</span>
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
              onClick={() => { setCreationError(null); setNewProjectName(''); }}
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
            <span className="home-project-count">{count('projectOne', 'projectOther', recentProjects.length)}</span>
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
          ) : (
            <ul className="recent-project-list">
              {recentProjects.map((project) => (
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
      {newProjectName !== null && <ProjectCreation name={newProjectName} busy={openingProjectId === 'create'}
        error={creationError} onName={setNewProjectName} onSubmit={handleCreateProject} onClose={() => setNewProjectName(null)} />}
    </div>
  );
  };
  return <>
    {renderView()}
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
          onInsert={derushFromEditor ? async (source, scene) => {
            if (!derushInsert.current) throw new Error(ui('destinationChanged'));
            await derushInsert.current(source, scene);
          } : undefined}
          onOpenCutsSettings={() => {
            if (derushFromEditor) editorCutsSettings.current?.();
            else {
              setSettingsReturnView('derush');
              setInitialSettingsSection('cuts');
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
