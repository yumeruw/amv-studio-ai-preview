# Project architecture and demonstration · Architecture et démonstration

AMV Studio AI brings media review, music analysis, a local editing assistant and a conventional timeline together in one desktop application. Manual edits, Studio proposals and agent-assisted changes share a project file. Review the agent’s suggestions in the editor and decide which shots to keep.

AMV Studio AI réunit le dérushage, l’analyse musicale, un assistant de montage local et une timeline classique dans une application de bureau. Un même document de projet conserve les montages manuels, les propositions du Studio et les retouches de l’agent. Vous pouvez examiner les suggestions de l’agent dans l’éditeur et choisir les plans à garder.

## From media to timeline · Des médias à la timeline

The diagram follows the main runtime paths in the public application. Optional workers and model weights are installed separately; they are not required for manual editing.

Ce diagramme suit les principaux chemins d’exécution de l’application publique. Les processus d’analyse et les poids des modèles facultatifs s’installent séparément ; le montage manuel n’en dépend pas.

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
| **FFmpeg / FFprobe** | Probes media and performs scene-change detection, frame extraction, preview support, proxy workflows and local rendering. Export is MP4; available codecs and hardware paths depend on the FFmpeg build and host system. |
| **Rust and Python analysis** | Built-in Rust routines provide music timing and energy analysis. Optional local workers add Librosa, OpenCV/Search+, PyTorch model inference and ONNX-based tagging. |
| **Local model runtimes** | llama.cpp runs the optional Qwen3.5 9B multimodal editing agent. PyTorch powers optional TransNetV2 and SigLIP 2 paths; WD Tagger uses ONNX Runtime. Model files are downloaded on request and run locally. |

### A local agent with editor tools · Un agent local relié à l’éditeur

The agent reads structured data from the open project and asks the editor to perform specific operations. The tool set differs between AI Studio and Montage. It includes reading music passages and directions, inspecting the timeline and source indexes, reviewing a draft, examining candidate frames, finding alternatives, regenerating a passage, and proposing or applying supported shot changes. It does not get unrestricted shell access.

L’agent n’est pas qu’une fenêtre de discussion : il peut consulter les données structurées du projet et demander des opérations précises à l’éditeur. Ses outils varient entre le Studio IA et Montage. Ils permettent notamment de lire des passages musicaux et leur direction, d’examiner la timeline et les index, de revoir un brouillon, d’inspecter des images candidates, de trouver des variantes, de régénérer un passage et de proposer des changements de plans pris en charge. Il ne dispose pas d’un accès libre au terminal.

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

Media access follows the active project or shot-review session. Catalogue selection alone does not grant read permission. The editor checks tool arguments and only supplies media the current action is allowed to use. Draft review happens before applying a proposed edit; applied changes enter the project’s undo history. Locked plans and timing constraints are respected by the supported editing operations. The agent’s visual and narrative judgments can still be wrong.

L’accès aux médias dépend de la session active du projet ou du Dérushage. Choisir un élément du catalogue ne donne pas, à lui seul, le droit de le lire. Le moteur vérifie les paramètres des outils et ne transmet que les médias autorisés pour l’action en cours. La proposition se vérifie avant son application ; les changements appliqués rejoignent l’historique d’annulation du projet. Les opérations prises en charge respectent les plans verrouillés et leurs contraintes de durée. Les jugements visuels et narratifs de l’agent peuvent néanmoins être erronés.

### GPU acceleration is per component · L’accélération GPU dépend du composant

Each component handles GPU acceleration separately. FFmpeg hardware decoding/encoding depends on the selected FFmpeg build, GPU and driver. PyTorch CUDA is a separate optional environment used by compatible visual models and TransNetV2. llama.cpp has its own CPU/CUDA runtime for the local agent. The public Linux setup currently offers the agent on CPU; CUDA availability on one model path does not imply support on another. Verify each component from **Settings → Setup**.

L’accélération graphique est facultative et ne repose pas sur un réglage unique. Le décodage et l’encodage matériels de FFmpeg dépendent du build choisi, de la carte et du pilote. PyTorch CUDA est un environnement facultatif séparé, utilisé par les modèles visuels et TransNetV2 compatibles. llama.cpp possède son propre moteur CPU/CUDA pour l’agent. La configuration Linux publique propose actuellement l’agent sur CPU ; CUDA pour un modèle ne garantit pas sa disponibilité pour les autres. Vérifiez chaque composant dans **Paramètres → Configuration**.

## Optimisations that matter in practice · Optimisations utiles au quotidien

- **Reuse before recomputing.** Compatible cut indexes, Search+ measurements, semantic vectors and tags persist in the local library. Reopening a project or selecting an already-indexed source does not automatically mean a fresh full analysis.
- **Continue independent work.** Shot review has its own permission session, so an authorised batch can continue while the editor navigates or closes a project.
- **Keep edits reversible.** Agent-assisted changes are reviewed and applied through the same project edit path, with undo support.
- **Separate optional workloads.** CPU analysis and model packs are installed independently; CUDA runtimes and larger models are not prerequisites for basic editing.

- **Réutiliser les résultats.** Les index compatibles de coupes, mesures Search+, vecteurs sémantiques et étiquettes restent dans la bibliothèque locale. Rouvrir un projet ou sélectionner une source déjà indexée ne relance pas nécessairement toute l’analyse.
- **Laisser le Dérushage travailler.** Sa session d’autorisation distincte permet à une tâche autorisée de continuer pendant la navigation ou après la fermeture d’un projet.
- **Garder les retouches réversibles.** Les propositions de l’agent sont relues puis appliquées par le même circuit que les modifications du projet, avec annulation.
- **Isoler les options coûteuses.** Les analyses CPU et les packs de modèles s’installent séparément ; CUDA et les grands modèles ne sont pas requis pour le montage de base.

## Demonstration · Démonstration

### Last Train

[English video · 48 s](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-en.mp4) · [Vidéo française · 48 s](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-fr.mp4)

The train crosses a bridge, then appears in the passenger’s eye. The [first edit guide](FIRST_EDIT.md) includes the editable project and two separate shots for practising the cut.

We drew eight shots for this demo. Sound generated the instrumental track. The public Librosa worker found 18 beats in the nine-second excerpt supplied with the project. FFmpeg detected all seven scene changes in the 24-second source.

The walkthrough uses the 0.2.2-alpha.1 React interface in a browser with a simulated desktop connection. We prepared the shot order and added the pointer, close-ups and captions in post. At 00:39 you see the actual project export. We ran the Rust exporter on the same extracted project in 0.2.2 and the development build of 0.2.3. On this Windows machine, the two 270-frame MP4 files were identical. The video doesn’t measure processing speed or the quality of an automatic edit.

Le train traverse un pont, puis on le retrouve dans l’œil de la voyageuse. Le [guide du premier montage](FIRST_EDIT.fr.md) propose le projet modifiable et deux plans séparés pour essayer ce raccord.

Nous avons dessiné huit plans pour la démo. Sound a généré la musique instrumentale. Le module Librosa de la version publique a repéré 18 temps dans l’extrait de neuf secondes fourni avec le projet. FFmpeg a retrouvé les sept changements de plan dans les 24 secondes de vidéo source.

Les captures montrent l’interface React de la 0.2.2-alpha.1 dans un navigateur. La liaison avec l’application de bureau est simulée. Nous avons choisi l’ordre des plans et ajouté le pointeur, les gros plans et les légendes au montage. À 00:39, vous voyez le rendu du projet. Sur le même poste Windows, les moteurs d’export Rust de la 0.2.2 et de la 0.2.3 en développement ont produit deux MP4 identiques de 270 images à partir du projet décompressé. La vidéo ne mesure ni la vitesse des calculs ni la qualité d’une proposition automatique.

## Recorded measurements

**Mesures documentées.**

These are individual Windows **development** runs on a GeForce RTX 4070 Ti SUPER, using Qwen3.5 9B with CUDA and excerpts from *Sintel*. They show what happened in those projects; they are not minimum specifications, a benchmark across machines or a guarantee of edit quality.

Ces essais ponctuels ont été réalisés sous Windows en **développement**, sur une GeForce RTX 4070 Ti SUPER, avec Qwen3.5 9B et CUDA, à partir d’extraits de *Sintel*. Ils décrivent ces projets ; ils ne constituent ni des prérequis minimaux, ni un benchmark comparatif, ni une garantie de qualité.

| Task · Tâche | Observed result · Résultat observé | Context · Contexte |
| --- | --- | --- |
| Review and replace one shot · Examiner et remplacer un plan | **29.4 s**, four agent tool calls · **29,4 s**, quatre appels d’outils | Compared a source shot and candidate against neighbouring cuts. Kept the other five shots, two locks, music and timeline duration; undo restored the edit. VRAM: 2,734 MiB before, 8,741 MiB peak, 2,168 MiB after. · Comparaison du plan et d’une variante avec les coupes voisines ; les cinq autres plans, deux verrouillages, la musique et la durée sont restés identiques. L’annulation a restauré le montage. VRAM : 2 734 Mio avant, 8 741 Mio au pic, 2 168 Mio après. |
| Generate a short cut, revise a passage · Générer un montage court, retoucher un passage | **40.6 s** for a 19-shot proposal; **26.6 s** for a build-up revision · **40,6 s** pour une proposition de 19 plans ; **26,6 s** pour retoucher une montée | A 15.9 s music guide with three marked passages; 16 shots outside the revised section were preserved. VRAM: 3,796 MiB before, 10,730 MiB peak, 4,012 MiB after. · Guide musical de 15,9 s et trois passages marqués ; les 16 plans hors de la section retouchée ont été conservés. VRAM : 3 796 Mio avant, 10 730 Mio au pic, 4 012 Mio après. |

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

The focused agent logic suite can be run from a source checkout with `npm run test:agent`. It uses fixtures and test responses; it does not measure model quality. [Build and development commands](INSTALLATION.md#from-source--compiler-les-sources).
