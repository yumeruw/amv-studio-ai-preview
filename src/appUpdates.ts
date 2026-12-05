import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { useSyncExternalStore } from 'react';

const preferenceKey = 'amv.updates.automatic.v1';
type Package = 'nsis' | 'msi' | 'appimage' | 'deb';
interface UpdateStatus { installed: string; package: Package | null }
interface Offer { version: string; notes: string; notes_fr: string | null }
type Progress = { stage: 'downloading'; received: number; total: number | null } | { stage: 'verifying' };
type Phase = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'applying' | 'restarting' | 'saved';
interface Snapshot {
  phase: Phase;
  automatic: boolean;
  status?: UpdateStatus;
  offer?: Offer;
  progress?: Progress;
  error?: string;
  dismissNotice?: boolean;
  cancelling?: boolean;
  savedPath?: string;
}

function readAutomaticCheck() {
  try { return localStorage.getItem(preferenceKey) !== 'off'; }
  catch { return false; }
}

const listeners = new Set<() => void>();
let state: Snapshot = { phase: 'idle', automatic: readAutomaticCheck() };
let started = false;

function select(patch: Partial<Snapshot>) {
  state = { ...state, ...patch };
  listeners.forEach((listen) => listen());
}

function subscribe(listen: () => void) {
  listeners.add(listen);
  return () => listeners.delete(listen);
}

export const useAppUpdates = () => useSyncExternalStore(subscribe, () => state);

export function setAutomaticUpdateCheck(value: boolean) {
  try {
    localStorage.setItem(preferenceKey, value ? 'on' : 'off');
    select({ automatic: value, error: undefined });
  } catch {
    select({ error: 'update_preference' });
  }
}

export function initializeAppUpdates() {
  if (started || !isTauri()) return;
  started = true;
  void invoke<UpdateStatus>('app_update_status').then((status) => {
    select({ status });
    if (status.package && state.automatic) void checkAppUpdates(false);
  }, () => select({ error: 'update_failed' }));
}

const errorCode = (cause: unknown) => typeof cause === 'string' ? cause : 'update_failed';

export async function checkAppUpdates(manual = true) {
  if (!state.status?.package || ['checking', 'downloading', 'applying', 'restarting'].includes(state.phase)) return;
  select({ phase: 'checking', offer: undefined, savedPath: undefined, error: undefined, dismissNotice: false });
  try {
    const offer = await invoke<Offer | null>('check_app_update');
    select({ phase: offer ? 'available' : 'current', offer: offer ?? undefined });
  } catch (cause) {
    select({ phase: 'idle', error: manual ? errorCode(cause) : undefined });
  }
}

export async function downloadAppUpdate() {
  if (state.phase !== 'available') return;
  select({ phase: 'downloading', error: undefined, progress: undefined, cancelling: false });
  const channel = new Channel<Progress>();
  channel.onmessage = (progress) => {
    if (state.phase === 'downloading') select({ progress });
  };
  try {
    await invoke('download_app_update', { progress: channel });
    select({ phase: 'ready' });
  } catch (cause) {
    select({ phase: 'available', error: errorCode(cause) });
  } finally {
    select({ cancelling: false });
  }
}

export async function cancelAppUpdate() {
  if (state.phase !== 'downloading' || state.progress?.stage !== 'downloading' || state.cancelling) return;
  select({ cancelling: true });
  try { await invoke('cancel_app_update'); }
  catch (cause) { select({ cancelling: false, error: errorCode(cause) }); }
}

export function deferAppUpdate() {
  select({ dismissNotice: true });
}

export async function applyAppUpdate() {
  if (state.phase !== 'ready') return;
  select({ phase: 'applying', error: undefined });
  try {
    const savedPath = await invoke<string | null>('apply_app_update');
    select({ phase: savedPath ? 'saved' : 'restarting', savedPath: savedPath ?? undefined, dismissNotice: true });
  } catch (cause) {
    select({ phase: 'ready', error: errorCode(cause) });
  }
}
