# Project architecture and demonstration · Architecture et démonstration

You can cut a sequence by hand, ask AI Studio for a draft and let the local agent suggest a different shot. All three use the same project file. Review the changes in the editor before you choose what to keep.

Vous pouvez commencer le montage à la main, demander une proposition au Studio IA et essayer une autre scène avec l’agent local. Tout se passe dans le même projet. Vous choisissez les plans à garder dans l’éditeur.

## From media to timeline · Des médias à la timeline

You can edit by hand without the optional analysis tools or model weights. Install them separately when you need them.

Le montage manuel fonctionne sans les outils d’analyse facultatifs. Vous pouvez installer les modules et leurs modèles au moment de vous en servir.

```mermaid
flowchart LR
  U[Editor · Monteur] --> UI[React + TypeScript<br/>Montage · AI Studio · Shot review]
  UI -->|Tauri commands / commandes| R[Rust application core<br/>Projects · permissions · task orchestration]
  R --> P[Project + persistent library<br/>Project file · indexes · caches]
  R --> F[FFmpeg / FFprobe<br/>Probe · cuts · preview · proxies · MP4 render]
  R --> M[Rust music analysis<br/>Beats · energy · sections]
  R --> W[Optional Python workers<br/>OpenCV · Librosa · PyTorch · ONNX]
  W --> V[Visual and semantic models<br/>Search+ · TransNetV2 · SigLIP 2 · WD Tagger]
  W --> G[Optional local agent runtime<br/>llama.cpp + Qwen3.5 9B]
  F --> R
  M --> R
  V --> R
  G --> R
  P --> UI
  R --> UI
```

### What each layer does · Rôle des composants

| Layer | Responsibility |
| --- | --- |
| **React + TypeScript** | The desktop interface, project timeline, AI Studio direction, shot catalogue, previews and edit review. UI actions call the native application through Tauri’s command bridge. |
| **Tauri 2 + Rust** | Owns desktop integration and native commands. Rust validates project and media operations, tracks permissions, coordinates background work and manages local child processes. Project edits from the timeline and agent use the same editing model. |
| **Persistent project data** | `.amvproj` stores the edit and media references. The local library keeps compatible cut indexes, visual measurements, tags and semantic search data for reuse across projects and restarts. Media files remain at their original locations. |
| **FFmpeg / FFprobe** | Probes media and performs scene-change detection, frame extraction, preview support, proxy workflows and local rendering. The FFmpeg build and your computer determine which codecs and hardware options you can use for MP4. In 0.2.3, the Rust timeline exporter also writes XML and OpenTimelineIO files. |
| **Rust and Python analysis** | Rust analyses the beat and energy of a track. The optional Beat This! models in 0.2.3 run on the CPU. Optional local workers add Librosa, OpenCV/Search+, PyTorch model inference and ONNX-based tagging. |
| **Local model runtimes** | llama.cpp runs the optional Qwen3.5 9B multimodal editing agent. PyTorch runs TransNetV2 and SigLIP 2. WD Tagger uses ONNX Runtime. Model files are downloaded on request and run locally. |

### A local agent with editor tools · Un agent local relié à l’éditeur

The agent reads data from the open project. Its tools depend on whether you’re in AI Studio or Montage. It can check the timeline and source indexes, read the direction for a musical passage or review a draft. To replace a shot, it can compare frames, suggest alternatives and ask the editor to apply a change. It can also regenerate a passage. It has no unrestricted shell access.

L’agent consulte les données du projet ouvert. Ses outils dépendent de l’espace de travail, Studio IA ou Montage. Il peut examiner la timeline et les index, lire vos consignes pour un passage musical ou revoir un brouillon. Pour remplacer un plan, il peut comparer des images, proposer une autre scène et demander à l’éditeur de la placer dans le montage. Il peut aussi recréer un passage. Il n’a pas d’accès libre au terminal.

```mermaid
flowchart TD
  B[Editing brief + musical direction<br/>Consigne + direction musicale] --> A[Local Qwen3.5 agent<br/>llama.cpp]
  C[Active project + authorised sources<br/>Projet actif + médias autorisés] --> T[Typed editor tools<br/>Outils déclarés]
  A -->|Tool request / appel d’outil| T
  T -->|Read evidence / données lues| A
  T --> E[Editor validation<br/>Validation par le moteur]
  E --> D[Reviewable draft<br/>Proposition à vérifier]
  D --> H[Human review<br/>Relecture par le monteur]
  H -->|Apply / appliquer| P[Project edit + undo history<br/>Modification + historique d’annulation]
  H -->|Revise or discard / retoucher ou écarter| A
```

Selecting a video in the catalogue doesn’t grant permission to read it. The editor checks each request against the permissions for the active project or Shot review session. It checks the tool inputs and shares only the media needed and authorised for that action. Review the draft for continuity and timing. The agent can misread a scene. Edits respect shot locks and timing constraints, and you can undo them in the project.

Cocher une vidéo dans le catalogue ne donne pas accès au fichier. L’éditeur vérifie les paramètres de chaque demande et les autorisations du projet ou de la session de dérushage. Il transmet uniquement les médias nécessaires et autorisés pour cette action. Vérifiez les raccords et le rythme avant d’accepter la proposition. L’agent peut mal interpréter une scène. Les retouches respectent les plans verrouillés et les contraintes de durée. Vous pouvez les annuler dans le projet.

### GPU acceleration is per component · L’accélération GPU dépend du composant

FFmpeg hardware decoding/encoding depends on the selected FFmpeg build, GPU and driver. PyTorch CUDA is a separate optional environment used by compatible visual models and TransNetV2. llama.cpp has its own CPU/CUDA runtime for the local agent. The public Linux setup currently offers the agent on CPU. Enabling CUDA for one model does not enable it for the others. Verify each component from **Settings → Setup**.

Le décodage et l’encodage matériels de FFmpeg dépendent du build choisi, de la carte et du pilote. PyTorch CUDA est un environnement facultatif séparé, utilisé par les modèles visuels et TransNetV2 compatibles. llama.cpp possède son propre moteur CPU/CUDA pour l’agent. La configuration Linux publique propose actuellement l’agent sur processeur. Activer CUDA pour un modèle ne l’active pas pour les autres. Vérifiez chaque composant dans **Paramètres → Configuration**.

## Reusing an analysis · Réutiliser une analyse

The local library keeps shot boundaries, Search+ measurements, search vectors and tags. When you reopen a project, the editor reuses the results that still match your settings and media. Shot review has its own permissions, so an authorised batch can finish even if you leave the tab or close the project. CPU tools and optional models install separately. Basic editing works without CUDA or large models.

La bibliothèque conserve les coupes, les mesures Search+, les vecteurs de recherche et les mots-clés. À la réouverture du projet, l’éditeur réutilise les résultats qui correspondent encore à vos réglages et à vos vidéos. Le Dérushage a ses propres autorisations. Une analyse autorisée peut donc se terminer même si vous changez d’onglet ou fermez le projet. Les outils sur processeur et les modèles s’installent séparément. Vous pouvez monter sans CUDA ni grand modèle.

## Demonstration · Démonstration

### Last Train

[English video · 48 s](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-en.mp4) · [Vidéo française · 48 s](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-fr.mp4)

The train crosses a bridge, then appears in the passenger’s eye. The [first edit guide](FIRST_EDIT.md) includes the editable project and two separate shots for practising the cut.

We drew eight shots for this demo. Sound generated the instrumental track. The built-in 16-second demo in 0.2.3 uses another cut of the same recording. The public Librosa worker found 18 beats in the nine-second excerpt supplied with the project. FFmpeg detected all seven scene changes in the 24-second source.

The walkthrough uses the 0.2.2-alpha.1 React interface in a browser with a simulated desktop connection. We prepared the shot order and added the pointer, close-ups and captions in post. At 00:39 you see the actual project export. We ran the Rust exporter on the same extracted project in 0.2.2 and the development build of 0.2.3. On this Windows machine, the two 270-frame MP4 files were identical. The video doesn’t measure processing speed or the quality of an automatic edit.

Le train traverse un pont, puis on le retrouve dans l’œil de la voyageuse. Le [guide du premier montage](FIRST_EDIT.fr.md) propose le projet modifiable et deux plans séparés pour essayer ce raccord.

Nous avons dessiné huit plans pour la démo. Sound a généré la musique instrumentale. La démo de 16 secondes intégrée à la 0.2.3 utilise un autre extrait du même morceau. Le module Librosa de la version publique a repéré 18 temps dans l’extrait de neuf secondes fourni avec le projet. FFmpeg a retrouvé les sept changements de plan dans les 24 secondes de vidéo source.

Les captures montrent l’interface React de la 0.2.2-alpha.1 dans un navigateur. La liaison avec l’application de bureau est simulée. Nous avons choisi l’ordre des plans et ajouté le pointeur, les gros plans et les légendes au montage. À 00:39, vous voyez le rendu du projet. Sur le même poste Windows, les moteurs d’export Rust de la 0.2.2 et de la 0.2.3 en développement ont produit deux MP4 identiques de 270 images à partir du projet décompressé. La vidéo ne mesure ni la vitesse des calculs ni la qualité d’une proposition automatique.

## Recorded measurements

We timed two edits in a Windows development build with a GeForce RTX 4070 Ti SUPER, Qwen3.5 9B on CUDA and footage from *Sintel*. The times apply to these projects on this machine.

Nous avons chronométré deux montages sur une version de développement sous Windows, avec une GeForce RTX 4070 Ti SUPER, Qwen3.5 9B sur CUDA et des extraits de *Sintel*. Ces durées concernent ces projets sur ce poste.

| Task · Tâche | Observed result · Résultat observé | Context · Contexte |
| --- | --- | --- |
| Review and replace one shot · Examiner et remplacer un plan | **29.4 s**, four agent tool calls · **29,4 s**, quatre appels d’outils | Compared a source shot and candidate against neighbouring cuts. Kept the other five shots, two locks, music and timeline duration. Undo restored the edit. VRAM: 2,734 MiB before, 8,741 MiB peak, 2,168 MiB after. · Comparaison du plan et d’une variante avec les coupes voisines. Les cinq autres plans, deux verrouillages, la musique et la durée sont restés identiques. L’annulation a restauré le montage. VRAM : 2 734 Mio avant, 8 741 Mio au pic, 2 168 Mio après. |
| Generate a short cut, revise a passage · Générer un montage court, retoucher un passage | **40.6 s** for a 19-shot proposal. **26.6 s** for a build-up revision · **40,6 s** pour une proposition de 19 plans. **26,6 s** pour retoucher une montée | A 15.9 s music guide with three marked passages. All 16 shots outside the revised section were preserved. VRAM: 3,796 MiB before, 10,730 MiB peak, 4,012 MiB after. · Guide musical de 15,9 s et trois passages marqués. Les 16 plans hors de la section retouchée ont été conservés. VRAM : 3 796 Mio avant, 10 730 Mio au pic, 4 012 Mio après. |

The tests did not establish general model quality or a hardware minimum. The Sintel test clips and test project are separate from Last Train and are not included here. [Sintel credits](https://durian.blender.org/).

Ces essais ne mesurent ni la qualité générale du modèle ni une configuration minimale. Les extraits de Sintel et le projet utilisés pour ces mesures sont distincts de Last Train et ne figurent pas dans le dépôt. [Crédits de Sintel](https://durian.blender.org/).

## Where to look next · Pour aller plus loin

| Topic · Sujet | Document |
| --- | --- |
| Installers, GPU setup, optional packs and source builds · Installateurs, GPU, modules et compilation | [Installation guide · Guide d’installation](INSTALLATION.md) |
| Local storage and network behaviour · Données locales et réseau | [Privacy · Confidentialité](PRIVACY.md) |
| Vulnerability reporting and known restrictions · Signalement et limites connues | [Security policy · Politique de sécurité](../SECURITY.md) |
| Component licenses, model sources and notices · Licences, modèles et notices | [Third-party notices · Notices tierces](../THIRD_PARTY_NOTICES.md) |
| Release history · Historique des versions | [Changelog · Notes de version](../CHANGELOG.md) |

## Read the implementation · Sources à consulter

| Area · Sujet | Source files · Fichiers |
| --- | --- |
| Agent tools, draft and review · Outils agent, proposition et relecture | [`localEditingAgent.ts`](../src/localEditingAgent.ts), [`agentDraft.ts`](../src/agentDraft.ts), [`localAgentApi.ts`](../src/localAgentApi.ts), [`local_agent.rs`](../src-tauri/src/local_agent.rs) |
| Montage selection and direction · Sélection et direction artistique | [`automaticMontage.ts`](../src/automaticMontage.ts), [`studioDirection.ts`](../src/studioDirection.ts) |
| Shot indexes and semantic search · Index des plans et recherche sémantique | [`shot_analysis.rs`](../src-tauri/src/shot_analysis.rs), [`visual_analysis.rs`](../src-tauri/src/visual_analysis.rs), [`semantic_search.rs`](../src-tauri/src/semantic_search.rs) |
| Timeline and export · Timeline et export | [`timelineOperations.ts`](../src/timelineOperations.ts), [`timeline_export.rs`](../src-tauri/src/timeline_export.rs) |

[Build and development commands](INSTALLATION.md#from-source--compiler-les-sources).
