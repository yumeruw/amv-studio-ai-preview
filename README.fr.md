<p align="center"><img src="src/assets/branding/amv-studio-logo.png" alt="AMV Studio AI" width="228"></p>

# AMV Studio AI

<p>
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.2-alpha.1"><img alt="Version v0.2.2-alpha.1" src="https://img.shields.io/badge/version-v0.2.2--alpha.1-orange"></a>
  <img alt="Windows et Linux" src="https://img.shields.io/badge/systèmes-Windows%20%7C%20Linux-536878">
  <img alt="Tauri 2" src="https://img.shields.io/badge/application-Tauri%202-24C8DB">
  <img alt="React et TypeScript" src="https://img.shields.io/badge/interface-React%20%2B%20TypeScript-3178C6">
  <img alt="Moteur Rust" src="https://img.shields.io/badge/moteur-Rust-B7410E">
  <img alt="IA locale" src="https://img.shields.io/badge/IA-modèles%20locaux-6B4EFF">
</p>

[English](README.md) · [Installation](docs/INSTALLATION.md) · [Architecture](docs/PROJECT_OVERVIEW.md) · [Confidentialité](docs/PRIVACY.md)

AMV Studio AI est un éditeur de vidéoclips d’animation. Il réunit une timeline multipiste, le dérushage et un agent de montage local facultatif. Le projet est né d’une passion pour les AMV : l’idée est de simplifier la recherche et l’organisation des plans tout en laissant les choix créatifs et le montage final entre les mains de l’utilisateur.

Le montage, les analyses et les calculs des modèles s’exécutent sur votre ordinateur. Certains composants facultatifs nécessitent une connexion pour leur installation ou leur mise à jour. Le logiciel est en préversion alpha expérimentale ; ses résultats doivent être vérifiés.

<p align="center"><img src="docs/brand/ubuntu-home.webp" alt="Capture existante de l’écran d’accueil d’AMV Studio AI" width="960"></p>

*Capture publique de l’écran d’accueil. Le [guide d’architecture et de démonstration](docs/PROJECT_OVERVIEW.md) explique comment les médias, les analyses et l’agent local alimentent une timeline modifiable.*

## Sommaire

- [Télécharger la v0.2.2-alpha.1](#télécharger-la-v022-alpha1)
- [Fonctionnalités](#fonctionnalités)
- [Analyses et IA locale](#analyses-et-ia-locale)
- [Architecture et démonstration](docs/PROJECT_OVERVIEW.md)
- [Configuration et installation](#configuration-et-installation)
- [Confidentialité et sécurité](#confidentialité-et-sécurité)
- [Limites et feuille de route](#limites-et-feuille-de-route)
- [Technologies, crédits et aide](#technologies-crédits-et-aide)

## Télécharger la v0.2.2-alpha.1

| Système | Installateurs |
| --- | --- |
| Windows x64 | [EXE](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_x64-setup.exe) · [MSI](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_x64_en-US.msi) |
| Ubuntu 24.04 x64 | [DEB](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_amd64.deb) · [AppImage](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_amd64.AppImage) |

[Notes de version](CHANGELOG.md#022-alpha1) · [Empreintes SHA-256](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/SHA256SUMS.txt) · [Notices et sources tierces](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/THIRD-PARTY-NOTICES.zip)

**Note Windows Defender.** D’anciennes versions Microsoft Defender ont signalé l’exécutable Windows. La détection ne s’est pas reproduite après l’actualisation des définitions. Il s’agit probablement d’un faux positif, mais Microsoft ne l’a pas confirmé officiellement. Les installateurs Windows ne portent pas de signature Authenticode : Windows peut afficher un avertissement indiquant un éditeur inconnu. Séparément, Tauri vérifie la signature cryptographique et la version des mises à jour automatiques ; cette signature ne s’applique pas aux installateurs. [Guide d’installation](docs/INSTALLATION.md).

## Fonctionnalités

### Monter sur plusieurs pistes

Créez ou rouvrez un projet `.amvproj`, importez des vidéos, des sons et des images fixes, puis assemblez et découpez les clips sur plusieurs pistes. Prévisualisez le montage, ajustez le son, utilisez des proxys pour les workflows compatibles et exportez un MP4 local avec FFmpeg. L’encodage logiciel utilise le processeur ; l’encodage matériel dépend de l’équipement et de la compilation FFmpeg disponibles.

### Préparer un montage dans le Studio IA

Le Studio IA combine un guide musical, des vidéos choisies et une direction artistique par passage pour proposer un montage modifiable. Examinez le résultat avant son transfert vers Montage. Le Studio peut réutiliser les index compatibles déjà présents dans la bibliothèque persistante au lieu de refaire les analyses.

L’agent local facultatif peut proposer un montage complet ou des retouches ciblées, examiner des images sélectionnées et préparer des changements à vérifier. Ses outils sont limités par l’éditeur et les autorisations de la session média. Ses propositions ne sont appliquées qu’après validation ; contrôlez vous-même les plans, le rythme et les raccords.

### Dérusher indépendamment d’un projet

Le Dérushage s’ouvre depuis l’accueil sans projet. Une analyse autorisée peut continuer pendant que vous passez d’un espace à l’autre. La bibliothèque persistante conserve, pour réutilisation entre projets et après redémarrage, les index compatibles de coupes, mesures visuelles, étiquettes et recherche sémantique. Sélectionner une source dans le catalogue n’autorise pas à lire le média : l’application demande l’accès lorsque l’action en a besoin.

## Analyses et IA locale

| Composant | Rôle | Disponibilité |
| --- | --- | --- |
| FFmpeg `scdet` | Détection des changements de scène | Outils FFmpeg compatibles |
| AMV Tools classique | Détection visuelle des coupes et mesures Search+, avec OpenCV | Pack d’analyse visuelle facultatif |
| TransNetV2 hybride | Ajoute le modèle TransNetV2 au détecteur visuel | Poids officiels téléchargeables à la demande, vérifiés et convertis localement ; processeur ou NVIDIA CUDA compatible |
| Search+ | Mesures visuelles pour filtrer et comparer les plans | Pack OpenCV ; ce n’est pas un modèle génératif |
| SigLIP 2 NaFlex | Recherche sémantique de plans à partir d’une description | Modèle et moteur facultatifs, calcul local |
| WD Tagger | Ajoute des étiquettes visuelles avec ViT v3 ou EVA02 Large v3 | Modèles facultatifs, calcul local |
| Analyse musicale | L’analyse Rust intégrée estime les temps et l’énergie ; Librosa ajoute des méthodes facultatives | Locale ; Librosa s’installe séparément |
| Beat This! | Suivi expérimental des temps | Installation locale séparée ; le pack public n’est pas encore qualifié |
| Qwen3.5 9B + llama.cpp | Agent de montage multimodal facultatif, capable d’examiner des images choisies | Téléchargé pour le processeur ou CUDA compatible ; modèle et projecteur occupent environ 6,24 Gio avant le moteur et ses besoins mémoire |

L’installation d’un module facultatif télécharge ses modèles depuis leurs fournisseurs d’origine. Le montage et l’inférence ne nécessitent pas de service d’IA dans le cloud. CUDA dépend du moteur concerné, du pilote, de la carte et de la mémoire disponible ; la prise en charge par un module ne garantit pas celle des autres.

## Configuration et installation

Les installateurs publiés ciblent **Windows x64** et **Ubuntu 24.04 x64**. Il n’existe pas de minimum confirmé de RAM ou de mémoire graphique adapté à toutes les tâches. Le montage manuel et l’export logiciel peuvent fonctionner sur processeur dès que FFmpeg et FFprobe compatibles sont disponibles. Les modèles volumineux et les vidéos haute définition demandent davantage de mémoire. L’accélération graphique reste facultative et dépend de la configuration.

**Installation graphique :** sous Windows, lancez l’EXE ou le MSI ; l’installateur prend en charge la configuration de WebView2. Sous Ubuntu, ouvrez le DEB avec un gestionnaire qui résout ses dépendances, ou installez les bibliothèques nécessaires à l’AppImage et autorisez son exécution. Le DEB simplifie la résolution des dépendances Linux.

**Terminal Windows (PowerShell) :** ces commandes téléchargent l’EXE officiel, vérifient son empreinte SHA-256 avec le fichier fourni par la release, puis le lancent.

```powershell
$release = 'https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1'
$asset = 'amv-studio-ai_0.2.2_x64-setup.exe'
Invoke-WebRequest "$release/$asset" -OutFile $asset
Invoke-WebRequest "$release/SHA256SUMS.txt" -OutFile 'SHA256SUMS.txt'
$row = Get-Content -LiteralPath 'SHA256SUMS.txt' | Where-Object { $_ -match ('^[a-f0-9]{64}\s+\*?' + [regex]::Escape($asset) + '$') }
if (-not $row -or (Get-FileHash $asset -Algorithm SHA256).Hash -ne $row.Substring(0, 64)) { throw 'SHA-256 mismatch' }
Start-Process (Join-Path (Get-Location) $asset)
```

**Terminal Ubuntu :** le DEB est contrôlé avant son installation par APT.

```bash
set -e
release=https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1
asset=amv-studio-ai_0.2.2_amd64.deb
curl -fLO "$release/$asset"
curl -fLo SHA256SUMS.txt "$release/SHA256SUMS.txt"
tr -d '\r' < SHA256SUMS.txt | awk -v file="$asset" '$2 == file || $2 == "*" file { print; found=1 } END { if (!found) exit 1 }' > AMV-SHA256SUM.txt
sha256sum --check AMV-SHA256SUM.txt
sudo apt install "./$asset"
```

L’[guide d’installation bilingue](docs/INSTALLATION.md) décrit également l’AppImage, les modules facultatifs, le dépannage et la compilation depuis les sources avec les prérequis et commandes. Les technologies principales sont Tauri 2, React, TypeScript, Rust, FFmpeg et des processus Python facultatifs. L’[aperçu de l’architecture](docs/PROJECT_OVERVIEW.md) détaille leur rôle et présente des mesures réelles de développement avec leurs limites.

## Confidentialité et sécurité

Les projets enregistrent des références aux médias, qui restent à leur emplacement. Les analyses, index, aperçus, proxys, copies de récupération et modèles facultatifs sont stockés localement. L’agent fonctionne comme un processus local et reçoit des images sélectionnées dans les sources autorisées de la session active. Un processus local peut néanmoins lire les fichiers auxquels le compte Windows ou Linux a accès.

La configuration des modules facultatifs contacte des services tels que GitHub, Hugging Face et les index de paquets Python. Les vérifications de mise à jour contactent GitHub. Ces connexions transmettent les métadonnées ordinaires des requêtes et téléchargements. Consultez [Confidentialité et données locales](docs/PRIVACY.md), les [signalements et risques connus](SECURITY.md) et les [notices tierces](THIRD_PARTY_NOTICES.md) avant toute redistribution.

## Limites et feuille de route

Le logiciel est en alpha. La détection peut manquer une action brève ; les étiquettes sémantiques et les choix de l’agent peuvent être inexacts ; l’analyse musicale et les raccords doivent être contrôlés à l’écoute et à l’image. La lecture dépend des codecs du système. L’accélération varie selon les pilotes et les moteurs installés. Les paquets Linux ciblent Ubuntu 24.04 ; d’autres distributions peuvent demander des bibliothèques supplémentaires. Les partages réseau Windows ne sont pas pris en charge. La [politique de sécurité](SECURITY.md) décrit les limites propres aux chemins sur chaque système et l’avis GLib encore ouvert sous Linux.

La feuille de route actuelle vise à élargir la qualification sur différentes configurations matérielles et médias Windows/Linux, à améliorer l’évaluation de la continuité et de la cohérence des personnages, et à préciser la révision et le remplacement de plans individuels. Ce sont des orientations, pas des dates de livraison.

**Exemples de performances mesurées.** Lors de deux essais de développement sous Windows avec une GeForce RTX 4070 Ti SUPER, Qwen3.5 9B avec CUDA a examiné et remplacé un plan en 29,4 secondes (quatre appels d’outils de l’agent). Une proposition de 19 plans a pris 40,6 secondes ; la retouche d’un passage a ensuite pris 26,6 secondes. La VRAM totale a culminé à 8 741 Mio pendant le premier essai et à 10 730 Mio pendant le second. Les deux essais utilisaient des extraits de *Sintel*. Ce sont des mesures ponctuelles, ni des exigences minimales ni une garantie générale de performance. [Contexte des mesures](docs/PROJECT_OVERVIEW.md#recorded-measurements).

## Technologies, crédits et aide

AMV Studio AI a été créé par Yumeruw comme projet consacré aux AMV. Tauri 2 fournit l’application de bureau ; React et TypeScript composent l’interface ; Rust gère les projets, autorisations, outils multimédias et processus de calcul. FFmpeg analyse et rend les médias. Des composants Python facultatifs complètent les analyses visuelles, sémantiques et musicales. Voir l’[architecture](docs/PROJECT_OVERVIEW.md) et les [notices tierces](THIRD_PARTY_NOTICES.md).

La licence à source consultable du projet autorise le montage et la monétisation de vos vidéos ; la redistribution commerciale du logiciel nécessite une autorisation. Les composants AMV Tools conservent leur licence MIT. La licence du projet ne donne aucun droit sur les extraits d’anime, la musique, les poids des modèles ou les marques du projet. Consultez [LICENSE](LICENSE) et les [notices tierces](THIRD_PARTY_NOTICES.md).

Signalez les bugs reproductibles dans le [suivi public](https://github.com/yumeruw/amv-studio-ai-preview/issues). Pour un problème de sécurité, utilisez la procédure privée de [SECURITY.md](SECURITY.md), et non une issue publique. Retirez les chemins personnels, identifiants et médias privés de tout signalement.
