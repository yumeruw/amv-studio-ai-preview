import { exportMessages } from './exportMessages.js';
import { createLocalizer, type Locale } from './localization.js';

export interface ExportErrorPresentation {
  summary: string;
  details?: string;
}

const AV1_DECODE_FAILURE = /failed to decode frame|corrupt frame detected|no sequence header/i;
const FFMPEG_PROCESS_FAILURE = /^(?:FFmpeg (?:a échoué(?:\s*:|\s*\()|est introuvable)|Impossible (?:de démarrer ou d’isoler|d’attendre|de lire la sortie de) FFmpeg|L’entrée de FFmpeg|Le suivi de FFmpeg)/i;
const validationErrors = [
  [/^Ce fichier existe déjà\./, 'existingTarget'],
  [/^Le fichier de sortie doit utiliser l’extension \.mp4\./, 'requireMp4Extension'],
  [/^Impossible d’accéder au dossier de destination\s*:|^Le dossier de destination est inaccessible\./, 'destinationUnavailable'],
  [/^La timeline ne contient aucun clip exportable\./, 'noExportableClips'],
  [/^Les encodeurs matériel et CPU refusent les réglages vidéo|^L’encodeur CPU refuse les réglages vidéo/, 'videoSettingsRejected'],
] as const;

export function presentExportError(message: string, locale: Locale = 'fr'): ExportErrorPresentation {
  const { t } = createLocalizer(locale, exportMessages);
  const normalized = message.trim();
  if (!normalized || normalized === t('exportError')) return { summary: t('exportError') };
  if (/seq_level_idx/i.test(normalized) || (/\b(?:av1|dav1d)\b/i.test(normalized) && AV1_DECODE_FAILURE.test(normalized))) {
    return {
      summary: t('av1Error'),
      details: normalized,
    };
  }

  if (FFMPEG_PROCESS_FAILURE.test(normalized)) {
    return {
      summary: t('encodingError'),
      details: normalized,
    };
  }

  for (const [pattern, key] of validationErrors) {
    if (pattern.test(normalized)) {
      return { summary: t(key), ...(/\s:\s|\n/.test(normalized) ? { details: normalized } : {}) };
    }
  }

  if (locale !== 'fr' || normalized.length > 240 || /\s:\s|\n|^Le MP4 exporté contient/.test(normalized)) {
    return {
      summary: t('exportError'),
      details: normalized,
    };
  }

  return { summary: normalized };
}
