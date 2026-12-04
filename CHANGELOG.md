# Changelog

## 0.2.0-alpha.1

Windows and Linux package version `0.2.0`.

- First-run setup detects and reuses compatible tools. Assisted installation and repair show their progress and keep optional engines separate.
- Shot detection batches image extraction, reuses workers and caches, and keeps completed indexes after interruption. Search+ reads colors independently of luminance. Reindex older grayscale results to restore their color palettes.
- Editing, Shot Detection and AI Studio share project context, indexes and previews. AI Studio has a graduated music timeline, and shot references in the agent’s replies jump to the relevant timecode.
- The local agent combines available music and visual evidence, renders Markdown replies, and can inspect shots and compare before-and-after previews. It searches within authorized project sources and prepares edits for confirmation. Locked shots stay protected.
- Thumbnail generation and caching reduce repeat work. The release includes improvements to project recovery and reopening, and to preview and MP4 export on longer timelines.
- The agent remains experimental. Its creative judgment and autonomy vary by task. Windows installers are unsigned. The Linux packages target Ubuntu 24.04 x64. Native Linux audio, FUSE and hardware acceleration still need broader validation.
- The Linux GTK stack still includes GLib 0.18.5, which is covered by [GHSA-wrw7-89jp-8q8g](https://github.com/advisories/GHSA-wrw7-89jp-8q8g). AMV Studio AI has no direct calls to the affected iterator.

### Français

Version des paquets Windows et Linux `0.2.0`.

- Au premier lancement, l’application détecte et réutilise les outils compatibles. L’installation et la réparation assistées affichent leur progression. Les moteurs facultatifs restent indépendants.
- Le Dérushage extrait les images par lots, réutilise ses processus et ses caches, et conserve les index terminés en cas d’interruption. Search+ sépare les couleurs de la luminance. Réindexez les anciens résultats gris pour rétablir leurs palettes.
- Montage, Dérushage et Studio IA partagent le contexte du projet, les index et les aperçus. La timeline musicale du Studio est graduée. Les références aux plans dans les réponses de l’agent donnent accès au timecode correspondant.
- L’agent local combine les analyses musicales et visuelles disponibles, affiche ses réponses en Markdown et peut inspecter les plans et comparer les aperçus avant et après. Il cherche dans les sources autorisées et prépare des retouches à confirmer. Les plans verrouillés restent protégés.
- La génération et le cache des miniatures réduisent le travail répété. Cette version améliore aussi la récupération et la réouverture des projets, ainsi que l’aperçu et l’export MP4 sur les longues timelines.
- L’agent reste expérimental. La pertinence de ses choix et son autonomie varient selon la demande. Les installateurs Windows sont non signés. Les paquets Linux ciblent Ubuntu 24.04 x64. L’audio sous Linux natif, FUSE et l’accélération matérielle restent à qualifier plus largement.
- La pile GTK sous Linux inclut toujours GLib 0.18.5, concerné par l’[avis GHSA-wrw7-89jp-8q8g](https://github.com/advisories/GHSA-wrw7-89jp-8q8g). AMV Studio AI ne fait aucun appel direct à l’itérateur visé.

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
