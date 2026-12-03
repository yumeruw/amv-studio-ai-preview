import { createLocalizer, type Locale, type MessageCatalog } from './localization.js';

const shortcutCategories = {
  project: ["Projet", "Project"],
  playback: ["Lecture", "Playback"],
  navigation: ["Navigation", "Navigation"],
  editing: ["Montage", "Editing"],
  timeline: ["Timeline", "Timeline"],
} satisfies MessageCatalog;

export interface EditorShortcutEntry {
  category: string;
  command: string;
  keys: string;
}

// Keep this list aligned with the keyboard handlers in the editor and timeline.
const shortcuts = [
  { category: 'project', command: ["Enregistrer le projet", "Save project"], keys: ["Ctrl + S", "Ctrl + S"] },
  { category: 'playback', command: ["Lecture / pause", "Play / pause"], keys: ["Espace / K", "Space / K"] },
  { category: 'navigation', command: ["Image précédente (maintenir : déplacement accéléré)", "Previous frame (hold to move faster)"], keys: ["←", "←"] },
  { category: 'navigation', command: ["Image suivante (maintenir : déplacement accéléré)", "Next frame (hold to move faster)"], keys: ["→", "→"] },
  { category: 'navigation', command: ["Reculer de 5 secondes", "Back 5 seconds"], keys: ["Maj + ← / J", "Shift + ← / J"] },
  { category: 'navigation', command: ["Avancer de 5 secondes", "Forward 5 seconds"], keys: ["Maj + → / L", "Shift + → / L"] },
  { category: 'navigation', command: ["Annuler le geste actif / fermer un menu", "Cancel the current gesture or close a menu"], keys: ["Échap", "Esc"] },
  { category: 'editing', command: ["Annuler", "Undo"], keys: ["Ctrl + Z", "Ctrl + Z"] },
  { category: 'editing', command: ["Rétablir", "Redo"], keys: ["Ctrl + Y / Ctrl + Maj + Z", "Ctrl + Y / Ctrl + Shift + Z"] },
  { category: 'editing', command: ["Couper les clips sélectionnés", "Cut selected clips"], keys: ["Ctrl + X", "Ctrl + X"] },
  { category: 'editing', command: ["Copier les clips sélectionnés", "Copy selected clips"], keys: ["Ctrl + C", "Ctrl + C"] },
  { category: 'editing', command: ["Coller à la tête de lecture", "Paste at playhead"], keys: ["Ctrl + V", "Ctrl + V"] },
  { category: 'editing', command: ["Dupliquer les clips sélectionnés", "Duplicate selected clips"], keys: ["Ctrl + D", "Ctrl + D"] },
  { category: 'editing', command: ["Sélectionner tous les clips", "Select all clips"], keys: ["Ctrl + A", "Ctrl + A"] },
  { category: 'editing', command: ["Supprimer les clips sélectionnés", "Delete selected clips"], keys: ["Suppr / Retour arrière", "Delete / Backspace"] },
  { category: 'timeline', command: ["Découper à la tête de lecture", "Split at playhead"], keys: ["Ctrl + B", "Ctrl + B"] },
  { category: 'timeline', command: ["Basculer le mode Échanger", "Toggle swap mode"], keys: ["E", "E"] },
  { category: 'timeline', command: ["Outil lame", "Blade tool"], keys: ["B", "B"] },
  { category: 'timeline', command: ["Outil de sélection", "Selection tool"], keys: ["V", "V"] },
] as const;

export function editorShortcuts(locale: Locale = 'fr'): EditorShortcutEntry[] {
  const { t } = createLocalizer(locale, shortcutCategories);
  const index = locale === 'fr' ? 0 : 1;
  return shortcuts.map(({ category, command, keys }) => ({ category: t(category), command: command[index], keys: keys[index] }));
}

export const EDITOR_SHORTCUTS: readonly EditorShortcutEntry[] = editorShortcuts();

export function filterEditorShortcuts(query: string, locale: Locale = 'fr'): EditorShortcutEntry[] {
  const localized = editorShortcuts(locale);
  const normalized = query.trim().toLocaleLowerCase(locale);
  return localized.filter(({ category, command, keys }) =>
    `${category} ${command} ${keys}`.toLocaleLowerCase(locale).includes(normalized));
}

export const resolveEditorProjectShortcut = (input: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}): 'save' | null => {
  const key = input.key.toLowerCase();
  return (input.ctrlKey || input.metaKey) && !input.shiftKey && !input.altKey && key === 's'
    ? 'save'
    : null;
};
