# Monter deux plans sur la musique

[English](FIRST_EDIT.md) · [Retour à AMV Studio AI](../README.fr.md) · [Installation sous Windows](INSTALLATION.md#windows-desktop-installation) ou [Ubuntu](INSTALLATION.md#linux-desktop-installation)

[Télécharger Last Train et ses médias (ZIP, 10,6 Mo)](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/Last-Train.zip)

Décompressez l’archive dans un dossier de votre choix. Depuis l’accueil, ouvrez `Last-Train.amvproj`. Gardez `Last-Train.mp4` et `Last-Train.wav` à côté du projet. Si l’application vous demande de les lire, vérifiez les noms avant d’autoriser l’accès.

Lancez la lecture avec `Espace`. Le premier raccord arrive à **1,50 s**, à l’image 45. Le train quitte le pont et réapparaît dans l’œil de la voyageuse. Le projet contient huit plans sur neuf secondes de musique. Vous pouvez déjà [exporter le clip](#exporter-le-mp4).

Pour refaire ce raccord à la main, créez un projet vide. Téléchargez les deux plans muets de quatre secondes ci-dessous. Utilisez `Last-Train.wav` ou un morceau que vous avez le droit d’utiliser, avec une batterie bien audible.

[Le train sur le pont · MP4](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/train.mp4) · [Le reflet dans l’œil · MP4](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/eye.mp4) · [Télécharger la démo complète](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-fr.mp4)

## Préparer le projet

Au premier lancement, choisissez **Montage essentiel**. Si l’application vous propose d’installer FFmpeg et FFprobe, cliquez sur **Installer et vérifier**. Vous pouvez faire tout l’exercice sans télécharger de modèle d’IA.

1. À l’accueil, cliquez sur **Créer ou ouvrir un projet**, puis **Nouveau projet**.
2. Donnez-lui un nom, cliquez sur **Créer le projet** et choisissez un dossier.
3. Dans la **Médiathèque**, cliquez sur **Importer des médias**. Sélectionnez les vidéos et la musique. Pour ajouter un autre fichier, utilisez le **+** à côté de *Médiathèque*.

Gardez vos fichiers à leur emplacement d’origine. Le projet `.amvproj` mémorise où les trouver.

![Le projet Last Train dans Montage, avec la médiathèque, l’aperçu et les pistes de la timeline](brand/edit-fr.webp)

## Faire tomber la coupe sur la caisse claire

1. Glissez la musique au début de la timeline, puis le plan large au même endroit sur une piste vidéo. Au besoin, cliquez sur le **+** à côté de *Timeline* et choisissez **Nouvelle piste vidéo**.
2. Sélectionnez le clip vidéo. Appuyez sur `Espace` pour lancer la lecture. Écoutez les trois premières secondes et faites une pause avec `Espace` au moment où vous entendez la caisse claire. Avec `←` et `→`, ajustez la position image par image. Cherchez le début du pic sur la piste audio.
3. Appuyez sur `Ctrl+B` pour couper le clip sélectionné. Cliquez sur la partie de droite et appuyez sur `Suppr`. La piste audio reste intacte.
4. Glissez le gros plan juste après le plan large, sur la même piste.

Relancez la lecture une seconde avant le raccord. Si le regard arrive un peu tard, essayez de faire apparaître le gros plan deux images plus tôt. Pour revenir sur une manipulation, utilisez `Ctrl+Z`.

Avec vos propres vidéos, vous pouvez couper les dialogues qui couvrent la musique. Faites un clic droit sur le clip vidéo et choisissez **Couper le son de ce clip**.

## Exporter le MP4

Vérifiez où finit la musique. Si elle dépasse la dernière image, placez la tête de lecture à la fin de la vidéo, sélectionnez le clip audio, puis coupez-le avec `Ctrl+B`. Supprimez la partie qui dépasse pour éviter une fin sur écran noir.

Enregistrez le projet avec `Ctrl+S`. Cliquez sur **Exporter**, gardez les réglages du projet et laissez l’audio sur **AAC**. Avec **Parcourir…**, choisissez un nouveau nom comme `Last Train 01.mp4`, puis cliquez sur **Lancer l’export**. Une fois l’export terminé, ouvrez le MP4 et réécoutez le raccord.

## Si vos deux plans sont dans une longue vidéo

Pour essayer avec les images de la démo, utilisez le fichier de 24 secondes `Last-Train.mp4` du ZIP. Il contient les huit plans avant montage.

Ouvrez **Dérushage** depuis le projet. Cliquez sur **Ajouter des vidéos…**, cochez uniquement **Détecter les plans** et choisissez **FFmpeg** dans **Réglages avancés**. Cliquez sur **Lancer l’analyse**.

Cliquez sur une vignette pour revoir l’extrait, puis sur **Ajouter le plan au montage**. Ce bouton apparaît uniquement quand vous ouvrez le Dérushage depuis un projet. Depuis l’accueil, vous pouvez parcourir les plans sans avoir de montage ouvert.

![Les plans de Last Train dans le Dérushage, avec l’extrait sélectionné](brand/shots-fr.webp)

## Essayer un autre découpage avec le Studio IA

Pour comparer les versions, créez un projet vide. **Ajouter au montage** place la proposition et sa musique après le dernier clip de la timeline.

Reprenez les deux médias du ZIP pour essayer. Pour un morceau plus long, prévoyez davantage de vidéos. Dans le **Studio IA**, cliquez sur **Choisir un fichier…** pour ouvrir votre morceau. Si Librosa est indisponible, sélectionnez **Analyse intégrée (Rust)**. Dans **Vidéos à utiliser**, cochez les vidéos qui vous intéressent ou ajoutez-en avec **Fichiers…**.

Dans **Direction artistique**, déplacez **Rythme des coupes** vers la droite si vous voulez plus de changements de plan. Une fois la musique analysée et la vidéo sélectionnée, cliquez sur **Créer le montage**. Le résultat peut différer de la vidéo de présentation.

Cliquez sur une vignette sous la musique, puis sur **Verrouiller** pour garder ce plan. Essayez une variante. Quand le rythme vous convient, cliquez sur **Ajouter au montage**. Ouvrez **Montage** et regardez la fin de la timeline pour retrouver les clips ajoutés. C’est cette timeline que l’application exporte.

![La musique et les plans proposés pour Last Train dans le Studio IA](brand/studio-fr.webp)
