# Monter dans AMV Studio AI

Ce guide concerne la 0.2.3 en développement. Si vous utilisez la 0.2.2, ouvrez plutôt le [projet Last Train](https://github.com/yumeruw/amv-studio-ai-preview/blob/main/docs/FIRST_EDIT.fr.md).

Sur l’accueil, cliquez sur **Essayer la démo · 16 s**. Chaque clic crée une copie indépendante de **Ligne de nuit**. Pour reprendre votre montage, ouvrez votre copie dans **Projets récents**.

## Un premier montage en quatre gestes

1. **Gardez la musique en place.** Cliquez sur le cadenas de la piste A1. La piste continue de jouer pendant que vous remontez les images.
2. **Calez une coupe.** Activez **Rythme** avec **Maj+B**. Faites glisser le bord d’un clip vers un trait vert. Le magnétisme attire la coupe à proximité du trait. La détection utilise l’analyse intégrée hors ligne. Avec plusieurs musiques, sélectionnez le clip audio voulu avant d’activer Rythme.
3. **Posez un repère.** Placez la tête de lecture, appuyez sur **M** et donnez un nom au repère. Un clic sur le repère jaune y ramène la lecture. Un double-clic permet de le modifier.
4. **Recadrez le train.** Cliquez sur le clip qui commence à 3 s, puis sur **Inspecteur**. Déplacez l’image dans le lecteur ou réglez X et Y. **Ctrl+Z** annule tout le geste. Avec **F**, vérifiez le résultat en plein écran. **Échap** revient au montage.

## Couper, déplacer, revoir

| Action | Raccourci initial |
| --- | --- |
| Lire ou faire une pause | Espace ou K |
| Avancer ou reculer d’une image | → ou ←, maintenir pour accélérer |
| Aller à la coupe précédente ou suivante | ↑ ou ↓ |
| Avancer ou reculer de cinq secondes | L ou J |
| Découper à la tête de lecture | Ctrl+B |
| Passer à la lame ou revenir à la sélection | B ou V |
| Verrouiller ou déverrouiller la piste sélectionnée | Ctrl+Maj+L |
| Supprimer et rapprocher les clips suivants | Maj+Suppr |
| Laisser l’espace vide | Suppr |
| Rechercher une commande | Ctrl+K |

**Maj+Suppr** retire la durée des clips supprimés sur les pistes concernées. Les autres pistes gardent leur position. Les vides déjà présents restent en place. Pour préserver un raccord précis, vérifiez le résultat avant de poursuivre.

Choisissez le format **16:9**, **9:16** ou **1:1** à la création du projet. Dans l’inspecteur, **Ajuster** montre l’image entière et **Remplir** couvre le cadre. Le zoom, la rotation, l’opacité et la position suivent le clip jusqu’à l’export MP4.

Pour accélérer un plan dans le film, modifiez sa **Vitesse** dans l’inspecteur, de 25 à 400 %. Le logiciel conserve le passage source et adapte la durée sur la timeline. Si un ralenti déborde sur le plan suivant, libérez d’abord de la place. Le sélecteur de vitesse sous le lecteur sert uniquement à revoir le montage.

Pour un retour vidéo séparé, activez le bureau étendu et choisissez **Affichage → Montage sur le deuxième écran**. Le logiciel utilise le premier autre écran détecté. Le son reste sur le lecteur principal. Échap ou un double-clic dans la fenêtre secondaire la ferme. Réduire la fenêtre principale met le montage en pause.

## Préparer le montage dans Studio IA

Si la lecture saccade, ouvrez **Qualité de l’aperçu**. Essayez **480p** sur un petit écran ou **720p** pour mieux voir les détails. **Auto** suit la taille du lecteur et la densité de l’écran. La première lecture peut utiliser l’original pendant que le logiciel prépare la copie légère. Quand elle est prête, le lecteur change de fichier sur le plan en cours. Si la préparation échoue, il vous le signale et garde l’original. Le réglage ne modifie ni vos sources ni la résolution d’export.

Pour comparer les temps détectés, ouvrez **Paramètres → Analyse musicale → Installer Beat This!**. Les deux modèles sont facultatifs. Une fois le test réussi, choisissez **Beat This!** dans le Studio et relancez l’analyse sur un morceau de 15 minutes maximum. Écoutez notamment les débuts de mesure avant de créer le montage.

## Sortir une vidéo ou reprendre le montage ailleurs

Dans **Studio IA**, appliquez d’abord la proposition au montage. **Exporter** reprend les clips de la timeline actuelle. Enregistrez le projet avant le premier export.

- **Vidéo MP4** produit un film à regarder. Gardez la résolution et la cadence du projet pour commencer. Le son AAC est réglé à 192 kbit/s et 48 kHz. Ouvrez **Réglages avancés** pour respecter un débit, une fréquence ou un encodeur imposés.
- **Timeline modifiable → Premiere Pro et DaVinci Resolve · XML** crée un fichier Final Cut Pro 7 XML. Choisissez un nom encore libre, puis lancez l’export. Dans Premiere Pro, importez le XML. Dans Resolve, utilisez la commande d’importation de timeline.
- **Timeline modifiable → OpenTimelineIO · OTIO** conserve le cadrage et le gain dans les métadonnées. Pour Resolve, privilégiez le XML. Lors de nos essais en OTIO, Resolve a relié un plan au ralenti au mauvais fichier.

Les fichiers XML et OTIO contiennent les chemins des sources utilisées, y compris les clips muets. Gardez les médias à leur emplacement. Si vous changez d’ordinateur, copiez aussi les sources et reliez-les dans le logiciel de destination. Évitez de publier ces fichiers tels quels si les chemins contiennent des informations privées.

Avant de continuer, comparez la première et la dernière coupe, les plans accélérés, le cadrage et les pistes son, surtout si les vidéos ont plusieurs langues. Les logiciels interprètent différemment les effets, les clips désactivés et les cadences mixtes. Un MP4 de référence permet de comparer le rendu.

## Choisir les analyses

Dans **Dérushage**, ajoutez un dossier ou cochez les vidéos de la bibliothèque. Choisissez ce que vous voulez faire, puis cliquez sur **Lancer l’analyse**.

| Votre objectif | Choix conseillé |
| --- | --- |
| Parcourir les scènes et commencer le montage au plus vite | **Plans seuls** |
| Repérer les passages calmes et les scènes d’action | **Plans et mouvement** |
| Chercher « un train de nuit », obtenir des mots-clés et repérer les cartons de texte | **Tout cocher** |

Vous pouvez aussi cocher chaque option séparément. Si les plans sont déjà découpés, gardez les mêmes réglages et ajoutez seulement les analyses qui vous intéressent. Le compteur indique combien de vidéos restent à traiter.

**Tout cocher** conserve le détecteur choisi. Pour utiliser TransNetV2, ouvrez **Réglages avancés → Détecteur → Hybride TransNetV2**. Laissez **Matériel** sur **Automatique** pour que le logiciel adapte le décodage à la vidéo et à votre ordinateur.

Un modèle manque ? Laissez les autres analyses se terminer. Cliquez sur **Configurer les modèles d’image**, installez le modèle indiqué et sélectionnez-le si c’est WD Tagger. Revenez au dérushage et relancez l’analyse. Après une interruption, procédez de la même façon avec les mêmes vidéos. Les résultats compatibles sont réutilisés.

## Retrouver des plans

Ouvrez **Dérushage** depuis le projet pour que le filtre **Inutilisés** tienne compte du montage. Survolez une vignette pour un aperçu muet. Gardez une scène dans **Favoris** ou réunissez plusieurs plans dans une collection. Ces choix sont conservés sur cet ordinateur.

- **Ctrl+clic** ajoute des plans à la sélection. **Maj+clic** sélectionne une plage. L’ajout groupé respecte l’ordre choisi. Si le groupe ne tient pas à la tête de lecture, il est placé en fin de piste. **Ctrl+Z** annule tout le lot.
- **Plans similaires** affiche en premier les plans qui ressemblent le plus au plan choisi. **Doublons possibles** propose des groupes à vérifier. La comparaison porte sur les vidéos ouvertes et autorisées. Les images trop uniformes peuvent être ignorées. Aucune scène n’est supprimée automatiquement.
- Pendant l’analyse, vous pouvez déjà cocher des plans. Pour atteindre une page précise, entrez son numéro et appuyez sur **Entrée**. **Échap** annule la saisie.
- **À vérifier** conserve à part les flashes, les inserts courts et les transitions incertaines. Regardez le passage au ralenti avec les images voisines. Un extrait retenu reste distinct des choix automatiques.

## Adapter l’espace de travail

Faites glisser le bord de la médiathèque ou le haut de la timeline. La taille est mémorisée localement. Un double-clic sur le séparateur rétablit sa taille initiale. **Affichage → Réinitialiser les panneaux** remet l’ensemble en place.

La loupe ouvre **Ctrl+K**. À l’accueil, cherchez aussi par nom de projet ou de dossier. Dans le montage, essayez « rotation », « raccourcis » ou « historique ». Le bouton clavier permet de changer les touches. Si la combinaison est déjà utilisée, l’éditeur indique par quelle commande.

Le bouton en forme de courbe ouvre **Tâches et notifications**. Il permet de suivre les analyses, de les interrompre quand c’est possible et de relire les 50 dernières notifications de la session. Dans les paramètres, **Avancé** affiche les réglages techniques. La recherche permet aussi de les retrouver depuis le mode simple.
