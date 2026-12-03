<p align="center"><img src="src/assets/branding/amv-studio-logo.png" alt="AMV Studio AI" width="228"></p>

![Timeline violette et forme d’onde audio](docs/brand/banner.svg)

# AMV Studio AI

[Read in English](README.md)

![Alpha expérimentale](https://img.shields.io/badge/Alpha-expérimentale-8b5cf6) ![Systèmes](https://img.shields.io/badge/Systèmes-Windows%20%7C%20Linux-311847) ![Inférence](https://img.shields.io/badge/Inférence-locale-311847)

AMV Studio AI est un logiciel de montage d’AMV pour Windows et Linux. Importez vos vidéos et votre musique, montez à la main ou générez un premier montage dans le Studio IA, puis reprenez-le sur la même timeline. Les analyses s’exécutent sur votre machine. L’installation de modules peut nécessiter un téléchargement. [Confidentialité et données locales](docs/PRIVACY.md)

## Téléchargements

[![EXE](https://img.shields.io/badge/Windows-x64%20EXE-6d3db7)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_x64-setup.exe) [![MSI](https://img.shields.io/badge/Windows-x64%20MSI-6d3db7)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_x64_en-US.msi) [![DEB](https://img.shields.io/badge/Linux-x64%20DEB-311847)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_amd64.deb) [![AppImage](https://img.shields.io/badge/Linux-x64%20AppImage-311847)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_amd64.AppImage)

Les installateurs Windows sont non signés. Les paquets Linux ciblent Ubuntu 24.04 x64.

[Notes de la préversion](https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.1.0-alpha.1) · [Empreintes SHA-256](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/SHA256SUMS.txt) · [Notices et sources tierces](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/THIRD-PARTY-NOTICES.zip)

## Les espaces de travail

- **Montage** réunit la médiathèque, le moniteur et la timeline multipiste. Vous pouvez découper et déplacer des clips, régler leur son et prévisualiser le résultat.
- **Dérushage** détecte les coupes, conserve un index des plans et permet de les prévisualiser ou de les insérer dans le montage. SigLIP 2 ajoute la recherche par description. WD Tagger ajoute les tags visuels.
- **Studio IA** analyse le rythme et l’énergie du morceau, puis assemble des plans à partir des sources retenues et de vos choix artistiques. Le montage obtenu reste modifiable.
- **Paramètres** affiche l’état de FFmpeg et des modules installés. Vous pouvez y installer ou réparer les composants proposés.
- **Exporter** crée un MP4 depuis le projet enregistré. L’encodage logiciel fonctionne sur CPU. Les options matérielles dépendent du pilote et de la configuration.

![Médiathèque, aperçu et timeline dans l’espace Montage](docs/brand/preview-montage.png)

Dans Montage, un plan de test est placé sur la première piste vidéo. Le moniteur affiche le résultat à la position de lecture.

![Aperçu et miniatures de trois plans détectés dans Dérushage](docs/brand/preview-shots.png)

Le Dérushage a découpé cette vidéo de test en trois plans. On peut les parcourir et envoyer le plan sélectionné vers la timeline.

![Forme d’onde et temps détectés dans le Studio IA](docs/brand/preview-studio.png)

Le Studio IA affiche la forme d’onde et les repères rythmiques d’une piste de test analysée par le moteur intégré.

## Créer un premier AMV

1. Depuis l’accueil, ouvrez un projet existant ou cliquez sur **Ouvrir le montage** pour commencer une session libre.
2. Importez vos vidéos dans la médiathèque ou ajoutez les fichiers ou dossiers depuis **Dérushage**.
3. Dans **Dérushage**, sélectionnez les sources, cochez **Détecter les plans** et lancez l’analyse pour créer leur index. L’analyse par contenu et les tags sont facultatifs.
4. Dans **Studio IA**, choisissez une musique du projet ou un fichier audio. Laissez le Studio l’analyser avec le moteur intégré ou avec Librosa, si vous l’avez installé. Parcourez les temps et les sections détectés.
5. Dans **Vidéos à utiliser**, sélectionnez les sources indexées. Dans **Direction artistique**, donnez une direction à l’ensemble du montage ou ajustez un passage.
6. Cliquez sur **Créer le montage** pour générer une première version.
7. Revoyez les plans et les raccords dans le Studio. Remplacez un plan ou recréez un passage si nécessaire, puis affinez le montage sur la timeline.
8. Enregistrez le projet. Dans **Montage**, cliquez sur **Exporter**, choisissez les réglages et lancez l’export MP4.

Pour ce parcours, il faut FFmpeg et FFprobe, des vidéos avec un index à jour et une musique analysée. Le moteur intégré suffit pour commencer. Librosa est recommandé pour une analyse rythmique plus détaillée. Le pack visuel OpenCV, SigLIP 2, WD Tagger, l’agent local et les accélérateurs sont facultatifs.

## Installation

- **Windows x64.** Ouvrez l’EXE ou le MSI. L’installateur peut lancer le programme Microsoft Evergreen si WebView2 manque. Au premier démarrage, utilisez **Installer FFmpeg** si l’application ne trouve pas de paire compatible.
- **Ubuntu 24.04 x64.** Ouvrez le DEB avec un gestionnaire qui résout les dépendances, ou installez les bibliothèques système requises et rendez l’AppImage exécutable. WebKitGTK et GStreamer assurent notamment l’affichage et la lecture. Sous Linux, l’installation assistée de FFmpeg s’appuie sur PackageKit lorsqu’il est disponible.

FFmpeg et FFprobe doivent provenir du même build compatible, en version 6.0 ou ultérieure. Le guide détaille l’installation manuelle avec PowerShell, WinGet et APT ainsi que la vérification des empreintes. L’application installe un Python privé pour ses packs Librosa et OpenCV. Le montage de base et l’export logiciel fonctionnent sans Python ni modèle téléchargé. [Guide Windows et Linux](docs/INSTALLATION.md)

## État de l’alpha

La génération automatique produit déjà un premier montage. La sélection des plans, les raccords et la cohérence artistique restent irréguliers. Prévoyez une revue avant l’export.

L’agent conversationnel local est une preuve de concept distincte. Il peut chercher des plans indexés et proposer des retouches à partir d’une consigne, avec une fiabilité encore faible. Même une demande artistique simple peut être mal comprise ou mal appliquée. Enregistrez le projet avant d’ouvrir l’agent et vérifiez ses propositions sur la timeline.

La validation doit se poursuivre sur une installation Windows vierge et sur Linux natif, notamment pour l’installation des dépendances, AppImage avec FUSE et la lecture sur une sortie audio physique. Les parcours CUDA, NVDEC et NVENC restent à qualifier sur du matériel compatible.

## Licence et crédits

Créé par Yumeruw. Le code original est publié sous licence propriétaire à source consultable. La licence autorise le montage et la monétisation de vos vidéos. La revente et la redistribution commerciale du logiciel exigent une autorisation. [Licence](LICENSE) · [Mentions tierces](THIRD_PARTY_NOTICES.md)

AMV Tools a fourni des composants sous licence MIT utilisés pour le dérushage et l’analyse musicale. La notice complète et les crédits des autres moteurs accompagnent les sources. [AMV Tools](https://github.com/leandro-dbb/AMV-Tools) · [Notice MIT](docs/AMV_TOOLS_LICENSE.txt)

[Retours sur le projet](CONTRIBUTING.md) · [Signalements de sécurité](SECURITY.md)
