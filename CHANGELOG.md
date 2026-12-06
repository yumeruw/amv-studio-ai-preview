# Changelog

## 0.2.2-alpha.1

Distribution is temporarily suspended while we investigate a Windows Defender detection that may be a false positive. Downloads and automatic updates currently point to [v0.2.1-alpha.1](https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.1-alpha.1).

La distribution est temporairement suspendue pendant l’examen d’une détection Windows Defender qui pourrait être erronée. Les téléchargements et mises à jour automatiques restent sur la [v0.2.1-alpha.1](https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.1-alpha.1).

### English

#### Editing and shot review
- Create or open a project before entering Montage or AI Studio. A recovered draft without a project file is saved before Montage opens.
- Open Shot review from the home screen without a project. An authorised batch continues when you switch workspaces or close a project. The home screen shows progress and lets you cancel it.
- TransNetV2 hybrid joins FFmpeg and AMV Tools classic in public installers. The official weights are an optional download. The app verifies and converts them locally.

#### Library and AI Studio
- AI Studio shows sources from the persistent library as soon as it opens. Select them without running their analyses again. The app asks for access to the footage it needs that has not already been authorised.
- Analysis checkboxes no longer force a compatible index to be rebuilt. SigLIP 2, WD Tagger and visual measurements are kept when the source and cut ranges match. An incomplete replacement preserves the previous cache.
- The local agent can start before the first update check. Review its proposals before applying them to an edit.

#### Media access and updates
- Project permissions end when the project closes. Shot review keeps permissions granted to its own session. The app opens catalogue media after consent and rechecks the identity of authorised files.
- Check for updates at startup or on demand. Tauri verifies each update’s signature and version. The Windows installers have no Authenticode signature. On Linux, install the verified DEB through the system package manager.

#### Compatibility and limitations
- Package version 0.2.2. Windows x64 comes in EXE and MSI formats. The DEB and AppImage target Ubuntu 24.04 x64.
- Media on Windows network shares is unsupported. The GLib 0.18.5 advisory remains open on Linux. For projects received from others, read the security policy before allowing access to referenced media.

### Français

#### Montage et Dérushage
- Le Montage et le Studio IA s’ouvrent après la création ou l’ouverture d’un projet. Un brouillon récupéré sans fichier est enregistré avant l’ouverture du Montage.
- Le Dérushage s’ouvre depuis l’accueil sans projet. Un traitement autorisé continue quand vous changez d’espace ou fermez le projet. L’accueil indique sa progression et permet de l’annuler.
- Le détecteur TransNetV2 hybride rejoint FFmpeg et AMV Tools classique dans les installateurs publics. Le téléchargement des poids officiels est facultatif. L’application les vérifie et les convertit localement.

#### Bibliothèque et Studio IA
- Le Studio affiche les sources de la bibliothèque persistante dès l’ouverture. Vous pouvez les sélectionner sans relancer leurs analyses. L’application demande l’accès aux vidéos requises qui ne sont pas encore autorisées.
- Les cases d’analyse ne forcent plus le recalcul d’un index compatible. SigLIP 2, WD Tagger et les mesures visuelles sont conservés lorsque le média et les intervalles sont identiques. Un remplacement incomplet préserve le cache précédent.
- L’agent local peut démarrer avant la première recherche de mise à jour. Vérifiez ses propositions avant de les appliquer au montage.

#### Autorisations et mises à jour
- Les autorisations liées à un projet sont révoquées à sa fermeture. La session du Dérushage conserve uniquement les droits accordés à cet espace. L’ouverture des médias du catalogue intervient après consentement et l’identité des fichiers autorisés est revérifiée.
- L’application peut rechercher les mises à jour au démarrage ou à la demande. Tauri vérifie la signature de chaque paquet et sa version. Les installateurs Windows ne portent pas de signature Authenticode. Sous Linux, le DEB vérifié s’installe avec le gestionnaire de paquets.

#### Compatibilité et limites
- Version de paquet 0.2.2. Windows x64 est proposé en EXE et MSI. Les formats DEB et AppImage ciblent Ubuntu 24.04 x64.
- Les médias sur des partages réseau Windows ne sont pas pris en charge. L’avis sur GLib 0.18.5 reste ouvert sous Linux. Pour les projets reçus d’un tiers, consultez la politique de sécurité avant d’autoriser leurs médias.

## 0.2.1-alpha.1

Windows and Linux package version `0.2.1`. Install this version once with the package matching your current installation to enable future checks from **Settings → Updates**.

- **New.** Check the alpha channel from the app. Review release notes, follow download progress, and choose when to install. You can turn off checks at startup.
- **Fixes.** A cancelled or failed download leaves the installed app usable. On AppImage, Tauri prepares the new image before the app replaces the running file atomically.
- **Performance.** The persistent media library reuses Shot Analysis indexes and caches when their sources are unchanged. Storage settings show the space used by the app’s components.
- **Security.** Update signatures bind each package to its announced version. The app rejects downgrades and waits for projects to close and ongoing work to finish before restarting. Windows updates keep the existing installer type. The Debian package is verified in the app and installed through the system package manager.

### Français

Version des paquets Windows et Linux `0.2.1`. Installez cette version une première fois avec le paquet correspondant à votre installation pour activer les prochaines vérifications depuis **Paramètres → Mises à jour**.

- **Nouveautés.** Consultez le canal alpha depuis l’application, lisez les notes de version, suivez le téléchargement et choisissez quand installer. La vérification au démarrage peut être désactivée.
- **Corrections.** Un téléchargement annulé ou interrompu laisse l’application installée utilisable. Pour l’AppImage, Tauri prépare la nouvelle image avant le remplacement atomique du fichier en cours d’utilisation.
- **Optimisations.** La bibliothèque persistante réutilise les index du Dérushage et les caches lorsque leurs sources sont inchangées. Les réglages de stockage indiquent l’espace occupé par les composants.
- **Sécurité.** La signature lie chaque paquet à la version annoncée. L’application refuse les rétrogradations et attend la fermeture des projets et la fin des tâches en cours avant de redémarrer. Sous Windows, elle conserve le format d’installation existant. Le paquet Debian est vérifié dans l’application et s’installe avec le gestionnaire de paquets.

## 0.2.0-alpha.1

Windows and Linux package version `0.2.0`.

- First-run setup detects and reuses compatible tools. Assisted installation and repair show their progress and keep optional engines separate.
- Shot detection batches image extraction, reuses workers and caches, and keeps completed indexes after interruption. Search+ reads colors independently of luminance. Reindex older grayscale results to restore their color palettes.
- Editing, Shot Detection and AI Studio share project context, indexes and previews. AI Studio has a graduated music timeline, and shot references in the agent’s replies jump to the relevant timecode.
- The local agent combines available music and visual evidence, renders Markdown replies, and can inspect shots and compare before-and-after previews. It searches within authorized project sources and prepares edits for confirmation. Locked shots stay protected.
- Thumbnail generation and caching reduce repeat work. The release includes improvements to project recovery and reopening, and to preview and MP4 export on longer timelines.
- The agent remains experimental. Its creative judgment and autonomy vary by task. Windows installers are unsigned. The Linux packages target Ubuntu 24.04 x64. Native Linux audio, FUSE and hardware acceleration still need broader validation.

### Français

Version des paquets Windows et Linux `0.2.0`.

- Au premier lancement, l’application détecte et réutilise les outils compatibles. L’installation et la réparation assistées affichent leur progression. Les moteurs facultatifs restent indépendants.
- Le Dérushage extrait les images par lots, réutilise ses processus et ses caches, et conserve les index terminés en cas d’interruption. Search+ sépare les couleurs de la luminance. Réindexez les anciens résultats gris pour rétablir leurs palettes.
- Montage, Dérushage et Studio IA partagent le contexte du projet, les index et les aperçus. La timeline musicale du Studio est graduée. Les références aux plans dans les réponses de l’agent donnent accès au timecode correspondant.
- L’agent local combine les analyses musicales et visuelles disponibles, affiche ses réponses en Markdown et peut inspecter les plans et comparer les aperçus avant et après. Il cherche dans les sources autorisées et prépare des retouches à confirmer. Les plans verrouillés restent protégés.
- La génération et le cache des miniatures réduisent le travail répété. Cette version améliore aussi la récupération et la réouverture des projets, ainsi que l’aperçu et l’export MP4 sur les longues timelines.
- L’agent reste expérimental. La pertinence de ses choix et son autonomie varient selon la demande. Les installateurs Windows sont non signés. Les paquets Linux ciblent Ubuntu 24.04 x64. L’audio sous Linux natif, FUSE et l’accélération matérielle restent à qualifier plus largement.

## 0.1.0-alpha.1

- The editor supports multitrack editing, project recovery, proxies and local MP4 export.
- Shot detection and music analysis feed editable proposals in AI Studio. Optional visual tools add motion measurements and scene search.
- The experimental local agent can review footage and prepare supported edits for approval.
- The interface offers French, English and the system language in Settings.

### Français

- Montage multipiste, récupération de projet, proxys et export MP4 local.
- Dérushage et analyse musicale pour les propositions modifiables du Studio IA. Les modules visuels ajoutent des mesures de mouvement et la recherche de plans.
- L’agent local expérimental peut examiner des plans et préparer des retouches à valider.
- Les paramètres proposent le français, l’anglais et la langue du système.
