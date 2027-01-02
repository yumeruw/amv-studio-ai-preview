<p align="center">
  <a href="README.md"><b>English</b></a> &nbsp; · &nbsp;
  <a href="#last-train-du-dérushage-au-mp4">Démo et projet</a> &nbsp; · &nbsp;
  <a href="docs/FIRST_EDIT.fr.md">Mon premier AMV</a> &nbsp; · &nbsp;
  <a href="docs/INSTALLATION.md">Installation</a> &nbsp; · &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.2-alpha.1">Version 0.2.2-alpha.1</a>
</p>

![AMV Studio AI · Yumeruw](docs/brand/sakura.webp)

**AMV Studio AI** est un logiciel de montage pour Windows et Linux. Retrouvez un plan dans un épisode, calez la coupe sur la musique et exportez votre AMV en MP4. Vous pouvez tout monter à la main. Si vous voulez essayer un autre découpage, le Studio IA en propose un à partir de vos vidéos.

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

## Last Train, du dérushage au MP4

Dans les 24 secondes de vidéo source, le train passe sur un pont et se reflète dans l’œil d’une voyageuse. Le montage final dure neuf secondes. Regardez comment on passe d’un plan à l’autre.

[![Last Train. Télécharger la démo en français, 48 secondes.](docs/brand/preview-fr.webp)](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-fr.mp4)

[**Télécharger la vidéo** · MP4 · 48 s](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-fr.mp4) &nbsp; · &nbsp; [**Télécharger le projet modifiable** · ZIP · 10,6 Mo](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/Last-Train.zip) &nbsp; · &nbsp; [Suivre le guide](docs/FIRST_EDIT.fr.md)

Décompressez le ZIP. Gardez les trois fichiers ensemble et ouvrez `Last-Train.amvproj` depuis l’accueil. Le montage est prêt à lire et à modifier, sans modèle à installer.

<details>
<summary>Retrouver une étape de la vidéo, du dérushage à l’export</summary>

| Dans la vidéo | À essayer dans l’application |
| --- | --- |
| 00:04 · Dérushage | Analysez `Last-Train.mp4` avec **Détecter les plans**. Cliquez sur la deuxième vignette pour revoir le reflet. |
| 00:13 · Studio IA | Dans un projet vide, choisissez `Last-Train.wav` et cochez la vidéo. Réglez le rythme des coupes dans **Direction artistique**, puis cliquez sur **Créer le montage**. |
| 00:24 · Plan sélectionné | Verrouillez le plan à garder avant d’essayer une variante. **Ajouter au montage** place le résultat et sa musique après le dernier clip. |
| 00:29 · Montage | Regardez la coupe entre le train et le reflet, image par image avec `←` et `→`. |
| 00:34 · Export | Enregistrez le projet, puis exportez avec le son en AAC. Le clip final commence à 00:39 dans la vidéo. |

Les écrans du Studio montrent un découpage préparé pour l’exercice. La dernière séquence est le rendu du projet fourni. [Comment la démo a été réalisée](docs/PROJECT_OVERVIEW.md#last-train)

</details>

### À quel moment couper ?

[Écouter les trois raccords · MP4 · 9 s](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/three-cuts.mp4)

A, B ou C ? Écoutez le coup de caisse claire au milieu de chaque passage. Dans quelle version le reflet apparaît-il pile à cet instant ?

<details>
<summary>Voir la réponse au ralenti</summary>

Dans la **version C**, le reflet apparaît à 1,50 s, à l’image 45. Dans A, il arrive six images avant le coup. Dans B, on voit encore le pont quand la caisse claire résonne.

![Au ralenti, la ligne verte passe sur la coupe A à l’image 39, C à 45 et B à 51. À gauche, chaque lecteur montre le plan en cours.](docs/brand/timing.webp)

À 30 images par seconde, six images font un cinquième de seconde. Pour essayer un décalage plus discret, [refaites le raccord](docs/FIRST_EDIT.fr.md) deux images plus tôt. Gardez la musique en place.

</details>

## Que faut-il installer ?

Au premier lancement, choisissez **Montage essentiel**. Vous pourrez ajouter les autres outils dans **Paramètres → Configuration**. Une fois les outils vidéo installés, vous pouvez monter et exporter hors ligne, même sans carte graphique dédiée.

| Je veux… | Ce qu’il me faut |
| --- | --- |
| Monter et exporter en MP4 | FFmpeg et FFprobe en version 6.0 ou plus récente, avec les codecs nécessaires. L’application peut vous aider à les installer. |
| Trouver le rythme et détecter les coupes | L’analyse musicale intégrée et FFmpeg suffisent pour commencer. Librosa, OpenCV et TransNetV2 sont facultatifs. |
| Chercher un plan en le décrivant | SigLIP 2 fonctionne sur processeur ou sur carte NVIDIA compatible. WD Tagger ajoute des mots-clés. |
| Demander une retouche à l’agent local | Qwen3.5 9B et son module d’analyse d’images occupent environ 6,24 Gio sur disque, hors outils supplémentaires. Sous Windows, l’agent fonctionne sur processeur ou carte NVIDIA compatible. Sous Linux, cette version utilise le processeur. |

Il n’y a pas encore de minimum de mémoire validé pour tous les usages. Les performances dépendent du matériel et des modèles choisis. [Installation et dépannage](docs/INSTALLATION.md) · [Mesures sur des projets de test](docs/PROJECT_OVERVIEW.md#recorded-measurements)

## Quelle version choisir ?

Les liens en haut de page installent la **0.2.2-alpha.1**. Vous pouvez déjà monter sur plusieurs pistes, détecter les coupes, chercher un plan par description et modifier une proposition du Studio. Relisez le montage avant l’export. Une action brève peut passer inaperçue ou un raccord tomber au mauvais moment.

La **0.2.3 est en développement** sur la branche `main`. Si vous la compilez, cliquez sur **Essayer la démo · 16 s** à l’accueil pour ouvrir [Ligne de nuit](docs/MONTAGE_PRATIQUE.md). Vous trouverez Beat This! dans **Paramètres → Analyse musicale**. Dans la 0.2.2, **Vérifier Beat This!** contrôle une installation existante. Le bouton **Installer Beat This!** et la démo intégrée arrivent en 0.2.3.

La 0.2.3 permet aussi d’exporter la timeline en XML ou en OpenTimelineIO. Pour DaVinci Resolve, choisissez le XML. Lors de nos essais en OTIO, Resolve a associé un plan au ralenti au mauvais fichier.

Nous vérifions aussi la détection des flashes et des fondus, le temps d’ouverture des projets et la réutilisation des analyses. Le suivi d’un personnage d’un plan à l’autre et la comparaison de raccords sur un même passage restent à l’étude.

La version Linux cible Ubuntu 24.04 x64. Les partages réseau Windows ne sont pas pris en charge. Consultez les [limites connues et l’avis GLib sous Linux](SECURITY.md).

## Aide et crédits

Un souci de lecture ou d’export ? [Signalez le bug](https://github.com/yumeruw/amv-studio-ai-preview/issues) en précisant la version, votre système et les étapes pour reproduire le problème. Retirez les chemins personnels et les médias privés. Pour une faille de sécurité, suivez la [procédure privée](SECURITY.md).

**Yumeruw** a créé AMV Studio AI. Les analyses et l’agent fonctionnent sur votre machine. Les installations facultatives et les mises à jour utilisent Internet. Vous pouvez monétiser vos montages si vous disposez des droits sur les médias. La redistribution du logiciel est soumise aux conditions de la [licence](LICENSE).

[Confidentialité](docs/PRIVACY.md) · [Architecture](docs/PROJECT_OVERVIEW.md) · [Notices tierces](THIRD_PARTY_NOTICES.md) · [Sources et notices de la version](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/THIRD-PARTY-NOTICES.zip)
