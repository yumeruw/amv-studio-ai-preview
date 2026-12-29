# Monter deux plans sur la musique

[English](FIRST_EDIT.md) · [Retour à AMV Studio AI](../README.fr.md) · [Installation sous Windows](INSTALLATION.md#windows-desktop-installation) ou [Ubuntu](INSTALLATION.md#linux-desktop-installation)

Le train traverse le pont au coucher du soleil. Sur un coup de caisse claire, on passe au regard de la voyageuse. Pour refaire ce raccord, téléchargez les deux plans muets de quatre secondes et choisissez un morceau que vous avez le droit d’utiliser. Prenez un passage où la batterie s’entend bien.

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

Ouvrez **Dérushage** depuis le projet. Cliquez sur **Ajouter des vidéos…**, cochez uniquement **Détecter les plans** et choisissez **FFmpeg** dans **Réglages avancés**. Cliquez sur **Lancer l’analyse**.

Cliquez sur une vignette pour revoir l’extrait, puis sur **Ajouter le plan au montage**. Ce bouton apparaît uniquement quand vous ouvrez le Dérushage depuis un projet. Depuis l’accueil, vous pouvez parcourir les plans sans avoir de montage ouvert.

![Les plans de Last Train dans le Dérushage, avec l’extrait sélectionné](brand/shots-fr.webp)

## Essayer un autre découpage avec le Studio IA

Pour comparer les deux versions, créez un second projet. **Ajouter au montage** place la proposition et sa musique après le dernier clip de la timeline.

Pour un morceau plus long, prévoyez davantage de vidéos. Dans le **Studio IA**, cliquez sur **Choisir un fichier…** pour ouvrir votre morceau. Si Librosa est indisponible, sélectionnez **Analyse intégrée (Rust)**. Dans **Vidéos à utiliser**, cochez les vidéos qui vous intéressent ou ajoutez-en avec **Fichiers…**.

Une fois l’analyse terminée et les vidéos sélectionnées, cliquez sur **Créer le montage**. Regardez à quel moment le Studio change de plan. Cliquez sur **Essayer une variante** pour voir une autre proposition ou sur **Ajouter au montage** pour reprendre les coupes à la main. L’export utilise les clips présents dans *Montage*.

![La musique et les plans proposés pour Last Train dans le Studio IA](brand/studio-fr.webp)
