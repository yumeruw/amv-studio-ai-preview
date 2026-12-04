export const coreSetupComponents = ['media', 'music', 'visual'] as const;
export const optionalSetupComponents = ['semantic', 'cuda', 'wdVit', 'wdEva', 'agentCpu', 'agentCuda'] as const;
const setupComponents = [...coreSetupComponents, ...optionalSetupComponents] as const;
export type SetupComponent = typeof setupComponents[number];
export type SetupProfile = 'essential' | 'recommended' | 'custom';
export type SetupChoice = { profile: SetupProfile; selected: SetupComponent[] };
type SetupRecord = SetupChoice & { pending: boolean; configured: boolean };
type SetupStorage = Pick<Storage, 'getItem' | 'setItem'>;
const key = 'amv.initial-setup.v1';

export function chooseProfile(profile: SetupProfile): SetupChoice {
  return { profile, selected: profile === 'essential' ? ['media'] : [...coreSetupComponents] };
}

export function changeSetupSelection(choice: SetupChoice, component: SetupComponent, selected: boolean): SetupChoice {
  const next = new Set(choice.selected);
  if (selected) next.add(component);
  else next.delete(component);
  next.add('media');
  if (component === 'cuda' && selected) next.add('semantic');
  if (component === 'semantic' && !selected) next.delete('cuda');
  if (component === 'agentCpu' && selected) next.delete('agentCuda');
  if (component === 'agentCuda' && selected) next.delete('agentCpu');
  return { profile: 'custom', selected: setupComponents.filter((id) => next.has(id)) };
}

export function readSetup(storage: () => Pick<SetupStorage, 'getItem'>): SetupRecord | null {
  try {
    const record = JSON.parse(storage().getItem(key) ?? 'null');
    if (!record || typeof record.pending !== 'boolean') return null;
    const configured = record.configured === true || !record.pending;
    if (record.profile === 'essential' || record.profile === 'recommended') {
      return { ...chooseProfile(record.profile), pending: record.pending, configured };
    }
    if (record.profile !== 'custom' || !Array.isArray(record.selected)) return null;
    let choice = chooseProfile('essential');
    for (const id of setupComponents) {
      if (record.selected.includes(id)) choice = changeSetupSelection(choice, id, true);
    }
    return { ...choice, profile: 'custom', pending: record.pending, configured };
  } catch { return null; }
}

export function saveSetup(storage: SetupStorage, choice: SetupChoice, pending: boolean, configured = !pending) {
  storage.setItem(key, JSON.stringify({ ...choice, pending, configured }));
}
