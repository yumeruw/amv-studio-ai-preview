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
  [/^Un export est déjà en cours\./, 'alreadyExporting'],
  [/^mediaPreviewDenied$/, 'mediaPermission'],
  [/^Le fichier de sortie doit utiliser l’extension \.mp4\./, 'requireMp4Extension'],
  [/^Impossible d’accéder au dossier de destination\s*:|^Le dossier de destination est inaccessible\./, 'destinationUnavailable'],
  [/^La timeline ne contient aucun clip exportable\./, 'noExportableClips'],
  [/^Les encodeurs matériel et CPU refusent les réglages vidéo|^L’encodeur CPU refuse les réglages vidéo/, 'videoSettingsRejected'],
] as const;

// The MP4 renderer and the two interchange writers check the same source
// files but can report different diagnostics. Keep the affected file visible.
const sourceErrors = [
  [/^Média introuvable\. Reliez « (.+) » avant l’export\.$/, 'relinkMedia'],
  [/^Média inaccessible\. Vérifiez « (.+) »\.$/, 'relinkMedia'],
  [/^Le média « (.+) » (?:est manquant ou inaccessible|n’est pas un fichier lisible)\.$/, 'relinkMedia'],
  [/^Piste vidéo absente\. Vérifiez « (.+) »\.$/, 'missingVideo'],
  [/^Piste audio absente\. Vérifiez « (.+) »\.$/, 'missingAudio'],
  [/^« (.+) » ne contient pas d’audio exploitable\.$/, 'missingAudio'],
  [/^(?:Le clip dépasse la durée de|Un clip dépasse la durée disponible dans) « (.+) » \(/, 'sourceTooShort'],
  [/^Durée incompatible avec une timeline à l’image près pour « (.+) »\.$/, 'invalidClipDuration'],
] as const;

export function presentExportError(message: string, locale: Locale = 'fr', editable = false): ExportErrorPresentation {
  const { t } = createLocalizer(locale, exportMessages);
  const normalized = message.trim();
  const fallback = t(editable ? 'exchangeError' : 'exportError');
  if (!normalized || normalized === fallback) return { summary: fallback };
  if (exportMessages.pathFailed.some(text => text === normalized)) return { summary: t('pathFailed') };
  for (const [pattern, key] of sourceErrors) {
    const name = pattern.exec(normalized)?.[1];
    if (name) return { summary: t(key, { name }), details: normalized };
  }
  for (const [pattern, key] of validationErrors) {
    if (pattern.test(normalized)) {
      return { summary: t(key), ...(/\s:\s|\n/.test(normalized) ? { details: normalized } : {}) };
    }
  }
  if (editable) {
    const extension = /^Le fichier de sortie doit utiliser l’extension \.(xml|otio)\.$/i.exec(normalized)?.[1];
    if (extension) return { summary: t('exchangeExtension', { extension }) };
    const writeFailed = /^Impossible d’(?:écrire|enregistrer) la timeline/.test(normalized);
    return { summary: writeFailed ? t('exchangeWriteFailed') : fallback, details: normalized };
  }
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

  if (locale !== 'fr' || normalized.length > 240 || /\s:\s|\n|^Le MP4 exporté contient/.test(normalized)) {
    return {
      summary: t('exportError'),
      details: normalized,
    };
  }

  return { summary: normalized };
}
