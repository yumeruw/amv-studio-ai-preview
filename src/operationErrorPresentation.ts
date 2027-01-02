import { homeMessages } from './homeMessages.js';
import { studioMessages } from './studioMessages.js';
import { interfaceMessages } from './interfaceMessages.js';
import { createLocalizer, type Locale, type MessageCatalog } from './localization.js';

// Older timeline helpers and IPC commands return text. Match their messages
// at the presentation boundary and keep subprocess output for diagnostics.
export const operationMessages = {
  beatThisUnavailable: ['Installez Beat This! dans Paramètres → Analyse musicale, ou choisissez un autre moteur.', 'Install Beat This! in Settings → Music analysis, or choose another engine.'],
  beatThisModelInvalid: ['Un modèle Beat This! est incomplet ou modifié. Réparez Beat This! dans les paramètres.', 'A Beat This! model is incomplete or modified. Repair Beat This! in Settings.'],
  beatThisVerificationFailed: ['Beat This! n’a pas reconnu le rythme de test. Vérifiez les modèles.', 'Beat This! could not detect the test rhythm. Check the models.'],
  beatThisTooLong: ['Beat This! accepte les morceaux de 15 minutes maximum. Choisissez un autre moteur pour ce morceau.', 'Beat This! supports tracks up to 15 minutes. Choose another engine for this track.'],
  beatThisInvalidAudio: ['Le son décodé est vide ou incomplet. Vérifiez votre fichier.', 'The decoded audio is empty or incomplete. Check your file.'],
  transnetUnavailable: ['Cette version ne prend pas en charge TransNetV2. Choisissez un autre détecteur.', 'This version doesn’t support TransNetV2. Choose a different shot detector.'],
  transnetMissing: ['Installez ou réparez TransNetV2 dans Paramètres → Détection des plans. Vous pouvez aussi choisir FFmpeg.', 'Install or repair TransNetV2 in Settings → Shot detection. You can also choose FFmpeg.'],
  visualModuleMissing: ['Installez le module visuel dans Paramètres → Mouvement et intensité.', 'Install the visual module in Settings → Motion and intensity.'],
  torchCpuMissing: ['Installez PyTorch CPU dans Paramètres → Détection des plans pour utiliser le détecteur hybride.', 'Install PyTorch CPU in Settings → Shot detection to use the hybrid detector.'],
  visualAnalysisBusy: ['Une analyse ou une installation est en cours. Attendez la fin avant de réessayer.', 'An analysis or installation is running. Wait for it to finish and try again.'],
  sourceChanged: ['La vidéo ou ses coupes ont changé pendant l’analyse. Vérifiez le fichier, puis relancez l’analyse.', 'The video or its cuts changed during analysis. Check the file and run the analysis again.'],
  shotLibraryFull: ['La bibliothèque de plans est pleine. Dans le Dérushage, mettez les analyses inutilisées à la corbeille.', 'The shot library is full. In Shot review, move unused analyses to the trash.'],
  shotIndexTooLarge: ['Cette vidéo dépasse la taille maximale d’analyse. Essayez de l’analyser en plusieurs extraits.', 'The analysis for this video is too large. Try analyzing shorter excerpts.'],
  shotIndexWriteFailed: ['Impossible d’enregistrer l’analyse. Vérifiez l’espace disponible sur le disque.', 'Couldn’t save the analysis. Check your free disk space.'],
  shotIndexNeeded: ['Dans le Dérushage, cochez « Détecter les plans » et lancez l’analyse de cette vidéo.', 'In Shot review, select “Detect shots” and run the analysis for this video.'],
  motionTooLong: ['L’analyse du mouvement accepte les vidéos d’une heure maximum. Utilisez un extrait plus court ou décochez « Mouvement et intensité ».', 'Motion analysis supports videos up to one hour. Use a shorter excerpt or turn off “Motion and intensity”.'],
  siglipMissing: ['Installez SigLIP 2 dans Paramètres → Compréhension des images pour rechercher des plans par description.', 'Install SigLIP 2 in Settings → Image understanding to find shots by description.'],
  siglipTooManyShots: ['SigLIP 2 accepte jusqu’à 4 096 plans par vidéo. Essayez un extrait plus court.', 'SigLIP 2 supports up to 4,096 shots per video. Try a shorter excerpt.'],
  shotDescriptionLength: ['Décrivez le plan en 1 à 400 caractères.', 'Describe the shot in 1 to 400 characters.'],
  noVideoStream: ['Ce fichier ne contient aucune piste vidéo. Choisissez un autre fichier.', 'This file has no video track. Choose another file.'],
  mediaToolsUnavailable: ['FFmpeg et FFprobe sont indisponibles. Vérifiez les outils multimédias dans Paramètres.', 'FFmpeg and FFprobe are unavailable. Check Media tools in Settings.'],
  mediaStreamUnavailable: ['Le lecteur local n’a pas pu démarrer.', 'The local media player could not start.'],
  mediaInstallUnavailable: ['Installez FFmpeg depuis le gestionnaire de paquets de votre système.', 'Install FFmpeg through your system’s package manager.'],
  librosaUnavailable: ['Installez ou réparez Librosa, ou choisissez l’analyse intégrée.', 'Install or repair Librosa, or choose built-in analysis.'],
  saveProjectFirst: ['Enregistrez le projet pour utiliser cette fonction.', 'Save the project to use this feature.'],
  projectAlreadyExists: ["Ce chemin contient déjà un fichier projet. Choisissez un autre emplacement.","A project file already exists at this path. Choose another location."],
  projectSaveConflict: ["Le fichier projet a changé sur le disque. Utilisez « Enregistrer sous… » pour conserver vos modifications.","The project file changed on disk. Use Save as to keep your changes."],
  projectReadFailed: ["Impossible de lire le fichier projet.","Could not read the project file."],
  projectInvalid: ["Le fichier du projet est incomplet ou contient des données incohérentes. Essayez d’ouvrir une copie de sauvegarde.", "The project file is incomplete or contains conflicting data. Try opening a backup."],
  legacyProjectInvalid: ["La conversion de cet ancien projet risquerait de faire perdre des données. Le fichier est resté intact. Essayez d’ouvrir une copie de sauvegarde.", "Converting this older project could cause data loss. The file is unchanged. Try opening a backup."],
  projectVersionUnsupported: ["Cette version du format de projet n’est pas prise en charge.","This project file format version is unsupported."],
  projectSettingsUnsupported: ["La résolution ou la cadence de ce projet n’est pas prise en charge.","This project’s resolution or frame rate is unsupported."],
  sessionUnavailable: ["La session du projet n’est plus disponible. Rouvrez le projet.","The project session is unavailable. Reopen the project."],
  recoveryMissing: ["La copie de récupération n’existe plus.","The recovery copy no longer exists."],
  recoveryStorageFull: ["L’espace de récupération est plein. Examinez ou supprimez une ancienne copie.","Recovery storage is full. Review or delete an older copy."],
  recoveryTooLarge: ["Cette copie de récupération dépasse la taille maximale.","This recovery copy exceeds the maximum size."],
  recoveryInvalid: ["La copie de récupération est illisible ou incompatible.","The recovery copy is unreadable or incompatible."],
  recoveryStorageUnavailable: ["L’espace de récupération est inaccessible.","Recovery storage is inaccessible."],
  wavTruncated: ["Ce WAV est incomplet. Essayez une nouvelle copie du fichier ou récupérez l’audio disponible.","This WAV file is incomplete. Try a fresh copy or recover the available audio."],
  mediaConsentUnavailable: ["Impossible d’ouvrir la demande d’accès aux vidéos. Relancez l’action pour réessayer.", "Couldn’t open the video access request. Try the action again."],
  mediaPreviewDenied: ["L’accès à ce média est refusé pour l’aperçu.", "Access to this media file is denied for preview."],
  derushIndexMissing: ['L’analyse d’origine est introuvable ou illisible.', 'The original analysis is missing or unreadable.'],
  derushIdentityMismatch: ['Impossible de vérifier que ce fichier est la vidéo d’origine. L’ancienne analyse est conservée.', 'The selected file could not be verified as the original video. The existing analysis is kept.'],
  derushDestinationIndexed: ['Ce fichier possède déjà une analyse.', 'This file already has an analysis.'],
  storageFileUnavailable: ['Ce fichier est introuvable ou ne peut pas être mis à la corbeille.', 'This file is missing or cannot be moved to trash.'],
  storageTrashUnavailable: ['Impossible d’utiliser la corbeille pour ce fichier.', 'The trash is unavailable for this file.'],
  storageProjectOpen: ['Fermez le projet avant de le mettre à la corbeille.', 'Close the project before moving it to trash.'],
  storagePlanChanged: ['Les fichiers ont changé. Vérifiez la sélection et réessayez.', 'The files changed. Check the selection and try again.'],
  recoveredWaveLocationInvalid: ["La copie WAV récupérée se trouve dans un emplacement inattendu.", "The recovered WAV copy is in an unexpected location."],
  fileUnavailable: ["Le fichier est introuvable ou inaccessible. Vérifiez son emplacement.","The file is missing or inaccessible. Check its location."],
  ffmpegUnavailable: ["FFmpeg ou FFprobe est indisponible. Vérifiez les composants dans Paramètres.","FFmpeg or FFprobe is unavailable. Check the components in Settings."],
  shotDetectorUnavailable: ["Le détecteur de plans est indisponible. Vérifiez ses composants dans Paramètres.","The shot detector is unavailable. Check its components in Settings."],
  shotIndexChanged: ['L’analyse enregistrée a changé ou est illisible. Relancez la détection des plans.', 'The saved analysis changed or can’t be read. Run shot detection again.'],
  shotAnalysisBusy: ['Une détection de plans est déjà en cours.', 'Shot detection is already running.'],
  motionUnavailable: ['Le mouvement n’a pas pu être analysé pour cette vidéo.', 'Could not analyze motion for this video.'],
  decoderUnsupported: ['NVDEC ne peut pas lire cette vidéo. Choisissez CPU dans Réglages avancés → Matériel.', 'NVDEC can’t decode this video. Use the CPU profile under Advanced settings → Hardware.'],
  decoderFailed: ['FFmpeg n’a pas pu lire cette vidéo.', 'FFmpeg could not decode this video.'],
  audioRangeInvalid: ['Choisissez un fichier audio lisible entre 2 secondes et 20 minutes.', 'Choose a playable audio file between 2 seconds and 20 minutes.'],
  cudaUnavailable: ['CUDA est indisponible. Vérifiez le pilote NVIDIA et le module CUDA dans Paramètres.', 'CUDA is unavailable. Check your NVIDIA driver and CUDA pack in Settings.'],
  missingContentIndex: ['Analysez d’abord le contenu des vidéos à rechercher.', 'Analyze the video content before searching.'],
  operationFailed: ["L’opération a échoué.","The operation failed."],
  timelineTrackOccupied: ["La piste « {name} » est occupée à cet emplacement.","Track “{name}” is occupied at this position."],
  timelineSourceMissing: ["Le média source du clip « {name} » est introuvable.","Source media for clip “{name}” could not be found."],
  timelineSourceTooShort: ["Le média source « {name} » est trop court pour ce clip.","Source media “{name}” is too short for this clip."],
  timelineUnknownSourceDuration: ["La durée du média source « {name} » est inconnue.","The duration of source media “{name}” is unknown."],
  timelineWrongTrack: ["Ce média est incompatible avec la piste. Choisissez une piste du même type.","This media is incompatible with the track. Choose a matching track."],
} satisfies MessageCatalog;

const legacyMessages = new Map<string, string>([
  ["Cadence du projet invalide.","Invalid project frame rate."],
  ["La cadence du projet est invalide.","The project frame rate is invalid."],
  ["La position temporelle est invalide.","The time position is invalid."],
  ["La position temporelle dépasse la précision prise en charge.","This time position exceeds the supported precision."],
  ["Base de temps du clip invalide.","The clip time base is invalid."],
  ["Base de temps invalide.","Invalid time base."],
  ["Position temporelle ou cadence invalide.","Invalid time position or frame rate."],
  ["Le clip doit commencer après zéro et durer au moins une image.","The clip must start at or after zero and last at least one frame."],
  ["Clip introuvable dans la timeline.","The clip is missing from the timeline."],
  ["Le type de média ne correspond pas à la piste.","The media type does not match the track."],
  ["Identifiant de piste vide ou dupliqué.","A track identifier is missing or duplicated."],
  ["Identifiant de clip vide ou dupliqué.","A clip identifier is missing or duplicated."],
  ["La timeline contient des données invalides.","The timeline contains invalid data."],
  ["Modification de timeline invalide.","This timeline change is invalid."],
  ["Piste de destination introuvable.","The destination track could not be found."],
  ["Zone de création de piste invalide.","This is not a valid place to create a track."],
  ["Position ou durée de clip invalide.","The clip position or duration is invalid."],
  ["Impossible de créer la piste de destination.","Could not create the destination track."],
  ["Emplacement indisponible.","This position is unavailable."],
  ["Position ou cadence de clip invalide.","The clip position or frame rate is invalid."],
  ["Trim refusé.","The clip could not be trimmed."],
  ["Position temporelle invalide.","Invalid time position."],
  ["Aucune destination de dépôt valide n’a été définie.","Choose a valid drop destination."],
  ["Le dépôt a été refusé.","Could not drop the clip here."],
  ["Identifiant de clip ambigu.","The clip identifier is ambiguous."],
  ["Le volume du clip doit être compris entre −60 et 0 dB.","Clip volume must be between −60 and 0 dB."],
  ["Les temps du clip sont invalides.","The clip timing is invalid."],
  ["Le plan de remplacement doit être une vidéo disponible dans le projet.","Choose an available project video as the replacement shot."],
  ["Le plan de remplacement est trop court pour cet emplacement.","The replacement shot is too short for this position."],
  ["Sélectionnez deux clips distincts à échanger.","Select two different clips to swap."],
  ["Seuls les clips visuels peuvent être échangés comme des plans.","Only video and image clips can be swapped."],
  ["Un média associé aux clips est absent du projet.","A source file for one of the clips is missing from the project."],
  ["Les deux clips doivent contenir des médias visuels.","Both clips must use video or images."],
  ["La sélection à copier est vide ou contient des doublons.","Select distinct clips to copy."],
  ["Les données à coller sont invalides.","The clip data cannot be pasted."],
  ["La position de collage ou la cadence est invalide.","The paste position or frame rate is invalid."],
  ["La position de collage est invalide.","The paste position is invalid."],
  ["Un identifiant de clip collé est invalide ou déjà utilisé.","An identifier for a pasted clip is invalid or already in use."],
  ["Le collage sur une piste précise est réservé aux clips copiés depuis une même piste.","To paste onto a specific track, copy clips from a single track."],
  ["La piste source d’un clip copié n’existe plus.","An original track for a copied clip no longer exists."],
  ["Un média copié est absent ou incompatible avec sa piste.","A copied media item is missing or incompatible with its track."],
  ["Le décalage d’un clip copié est invalide.","The offset of a copied clip is invalid."],
  ["Position d’insertion de piste invalide.","The track insertion position is invalid."],
  ["Le nouvel ordre doit contenir chaque piste exactement une fois.","The new order must include each track exactly once."],
  ["Piste introuvable dans la timeline.","The track is missing from the timeline."],
  ["Seules les pistes vidéo et audio peuvent être supprimées.","Only video and audio tracks can be deleted."],
  ["Ce média est manquant.","This media file is missing."],
  ["Ce média ne peut pas être déposé sur cette piste.","This media cannot be dropped onto this track."],
  ["La durée réelle de ce média est indisponible.","The source duration is unavailable."],
  ["Les limites du plan ne correspondent pas à la vidéo.","The shot timing does not match the source video."],
  ["La position de dépôt est invalide.","The drop position is invalid."],
  ["La fréquence d’images du projet est invalide.","The project frame rate is invalid."],
  ["Piste incompatible ou introuvable.","The track is missing or incompatible."],
  ["La durée de ce média est inférieure à une frame du projet.","This media lasts less than one project frame."],
  ["Cet emplacement chevauche un clip existant. Choisissez un espace libre.","This position overlaps another clip. Choose an empty area."],
  ["La durée ou la référence d’un média ne correspond plus à l’analyse.","The media duration or reference no longer matches the analysis."],
  ["Proposition vidéo invalide.","The video proposal is invalid."],
  ["La musique et les plans ne couvrent pas la même durée.","The music and shots have different durations."],
  ["Base temporelle du clip invalide.","The clip time base is invalid."],
  ["La découpe dépasse la précision temporelle prise en charge.","The split exceeds the supported time precision."],
  ["Coordonnées de découpe invalides.","The split coordinates are invalid."],
  ["Position de découpe trop éloignée.","The split position is too far away."],
  ["Position de découpe invalide.","The split position is invalid."],
  ["Le média associé au clip est absent du projet.","The clip’s source media is missing from the project."],
  ["La découpe doit se trouver à au moins une image de chaque bord du clip.","Split at least one frame from either edge of the clip."],
  ["Le clip dépasse la durée disponible du média source.","The clip extends past the source media."],
  ["Le clip à découper n’existe plus.","The clip to split no longer exists."],
  ["Identifiant du nouveau clip invalide ou déjà utilisé.","The new clip identifier is invalid or already in use."],
  ["Le clip a changé depuis le calcul de la découpe. Réessayez.","The clip changed before the split could be applied. Try again."],
  ["La piste du clip à découper n’existe plus.","The track containing the clip to split no longer exists."],
  ["Repères musicaux insuffisants.","There are not enough music markers."],
  ["Les plans sélectionnés sont trop courts.","The selected shots are too short."],
  ["La proposition dépasse 2 000 plans.","The proposal exceeds 2,000 shots."],
  ["Les plans ne couvrent pas les intervalles musicaux. Ajoutez des sources plus longues.","The shots do not cover the music intervals. Add longer sources."],
  ["Aucun plan ne couvre cet intervalle.","No shot covers this interval."],
  ["Ce dossier contient plus de 500 vidéos. Sélectionnez des fichiers ou un dossier plus petit.","This folder contains more than 500 videos. Select individual files or a smaller folder."],
  ["La disponibilité de ce détecteur reste à vérifier.","This detector’s availability still needs to be checked."],
]);

const INCOMPLETE_WAV = /^Ce WAV est incomplet\b/;

const backendMessages = [
  [/^transnetUnavailable$|^Ce build ne (?:propose pas|prend pas en charge) le pack privé TransNetV2/, 'transnetUnavailable'],
  [/^(?:Les poids TransNetV2 sont|Poids TransNetV2 absents|Empreinte des poids TransNetV2 incorrecte)/, 'transnetMissing'],
  [/^Module visuel Python et OpenCV absent/, 'visualModuleMissing'],
  [/^Runtime PyTorch CPU absent/, 'torchCpuMissing'],
  [/^Une analyse visuelle (?:ou une installation )?est (?:déjà )?en cours/, 'visualAnalysisBusy'],
  [/^(?:Les coupes ou le média ont changé|La vidéo a changé) pendant l’analyse/, 'sourceChanged'],
  [/^La bibliothèque (?:sémantique )?a atteint sa limite de stockage/, 'shotLibraryFull'],
  [/^(?:Cette source dépasse la taille d’index|L’index visuel dépasse la taille|Les images temporaires dépassent la limite)/, 'shotIndexTooLarge'],
  [/^Impossible (?:de publier l’index vidéo|d’enregistrer l’index sémantique)/, 'shotIndexWriteFailed'],
  [/^Index de coupes indisponible/, 'shotIndexNeeded'],
  [/^(?:Analyse du mouvement indisponible : )?L’analyse du mouvement est limitée à une heure/, 'motionTooLong'],
  [/^Installez SigLIP 2 dans Paramètres/, 'siglipMissing'],
  [/^Cette source dépasse la limite de 4096 plans pour SigLIP 2/, 'siglipTooManyShots'],
  [/^Saisissez une description de 1 à 400 caractères/, 'shotDescriptionLength'],
  [/^La source ne contient pas de flux vidéo/, 'noVideoStream'],
  [/^mediaToolsUnavailable$/, 'mediaToolsUnavailable'],
  [/^mediaInstallUnavailable$/, 'mediaInstallUnavailable'],
  [/^mediaStreamUnavailable$/, 'mediaStreamUnavailable'],
  [/^librosaUnavailable$/, 'librosaUnavailable'],
  [/^saveProjectFirst$/, 'saveProjectFirst'],
  [/^A project file already exists/, 'projectAlreadyExists'],
  [/^Project file (?:changed on disk|content no longer matches)/, 'projectSaveConflict'],
  [/^Could not read project:|^Could not resolve project file path:/, 'projectReadFailed'],
  [/^Unsupported project schema version/, 'projectVersionUnsupported'],
  [/^(?:Version 1 project is invalid|Invalid version 1 project)/, 'legacyProjectInvalid'],
  [/^(?:Project JSON is invalid|Project document is invalid|Project file is not valid UTF-8)/, 'projectInvalid'],
  [/^Unsupported project (?:resolution|FPS)$/, 'projectSettingsUnsupported'],
  [/^Unknown project session|^Project session registry is unavailable/, 'sessionUnavailable'],
  [/^Recovery snapshot no longer exists$/, 'recoveryMissing'],
  [/^Recovery storage (?:is full|limit reached)/, 'recoveryStorageFull'],
  [/^Recovery snapshot is too large/, 'recoveryTooLarge'],
  [/^Recovery snapshot is corrupt|^Unsupported recovery snapshot version/, 'recoveryInvalid'],
  [/^Recovery storage is unavailable:|^Could not (?:create (?:temporary recovery file|recovery directory)|write recovery snapshot|publish recovery snapshot|inspect recovery storage)/, 'recoveryStorageUnavailable'],
  [INCOMPLETE_WAV, 'wavTruncated'],
  [/^mediaPreviewDenied$|^L’accès au fichier est refusé pour l’aperçu\.|^(?:Le média audio n’est pas autorisé|La vidéo n’est pas autorisée) pour l’aperçu\./, 'mediaPreviewDenied'],
  [/^L’emplacement de la copie WAV récupérée est invalide\./, 'recoveredWaveLocationInvalid'],
  [/^(?:La vidéo|Le projet|L['’]audio|L['’]image) est introuvable ou inaccessible/, 'fileUnavailable'],
  [/^(?:FFmpeg|FFprobe) (?:introuvable|indisponible|is not available)/i, 'ffmpegUnavailable'],
  [/^L.index de cette vidéo a changé ou est illisible/, 'shotIndexChanged'],
  [/^Une analyse de plans est déjà en cours/, 'shotAnalysisBusy'],
  [/^Analyse du mouvement indisponible/, 'motionUnavailable'],
  [/^Le profil NVDEC accepte/, 'decoderUnsupported'],
  [/^(?:Le décodage FFmpeg|FFmpeg n’a pas décodé|Aucune image vidéo analysée)/, 'decoderFailed'],
  [/Audio invalide ou hors de la plage d’analyse/, 'audioRangeInvalid'],
  [/CUDA 12\.8 indisponible|Aucun GPU n’a réussi le test CUDA|^Runtime PyTorch CUDA absent/, 'cudaUnavailable'],
  [/^missingIndex$|^Indexe d’abord le contenu de cette vidéo/, 'missingContentIndex'],
  [/^(?:Le média .+ ne peut pas être placé sur une piste|Déposez ce média sur une piste)/, 'timelineWrongTrack'],
] as const satisfies readonly (readonly [RegExp, keyof typeof operationMessages])[];

const namedTimelineMessages = [
  [/^Piste occupée : emplacement indisponible sur (.+) \(chevauchement interdit\)\.$/, 'timelineTrackOccupied'],
  [/^La piste « (.+) » est occupée à la position de collage\.$/, 'timelineTrackOccupied'],
  [/^Le média associé au clip « (.+) » est (?:absent du projet|introuvable)\.$/, 'timelineSourceMissing'],
  [/^Le clip « (.+) » dépasse la durée disponible du média source\.$/, 'timelineSourceTooShort'],
  [/^La source « (.+) » n’a pas assez de durée pour l’emplacement cible\.$/, 'timelineSourceTooShort'],
  [/^La durée disponible de « (.+) » ne couvre pas le clip copié\.$/, 'timelineSourceTooShort'],
  [/^La durée source de « (.+) » est (?:inconnue|invalide)/, 'timelineUnknownSourceDuration'],
] as const satisfies readonly (readonly [RegExp, keyof typeof operationMessages])[];

const staticInterfaceErrors = new Map<string, readonly [string, string]>();
for (const catalog of [interfaceMessages, homeMessages, studioMessages]) {
  for (const pair of Object.values(catalog)) {
    const [fr, en] = pair;
    if (!fr.includes('{') && !en.includes('{')) {
      staticInterfaceErrors.set(fr, pair);
      staticInterfaceErrors.set(en, pair);
    }
  }
}

const interpolatedEditorErrors = [
  'unsupportedFormats', 'monitorMediaLoadFailed', 'monitorPlayFailed', 'monitorCodecUnsupported',
  'monitorVideoUnreadable', 'monitorAudioUnreadable', 'monitorImageUnreadable', 'monitorImageMissing',
] as const;

function interpolateEditorError(details: string, locale: Locale): string | undefined {
  for (const key of interpolatedEditorErrors) {
    const pair = interfaceMessages[key];
    for (const message of pair) {
      const [prefix, suffix] = message.split('{value}') as [string, string];
      if (details.length <= prefix.length + suffix.length || !details.startsWith(prefix) || !details.endsWith(suffix)) continue;
      const value = details.slice(prefix.length, details.length - suffix.length);
      return pair[locale === 'fr' ? 0 : 1].replace('{value}', () => value);
    }
  }
  return undefined;
}

export function operationDiagnostic(error: unknown): string {
  return typeof error === 'string' ? error.trim() : error instanceof Error ? error.message.trim() : '';
}

export function isIncompleteWav(error: unknown): boolean {
  return INCOMPLETE_WAV.test(operationDiagnostic(error));
}

export function presentOperationError(error: unknown, fallback: string, locale: Locale) {
  const details = operationDiagnostic(error);
  if (!details || details === fallback) return { summary: fallback };
  const { t } = createLocalizer(locale, operationMessages);
  if (/^beatThis(?:Unavailable|ModelInvalid|VerificationFailed|TooLong|InvalidAudio)$/.test(details)) {
    return { summary: t(details as keyof typeof operationMessages) };
  }
  if (/^(?:mediaPreviewDenied|mediaConsentUnavailable|derush(?:IndexMissing|IdentityMismatch|DestinationIndexed)|storage(?:FileUnavailable|TrashUnavailable|ProjectOpen|PlanChanged))$/.test(details)) {
    return { summary: t(details as keyof typeof operationMessages) };
  }
  const known = staticInterfaceErrors.get(details);
  if (known) return { summary: known[locale === 'fr' ? 0 : 1] };
  const interpolated = interpolateEditorError(details, locale);
  if (interpolated) return { summary: interpolated };
  const legacy = legacyMessages.get(details);
  if (legacy) return { summary: locale === 'fr' ? details : legacy };
  for (const [pattern, key] of namedTimelineMessages) {
    const name = pattern.exec(details)?.[1];
    if (name) return { summary: t(key, { name }) };
  }
  for (const [pattern, key] of backendMessages) {
    if (pattern.test(details)) return { summary: t(key), details };
  }
  return { summary: fallback || t('operationFailed'), details };
}
