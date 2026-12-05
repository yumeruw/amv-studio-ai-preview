<p align="center"><img src="src/assets/branding/amv-studio-logo.png" alt="AMV Studio AI" width="228"></p>

![Timeline violette et forme d’onde audio](docs/brand/banner.svg)

# AMV Studio AI

[Read in English](README.md)

![Alpha expérimentale](https://img.shields.io/badge/Alpha-expérimentale-8b5cf6) ![Systèmes](https://img.shields.io/badge/Systèmes-Windows%20%7C%20Linux-311847) ![Inférence](https://img.shields.io/badge/Inférence-locale-311847)

Préparez un AMV avec un agent de montage IA local, revoyez sa proposition sur une timeline multipiste et finissez le montage à la main. AMV Studio AI travaille avec les vidéos et la musique que vous importez.

## Téléchargements

[![EXE](https://img.shields.io/badge/Windows-x64%20EXE-6d3db7)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_x64-setup.exe) [![MSI](https://img.shields.io/badge/Windows-x64%20MSI-6d3db7)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_x64_en-US.msi) [![DEB](https://img.shields.io/badge/Linux-x64%20DEB-311847)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_amd64.deb) [![AppImage](https://img.shields.io/badge/Linux-x64%20AppImage-311847)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_amd64.AppImage)

Les installateurs Windows sont non signés. Les paquets Linux ciblent Ubuntu 24.04 x64.

[Notes de la préversion](https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.1.0-alpha.1) · [Empreintes SHA-256](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/SHA256SUMS.txt) · [Notices et sources tierces](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/THIRD-PARTY-NOTICES.zip)

## Le projet

AMV Studio AI réunit un éditeur manuel et un Studio IA qui partagent le même projet et la même timeline. Les moteurs visuels, musicaux et narratifs travaillent sur le même montage. L’analyse et l’inférence s’exécutent sur votre machine. L’installation des modules facultatifs contacte leurs fournisseurs. [Confidentialité et données locales](docs/PRIVACY.md)

## Agent de montage IA local

Décrivez le montage et choisissez ses sources. L’agent peut rechercher des plans indexés, donner une direction artistique à chaque passage, générer un premier montage et proposer des retouches ciblées avec les outils de l’éditeur. Revoyez les plans, le rythme et les raccords avant d’appliquer sa proposition. Vous pouvez verrouiller les plans à conserver, annuler les retouches appliquées et noter vos choix artistiques dans le projet.

## Fonctionnalités

- Montage multipiste avec découpe, réglages audio, proxys et récupération des projets.
- Dérushage, index des plans, recherche par description et tags visuels via les modules facultatifs compatibles.
- Analyse de la musique, génération de montages et remplacement ciblé de plans.
- Prévisualisation et export MP4 avec encodage logiciel ou accélération matérielle compatible.
- Gestion des modèles et moteurs depuis les paramètres quand leur installation y est proposée.

## Dans la version 0.2.0-alpha.1

Au premier lancement, l’application aide à installer ou à réparer les outils manquants et affiche la progression. Le Dérushage réutilise les index et les miniatures, conserve le travail terminé en cas d’interruption et rétablit la fidélité des couleurs Search+. Le Studio IA dispose d’une timeline musicale graduée. L’agent local peut ouvrir un plan indexé à son timecode, exploiter les analyses musicales et visuelles existantes et comparer les aperçus avant et après une retouche à valider. [Journal des changements](CHANGELOG.md)

## Visuels du logiciel

![Écran d’accueil d’AMV Studio AI sous Ubuntu, sans projet récent](docs/brand/ubuntu-home.webp)

Écran d’accueil de l’alpha lancée sous Ubuntu 24.04 avec un profil vide.

## Moteurs IA

| Moteur | Rôle |
| --- | --- |
| FFmpeg, TransNetV2 et Search+ | Repèrent les coupes et mesurent des indices comme le mouvement et l’intensité. Le mode hybride TransNetV2 est réservé aux builds préparés avec des poids compatibles et vérifiés. |
| SigLIP 2 et WD Tagger | Retrouvent des plans à partir d’une description et ajoutent des tags visuels. |
| Analyse musicale intégrée et Librosa | Détectent les temps forts et estiment l’énergie pour caler le montage. Beat This! peut être évalué avec une installation locale compatible. |
| Qwen et llama.cpp | Interprètent le brief, examinent des images choisies et proposent des actions via les outils du Studio. |

## Installation

1. Sous Windows x64, ouvrez le `.exe` ou le `.msi`. L’installateur prend en charge WebView2. Pour l’alpha publique ci-dessus, installez FFmpeg et FFprobe séparément. La prochaine candidate propose FFmpeg depuis l’accueil et **Paramètres → Général**. [Installation Windows](docs/INSTALLATION.md#windows-desktop-installation)
2. Sous Ubuntu 24.04 x64, ouvrez le `.deb` avec un gestionnaire qui résout les dépendances. Pour l’AppImage, installez les dépendances et autorisez son exécution depuis le gestionnaire de fichiers. [Installation Linux](docs/INSTALLATION.md#linux-desktop-installation)
3. Dans la candidate, **Ouvrir le montage** ouvre un brouillon commun à Montage, Dérushage et Studio IA. Librosa s’installe depuis Studio IA ou **Paramètres → Musique**. Le montage manuel et l’analyse musicale intégrée peuvent fonctionner hors ligne une fois les outils multimédias installés. [Premier démarrage](docs/INSTALLATION.md#premier-démarrage--first-launch)

Le guide détaille également les commandes pour télécharger les installateurs GitHub, les dépendances facultatives, la compilation et le signalement des bugs. [Guide d’installation](docs/INSTALLATION.md)
3. Ouvrez AMV Studio AI, créez un projet et importez une vidéo et une musique que vous avez le droit d’utiliser. Les modèles disponibles s’installent depuis les paramètres. Le montage manuel et l’export fonctionnent sans modèle téléchargé.

## Configuration matérielle

Le montage de base fonctionne sur CPU. Les gros projets et les modules IA demandent davantage de mémoire et de stockage. Le modèle Qwen et son projecteur visuel occupent environ 6,24 Gio à eux seuls. L’accélération dépend de l’encodeur ou du modèle choisi, du pilote et de la mémoire GPU disponible. [Configuration et dépendances](docs/INSTALLATION.md#requirements)

## Architecture technique

```mermaid
flowchart LR
    A[Vidéos autorisées] --> V[Détection et index des plans]
    B[Musique] --> M[Rythme et énergie]
    V --> D[Studio et agent IA local]
    M --> D
    C[Brief artistique] --> D
    D --> R[Montage modifiable et revue]
    R --> T[Timeline React et backend Rust]
    T --> F[Export FFmpeg local]
```

Tauri relie l’éditeur React au backend Rust, qui gère les projets, les autorisations des médias, les exports et les moteurs locaux. L’agent utilise les outils déclarés pour le projet actif. [Présentation technique](docs/PROJECT_OVERVIEW.md)

## Limites actuelles

L’alpha peut rater une action entre deux images examinées, choisir un raccord faible ou rendre une proposition incomplète. Vérifiez la continuité, le rythme et le son avant l’export. La validation varie selon le système, le pilote et le module installé. Les poids TransNetV2 et le moteur Beat This! ne sont distribués séparément que si leurs conditions sont vérifiées.

## Feuille de route

- Valider davantage de configurations Windows et Linux, de formats et de GPU.
- Évaluer la continuité et la reconnaissance des personnages sur des séquences annotées.
- Améliorer la révision des montages et la précision des remplacements ciblés.

## Licence et crédits

Créé par Yumeruw. Le code original est publié sous licence propriétaire à source consultable. La licence autorise le montage et la monétisation de vos vidéos. La revente et la redistribution commerciale du logiciel exigent une autorisation. [Licence](LICENSE) · [Mentions tierces](THIRD_PARTY_NOTICES.md)

AMV Tools a fourni des composants sous licence MIT utilisés pour le dérushage et l’analyse musicale. La notice complète et les crédits des autres moteurs accompagnent les sources. [AMV Tools](https://github.com/leandro-dbb/AMV-Tools) · [Notice MIT](docs/AMV_TOOLS_LICENSE.txt)

[Retours sur le projet](CONTRIBUTING.md) · [Signalements de sécurité](SECURITY.md)
