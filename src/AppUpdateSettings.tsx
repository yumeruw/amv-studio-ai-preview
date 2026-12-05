import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { getAnalysisTask, subscribeAnalysisTask } from './analysisTaskStatus';
import { getSettingsInstallTask, subscribeSettingsInstallTask } from './settingsInstallTask';
import {
  applyAppUpdate, cancelAppUpdate, checkAppUpdates, deferAppUpdate,
  downloadAppUpdate, setAutomaticUpdateCheck, useAppUpdates,
} from './appUpdates';
import { updateMessages } from './updateMessages';

export function AppUpdateNotice({ open }: { open: () => void }) {
  const { locale } = useLocale();
  const { t } = createLocalizer(locale, updateMessages);
  const { offer, dismissNotice, phase } = useAppUpdates();
  if (!offer || dismissNotice || phase === 'saved') return null;
  return <div className="app-update-notice">
    <span role="status">{t('notice', { version: offer.version })}</span>
    <button type="button" onClick={open}>{t('view')}</button>
    <button type="button" onClick={deferAppUpdate}>{t('later')}</button>
  </div>;
}

export default function AppUpdateSettings({ editing, onBack }: { editing: boolean; onBack: () => void }) {
  const { locale } = useLocale();
  const { t, bytes } = createLocalizer(locale, updateMessages);
  const state = useAppUpdates();
  const analysis = useSyncExternalStore(subscribeAnalysisTask, getAnalysisTask);
  const setup = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallTask);
  const confirmation = useRef<HTMLDialogElement>(null);
  const { offer, phase, progress, status } = state;
  const manual = status?.package === 'deb';
  const applying = phase === 'applying' || phase === 'restarting';
  const installBlock = editing ? 'update_project_open' : analysis || setup ? 'update_busy' : undefined;
  const notes = locale === 'fr' ? offer?.notes_fr || offer?.notes : offer?.notes;
  const aptCommand = offer && `sudo apt install ./amv-studio-ai_${offer.version}_amd64.deb`;
  const error = state.error && Object.prototype.hasOwnProperty.call(updateMessages, state.error)
    ? state.error as keyof typeof updateMessages : 'update_failed';
  const downloading = progress?.stage === 'downloading' ? progress : undefined;

  useEffect(() => {
    if (phase === 'ready' && state.error) confirmation.current?.close();
  }, [phase, state.error]);

  return <section className="settings-card app-update-settings">
    <dl>
      {status && <div><dt>{t('installed')}</dt><dd>{status.installed}</dd></div>}
      {offer && <div><dt>{t('available')}</dt><dd>{offer.version}</dd></div>}
    </dl>
    {status?.package && <div className="app-update-actions">
      <label>
        <input type="checkbox" checked={state.automatic} onChange={(event) => setAutomaticUpdateCheck(event.currentTarget.checked)} />
        {t('automatic')}
      </label>
      <button type="button" disabled={phase === 'checking' || phase === 'downloading' || applying}
        onClick={() => void checkAppUpdates()}>{t('check')}</button>
    </div>}
    {status && !status.package && <p role="status">{t('unavailable')}</p>}
    {phase === 'checking' && <p role="status">{t('checking')}</p>}
    {phase === 'current' && <p role="status">{t('current')}</p>}
    {offer && <>
      <h2>{t('notes')}</h2>
      <p className="app-update-notes">{notes?.trim() || t('notesMissing')}</p>
      {manual && <p>{t('debHelp')}</p>}
      {phase === 'downloading' && <>
        <p role="status">{t(state.cancelling ? 'cancelling' : progress?.stage === 'verifying' ? 'verifying' : 'downloading')}</p>
        {progress?.stage !== 'verifying' && <div className="app-update-progress">
          <progress aria-label={t('downloading')}
            value={downloading?.total ? Math.min(downloading.received, downloading.total) : undefined}
            max={downloading?.total || undefined} />
          {downloading?.total ? <span>{t('downloaded', { received: bytes(downloading.received), total: bytes(downloading.total) })}</span>
            : downloading && downloading.received > 0 && <span>{bytes(downloading.received)}</span>}
        </div>}
      </>}
      {phase === 'ready' && <p role="status">{t('verified')}</p>}
      {phase === 'ready' && !manual && installBlock && <p>{t(installBlock)}</p>}
      {manual && applying && <p role="status">{t('saving')}</p>}
      {phase === 'saved' && state.savedPath && <div role="status">
        <p>{t('debSaved', { path: state.savedPath })}</p>
        <p>{t('debCommand')}</p>
        <code>{aptCommand}</code>
      </div>}
      <div className="app-update-actions">
        {phase === 'available' && <button type="button" onClick={() => void downloadAppUpdate()}>{t('download')}</button>}
        {phase === 'downloading' && <button type="button" disabled={!downloading || state.cancelling}
          onClick={() => void cancelAppUpdate()}>{t('cancel')}</button>}
        {phase === 'ready' && <button type="button" disabled={!manual && Boolean(installBlock)} onClick={() => {
          if (manual) void applyAppUpdate();
          else confirmation.current?.showModal();
        }}>{t(manual ? 'save' : 'install')}</button>}
        {!applying && <button type="button" onClick={() => { deferAppUpdate(); onBack(); }}>{t('later')}</button>}
      </div>
      {!manual && <dialog ref={confirmation} className="settings-card app-update-dialog" aria-labelledby="update-confirm-title"
        onCancel={(event) => { if (applying) event.preventDefault(); }}>
        <h2 id="update-confirm-title">{t('confirmTitle', { version: offer.version })}</h2>
        <p>{t('confirmText')}</p>
        {installBlock && !applying && <p>{t(installBlock)}</p>}
        {applying ? <p role="status">{t(phase === 'restarting' ? 'restarting' : 'applying')}</p>
          : <div className="app-update-actions">
            <button type="button" autoFocus onClick={() => confirmation.current?.close()}>{t('cancel')}</button>
            <button type="button" disabled={Boolean(installBlock)} onClick={() => void applyAppUpdate()}>{t('install')}</button>
          </div>}
      </dialog>}
    </>}
    {state.error && <p role={error === 'update_cancelled' ? 'status' : 'alert'}>{t(error)}</p>}
  </section>;
}
