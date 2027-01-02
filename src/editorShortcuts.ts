import { createLocalizer, type Locale, type MessageCatalog } from './localization.js';

const shortcutCategories = {
  project: ["Projet", "Project"],
  playback: ["Lecture", "Playback"],
  navigation: ["Navigation", "Navigation"],
  editing: ["Montage", "Editing"],
  timeline: ["Timeline", "Timeline"],
} satisfies MessageCatalog;

const shortcuts = [
  { category: 'project', command: ["Enregistrer le projet", "Save project"], id: 'save', defaults: 'Ctrl+s' },
  { category: 'playback', command: ["Lecture / pause", "Play / pause"], id: 'toggle-playback', defaults: 'Space k' },
  { category: 'navigation', command: ["Coupe précédente dans le montage", "Previous cut in the edit"], id: 'previous-cut', defaults: 'ArrowUp' },
  { category: 'navigation', command: ["Coupe suivante dans le montage", "Next cut in the edit"], id: 'next-cut', defaults: 'ArrowDown' },
  { category: 'navigation', command: ["Marqueur précédent", "Previous marker"], id: 'previous-marker', defaults: 'Shift+ArrowUp' },
  { category: 'navigation', command: ["Marqueur suivant", "Next marker"], id: 'next-marker', defaults: 'Shift+ArrowDown' },
  { category: 'navigation', command: ["Image précédente (maintenir pour accélérer)", "Previous frame (hold to move faster)"], id: 'previous-frame', defaults: 'ArrowLeft' },
  { category: 'navigation', command: ["Image suivante (maintenir pour accélérer)", "Next frame (hold to move faster)"], id: 'next-frame', defaults: 'ArrowRight' },
  { category: 'navigation', command: ["Reculer de 5 secondes", "Back 5 seconds"], id: 'seek-backward-5', defaults: 'Shift+ArrowLeft j' },
  { category: 'navigation', command: ["Avancer de 5 secondes", "Forward 5 seconds"], id: 'seek-forward-5', defaults: 'Shift+ArrowRight l' },
  { category: 'navigation', command: ["Annuler le geste actif / fermer un menu", "Cancel the current gesture or close a menu"], id: 'escape', defaults: 'Escape' },
  { category: 'editing', command: ["Annuler", "Undo"], id: 'undo', defaults: 'Ctrl+z' },
  { category: 'editing', command: ["Rétablir", "Redo"], id: 'redo', defaults: 'Ctrl+y Ctrl+Shift+z' },
  { category: 'editing', command: ["Couper les clips sélectionnés", "Cut selected clips"], id: 'cut', defaults: 'Ctrl+x' },
  { category: 'editing', command: ["Copier les clips sélectionnés", "Copy selected clips"], id: 'copy', defaults: 'Ctrl+c' },
  { category: 'editing', command: ["Coller à la tête de lecture", "Paste at playhead"], id: 'paste', defaults: 'Ctrl+v' },
  { category: 'editing', command: ["Dupliquer les clips sélectionnés", "Duplicate selected clips"], id: 'duplicate', defaults: 'Ctrl+d' },
  { category: 'editing', command: ["Sélectionner tous les clips", "Select all clips"], id: 'select-all', defaults: 'Ctrl+a' },
  { category: 'editing', command: ["Supprimer les clips sélectionnés", "Delete selected clips"], id: 'delete', defaults: 'Delete Backspace' },
  { category: 'timeline', command: ["Découper à la tête de lecture", "Split at playhead"], id: 'split', defaults: 'Ctrl+b' },
  { category: 'timeline', command: ["Basculer le mode Échanger", "Toggle swap mode"], id: 'exchange', defaults: 'e' },
  { category: 'timeline', command: ["Outil lame", "Blade tool"], id: 'blade', defaults: 'b' },
  { category: 'timeline', command: ["Outil de sélection", "Selection tool"], id: 'select', defaults: 'v' },
  { category: 'timeline', command: ["Ajouter ou modifier un marqueur", "Add or edit a marker"], id: 'marker', defaults: 'm' },
  { category: 'timeline', command: ["Caler les clips sur les temps de la musique", "Snap clips to music beats"], id: 'beats', defaults: 'Shift+b' },
  { category: 'timeline', command: ["Verrouiller ou déverrouiller la piste", "Lock or unlock track"], id: 'lock-track', defaults: 'Ctrl+Shift+l' },
  { category: 'editing', command: ["Supprimer et fermer l’espace", "Ripple delete"], id: 'ripple', defaults: 'Shift+Delete' },
  { category: 'playback', command: ["Aperçu plein écran", "Full screen preview"], id: 'fullscreen', defaults: 'f' },
  { category: 'project', command: ["Rechercher une commande", "Find a command"], id: 'palette', defaults: 'Ctrl+k' },
] as const;

export type EditorCommand = typeof shortcuts[number]['id'];
export type ShortcutOverrides = Partial<Record<EditorCommand, string>>;
type KeyInput = Pick<KeyboardEvent, 'key'> & Partial<Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey' | 'isComposing'>>;
const storageKey = 'amv.editor.shortcuts.v1';
export const shortcutSignature = (event: KeyInput): string => {
  const name = event.key === ' ' || event.key === 'Spacebar' ? 'Space' : event.key;
  if (event.isComposing || event.ctrlKey && (event.altKey || event.metaKey) || event.altKey && event.metaKey
    || !/^(?:[A-Za-z0-9]|Space|Arrow(?:Up|Down|Left|Right)|Delete|Backspace|Home|End|PageUp|PageDown|F[1-9]|F1[0-2]|Escape)$/.test(name)) return '';
  const key = name.length === 1 ? name.toLowerCase() : name;
  return (event.ctrlKey || event.metaKey ? 'Ctrl+' : '') + (event.altKey ? 'Alt+' : '') + (event.shiftKey ? 'Shift+' : '') + key;
};
const reserved = new Set(['Ctrl+r', 'Ctrl+Shift+r', 'Ctrl+Shift+i', 'Ctrl+w', 'Ctrl+t', 'Ctrl+p', 'Ctrl+f', 'Ctrl+n', 'Ctrl+o', 'Ctrl+Shift+Delete', 'Alt+F4', 'Alt+ArrowLeft', 'Alt+ArrowRight', 'F5', 'F11', 'F12']);
function validSignature(key: string) {
  return /^(?:(?:Ctrl|Alt)\+)?(?:Shift\+)?(?:[a-z0-9]|Space|Arrow(?:Up|Down|Left|Right)|Delete|Backspace|Home|End|PageUp|PageDown|F[1-9]|F1[0-2])$/.test(key) && !reserved.has(key);
}
function commandMap(custom: ShortcutOverrides) {
  const keys = new Map<string, EditorCommand>();
  for (const action of shortcuts) {
    for (const key of (custom[action.id] ?? action.defaults).split(' ')) {
      if (!key) continue;
      if (keys.has(key)) return null;
      keys.set(key, action.id);
    }
  }
  return keys;
}
export function readShortcuts(): ShortcutOverrides {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    const custom: ShortcutOverrides = {};
    for (const { id } of shortcuts) if (id !== 'escape' && typeof saved[id] === 'string' && validSignature(saved[id])) custom[id] = saved[id];
    // Older versions allowed these keys for any command. Preserve those bindings
    // instead of rejecting the entire custom keyboard layout on upgrade.
    for (const { id, defaults } of shortcuts) {
      if ((id === 'previous-marker' || id === 'next-marker') && custom[id] === undefined
        && Object.values(custom).includes(defaults)) custom[id] = '';
    }
    if (commandMap(custom)) return custom;
  } catch { /* Defaults also work when storage is disabled. */ }
  return {};
}
let overrides = readShortcuts();
let bindings = commandMap(overrides)!;
const subscribers = new Set<() => void>();
export function subscribeShortcuts(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
export const getShortcuts = () => overrides;
export const resolveEditorCommand = (input: KeyInput): EditorCommand | null => bindings.get(shortcutSignature(input)) ?? null;
export function bindShortcut(id?: EditorCommand, key?: string): 'invalid' | 'storage' | EditorCommand | undefined {
  if (id === 'escape' || (key !== undefined && !validSignature(key))) return 'invalid';
  const next: ShortcutOverrides = id ? { ...overrides } : {};
  if (id && key) next[id] = key;
  else if (id) delete next[id];
  const map = commandMap(next);
  if (!map) {
    const keys = key ?? shortcuts.find(s => s.id === id)?.defaults ?? '';
    return keys.split(' ').map(k => bindings.get(k)).find(owner => owner && owner !== id) ?? 'invalid';
  }
  let saved = true;
  try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { saved = false; }
  overrides = next;
  bindings = map;
  subscribers.forEach(fn => fn());
  return saved ? undefined : 'storage';
}

const keyNames: Record<string, [string, string]> = {
  ArrowUp: ['↑','↑'], ArrowDown: ['↓','↓'], ArrowLeft: ['←','←'], ArrowRight: ['→','→'],
  Space: ['Espace','Space'], Shift: ['Maj','Shift'], Delete: ['Suppr','Delete'], Backspace: ['Retour arrière','Backspace'], Escape: ['Échap','Esc'],
};
export function keyLabel(keys: string, locale: Locale) {
  return keys.split(' ').map(combo => combo.split('+').map(k => keyNames[k]?.[locale === 'fr' ? 0 : 1] ??
    (k.length === 1 ? k.toUpperCase() : k)).join(' + ')).join(' / ');
}
export interface EditorShortcutEntry { id: EditorCommand; category: string; command: string; keys: string }
export function editorShortcuts(locale: Locale = 'fr', custom = overrides): EditorShortcutEntry[] {
  const { t } = createLocalizer(locale, shortcutCategories);
  return shortcuts.map(({ id, category, command, defaults }) => ({
    id, category: t(category), command: command[locale === 'fr' ? 0 : 1], keys: keyLabel(custom[id] ?? defaults, locale) || '—',
  }));
}
export function ariaShortcut(id: EditorCommand) {
  return (overrides[id] ?? shortcuts.find(s => s.id === id)!.defaults).replace(/Ctrl\+/g, 'Control+').replace(/\b[a-z]\b/g, c => c.toUpperCase());
}
export const EDITOR_SHORTCUTS: readonly EditorShortcutEntry[] = editorShortcuts();
export const searchKey = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s*\+\s*/g,'+').trim();
export function filterEditorShortcuts(query: string, locale: Locale = 'fr'): EditorShortcutEntry[] {
  const normalized = searchKey(query);
  return editorShortcuts(locale).filter(({ category, command, keys }) =>
    searchKey(category + ' ' + command + ' ' + keys).includes(normalized));
}
export const resolveEditorProjectShortcut = (input: KeyInput) => resolveEditorCommand(input) === 'save' ? 'save' : null;
