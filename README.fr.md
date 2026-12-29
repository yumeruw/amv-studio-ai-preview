<p align="center">
  <a href="README.md"><b>English</b></a> &nbsp; · &nbsp;
  <a href="docs/FIRST_EDIT.fr.md">Mon premier AMV</a> &nbsp; · &nbsp;
  <a href="docs/INSTALLATION.md">Installation</a> &nbsp; · &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.2-alpha.1">Version 0.2.2-alpha.1</a>
</p>

![AMV Studio AI · Yumeruw](docs/brand/sakura.webp)

**AMV Studio AI** est un logiciel de montage de clips d’animation pour Windows et Linux. Retrouvez un plan dans un épisode, calez la coupe sur la musique et exportez votre AMV en MP4. Tout le montage se fait sur votre ordinateur. L’IA est facultative.

<p align="center">
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_x64-setup.exe"><img src="docs/brand/windows.svg" width="238" alt="Télécharger pour Windows x64 (EXE)"></a>
  &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_amd64.deb"><img src="docs/brand/ubuntu.svg" width="238" alt="Télécharger pour Ubuntu 24.04 x64 (DEB)"></a>
</p>
<p align="center">
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_x64_en-US.msi">Windows MSI</a> &nbsp; · &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_amd64.AppImage">Linux AppImage</a> &nbsp; · &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/SHA256SUMS.txt">SHA-256</a> &nbsp; · &nbsp;
  <a href="CHANGELOG.md#022-alpha1">Notes de version</a>
</p>

**Windows** peut afficher « Éditeur inconnu ». Les installateurs de cette alpha ne sont pas signés avec Authenticode.

<details>
<summary>À propos de Microsoft Defender et des mises à jour</summary>

Microsoft Defender a signalé l’exécutable avec d’anciennes définitions. Après leur mise à jour, la détection ne s’est plus reproduite. Microsoft n’a pas confirmé qu’il s’agissait d’un faux positif. L’application vérifie séparément la signature et la version des mises à jour proposées par Tauri. [Guide d’installation](docs/INSTALLATION.md)

</details>

## Dans les coulisses de Last Train

Le train passe. Sur un coup de caisse claire, on coupe sur le regard de la voyageuse. Voici comment choisir ces deux plans et trouver le bon moment pour passer de l’un à l’autre.

[![Démo de Last Train · télécharger la vidéo en français](docs/brand/preview-fr.webp)](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-fr.mp4)

[**Télécharger la démo · MP4 · 38 s · 8,8 Mo**](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-fr.mp4) &nbsp; · &nbsp; [Refaire la coupe avec les deux plans fournis](docs/FIRST_EDIT.fr.md)

Les captures montrent l’interface de l’alpha sur un projet préparé pour la vidéo. [Comment on a préparé les images et le son](docs/PROJECT_OVERVIEW.md#last-train)

## Du premier plan à l’export

Dans **Dérushage**, chaque vignette correspond à un plan de la vidéo. Cliquez sur un plan pour le revoir. Depuis un projet, vous pouvez l’ajouter directement au montage. La bibliothèque conserve les analyses compatibles pour vos prochains AMV.

![Les huit plans de Last Train dans le Dérushage](docs/brand/shots-fr.webp)

Dans le **Studio IA**, ouvrez le morceau et choisissez vos vidéos. Quand l’analyse de la musique est terminée, cliquez sur **Créer le montage**. Si un plan tombe pile sur le refrain, verrouillez-le avant d’essayer une variante. **Ajouter au montage** place la proposition et sa musique à la suite des clips existants.

![Les huit plans alignés sur la musique dans le Studio IA](docs/brand/studio-fr.webp)

**Montage** permet de déplacer la coupe image par image, d’ajuster le son et de superposer plusieurs pistes. Si vous préférez tout monter à la main, commencez ici. Avant l’export, vérifiez que la musique s’arrête bien à la fin de votre dernière image.

![Le plan de la voyageuse et les pistes vidéo et audio dans Montage](docs/brand/edit-fr.webp)

## Que faut-il installer ?

Au premier lancement, choisissez **Montage essentiel**. Vous pourrez ajouter les autres outils dans **Paramètres → Configuration**. Une fois les outils vidéo installés, vous pouvez monter et exporter hors ligne, même sans carte graphique dédiée.

| Je veux… | Ce qu’il me faut |
| --- | --- |
| Monter et exporter en MP4 | FFmpeg et FFprobe en version 6.0 ou plus récente, avec les codecs nécessaires. L’application peut vous aider à les installer. |
| Trouver le rythme et détecter les coupes | L’analyse musicale intégrée et FFmpeg suffisent pour commencer. Librosa, OpenCV et TransNetV2 sont facultatifs. |
| Chercher un plan en le décrivant | SigLIP 2 fonctionne sur processeur ou sur carte NVIDIA compatible. WD Tagger ajoute des mots-clés. |
| Demander une retouche à l’agent local | Qwen3.5 9B et son module d’analyse d’images occupent environ 6,24 Gio sur disque, hors outils supplémentaires. Sous Windows, l’agent fonctionne sur processeur ou carte NVIDIA compatible. Sous Linux, cette version utilise le processeur. |

Il n’y a pas encore de minimum de mémoire validé pour tous les usages. Les performances dépendent du matériel et des modèles choisis. [Installation et dépannage](docs/INSTALLATION.md) · [Mesures sur des projets de test](docs/PROJECT_OVERVIEW.md#recorded-measurements)

## Où en est le projet ?

- **Dans l’alpha** — montage multipiste, dérushage, recherche par description et propositions de montage modifiables. Les outils IA peuvent manquer une action très courte ou choisir un mauvais raccord.
- **En cours de vérification** — détection des flashes et des fondus, temps d’ouverture des projets et réutilisation des analyses.
- **À explorer** — mieux suivre un personnage d’un plan à l’autre et comparer plusieurs raccords sur un même passage.

La version Linux cible Ubuntu 24.04 x64. Les partages réseau Windows ne sont pas pris en charge. Consultez les [limites connues et l’avis GLib sous Linux](SECURITY.md).

## Aide et crédits

Un souci de lecture ou d’export ? [Signalez le bug](https://github.com/yumeruw/amv-studio-ai-preview/issues) en précisant la version, votre système et les étapes pour reproduire le problème. Retirez les chemins personnels et les médias privés. Pour une faille de sécurité, suivez la [procédure privée](SECURITY.md).

**Yumeruw** a créé AMV Studio AI. Les analyses et l’agent fonctionnent sur votre machine. Les installations facultatives et les mises à jour utilisent Internet. Vous pouvez monétiser vos montages si vous disposez des droits sur les médias. La redistribution du logiciel est soumise aux conditions de la [licence](LICENSE).

[Confidentialité](docs/PRIVACY.md) · [Architecture](docs/PROJECT_OVERVIEW.md) · [Notices tierces](THIRD_PARTY_NOTICES.md) · [Sources et notices de la version](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/THIRD-PARTY-NOTICES.zip)
