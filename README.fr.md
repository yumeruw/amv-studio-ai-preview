<p align="center"><img src="src/assets/branding/amv-studio-logo.png" alt="AMV Studio AI" width="228"></p>

# AMV Studio AI

[Read in English](README.md)

Montez un vidéoclip d’animation à partir de vidéos et de musique que vous avez le droit d’utiliser. AMV Studio AI fonctionne sous Windows et Linux. Le montage, les analyses et les calculs des modèles s’exécutent sur votre ordinateur.

## Télécharger la version v0.2.1-alpha.1

| Système | Installateurs |
| --- | --- |
| Windows x64 | [EXE](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/amv-studio-ai_0.2.1_x64-setup.exe) · [MSI](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/amv-studio-ai_0.2.1_x64_en-US.msi) |
| Ubuntu 24.04 x64 | [DEB](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/amv-studio-ai_0.2.1_amd64.deb) · [AppImage](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/amv-studio-ai_0.2.1_amd64.AppImage) |

[Notes de version](CHANGELOG.md#021-alpha1) · [Empreintes SHA-256](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/SHA256SUMS.txt) · [Notices et sources tierces](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/THIRD-PARTY-NOTICES.zip)

Les installateurs Windows ne portent pas de signature Authenticode. Windows peut donc signaler un éditeur inconnu. Indépendamment de cette signature Windows, Tauri vérifie la signature cryptographique de chaque mise à jour et sa correspondance avec la version annoncée. [Installation et mises à jour](docs/INSTALLATION.md)

La distribution de la v0.2.2-alpha.1 est temporairement suspendue pendant l’examen d’une détection Windows Defender qui pourrait être erronée.

## Monter un AMV dans la version disponible

- **Montage.** Ouvrez l’éditeur pour commencer un brouillon ou ouvrez un projet existant. Importez vidéos, sons et images fixes, puis assemblez-les sur plusieurs pistes. Découpez les clips, ajustez le son, utilisez des copies de travail allégées et exportez en MP4 avec FFmpeg. L’encodage logiciel fonctionne sur le processeur. L’encodage matériel dépend de votre équipement.
- **Studio IA.** Analysez le morceau, choisissez des vidéos dans la bibliothèque et définissez la direction artistique par passage. Revoyez le montage proposé avant de l’ajouter aux pistes. L’agent local facultatif peut proposer un montage ou des retouches ciblées. Vérifiez les plans, le rythme et les raccords avant d’appliquer ses propositions.
- **Dérushage.** Ouvrez-le depuis l’éditeur. Sa bibliothèque persistante conserve les analyses compatibles entre les projets et après redémarrage. L’accès aux médias source reste soumis à autorisation.

## Détection et analyses

| Outil | Rôle |
| --- | --- |
| FFmpeg `scdet` | Détecte les changements de plan avec les outils multimédias de base. |
| AMV Tools classique | Détecte les coupes avec le module visuel facultatif et OpenCV. |
| Search+, SigLIP 2 et WD Tagger | Search+ mesure des caractéristiques visuelles. SigLIP 2 retrouve des plans à partir d’une description et WD Tagger ajoute des étiquettes. Ces deux modèles sont facultatifs. |
| Analyse musicale intégrée et Librosa | Repèrent les temps et estiment l’énergie du morceau localement. Librosa est facultatif. Beat This! reste expérimental et demande une installation locale compatible. |
| Qwen3.5 et llama.cpp | Font fonctionner l’agent de montage facultatif et lui permettent d’examiner des images choisies. Le modèle et son projecteur visuel occupent environ 6,24 Gio, hors moteur d’exécution. |

## Changements préparés pour la prochaine version

- Le Montage exige un fichier projet. Le Dérushage s’ouvre indépendamment depuis l’accueil et les analyses autorisées continuent pendant la navigation ou après la fermeture d’un projet.
- Le Studio affiche les sources de la bibliothèque persistante sans relancer leurs analyses et demande l’accès aux vidéos au moment de les lire. Les résultats visuels compatibles sont conservés quand les options changent. Un remplacement incomplet préserve le cache précédent.
- Le détecteur hybride propose le téléchargement facultatif des poids officiels de TransNetV2. L’application les vérifie et les convertit localement pour les configurations compatibles, sur processeur ou avec NVIDIA CUDA. L’agent local peut aussi démarrer avant la première recherche de mise à jour. [Notes complètes](CHANGELOG.md#022-alpha1)

## Installation et mises à jour

1. Sous Windows x64, lancez l’EXE ou le MSI. L’installateur prend en charge WebView2. AMV Studio AI réutilise FFmpeg et FFprobe s’ils sont compatibles, ou propose de les installer.
2. Sous Ubuntu 24.04 x64, ouvrez le DEB avec un gestionnaire qui résout les dépendances. Pour l’AppImage, installez les bibliothèques nécessaires et rendez le fichier exécutable.
3. Au premier lancement, **Montage essentiel** vérifie les outils multimédias. Les modules facultatifs s’installent et se réparent depuis les paramètres. Une fois les outils multimédias prêts, le montage manuel et l’export logiciel fonctionnent hors ligne.

Dans **Paramètres → Mises à jour**, activez la recherche au démarrage ou lancez-la manuellement. Vous pouvez lire les notes et choisir quand installer. Windows conserve le format installé. Sous Linux, l’application vérifie le DEB avant de l’enregistrer pour installation via le gestionnaire de paquets. [Guide détaillé](docs/INSTALLATION.md)

## Technologies et limites

Tauri relie l’interface React et TypeScript à Rust, qui gère les projets, les autorisations d’accès, FFmpeg et les processus locaux d’analyse. Des modules Python complètent les analyses musicales et visuelles. L’interface existe en français et en anglais. [Architecture](docs/PROJECT_OVERVIEW.md) · [Confidentialité et données locales](docs/PRIVACY.md)

Cette préversion expérimentale peut manquer une action brève ou proposer un raccord faible. Vérifiez la continuité, le rythme et le son avant l’export. L’accélération varie selon le pilote, le moteur et la mémoire disponible. Les paquets Linux ciblent Ubuntu 24.04. L’intégration au bureau et l’accélération matérielle varient selon la distribution.

La feuille de route couvre davantage de configurations Windows et Linux, l’évaluation de la continuité et de la reconnaissance des personnages, et la précision de la révision et du remplacement d’un plan.

## Licence et crédits

Créé par Yumeruw. La licence à source consultable autorise le montage et la monétisation de vos vidéos. La redistribution commerciale du logiciel exige une autorisation. Les composants d’AMV Tools conservent leur licence MIT. [Licence du projet](LICENSE) · [Notices tierces](THIRD_PARTY_NOTICES.md) · [Retours](CONTRIBUTING.md) · [Signalements de sécurité](SECURITY.md)
