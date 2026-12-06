# Privacy and local data

AMV STUDIO AI keeps source files on the machine and references them by path in the project. Recovery files can contain a copy of the project document. Recent project information, analysis indexes, media previews, proxies, and installed modules occupy local application storage. A linked file on a network drive can still be accessed by the operating system over the network.

The agent processes requests and selected frames through a local inference process bound to the loopback interface. The application supplies frames from the active session’s authorized sources. The conversation and pending edits are held in memory during the session. Temporary inference files may remain after an unexpected shutdown. External media tools and analysis workers run as the signed-in user.

On Linux, WebKit reads authorized audio and video through opaque URLs on the app’s loopback interface. The app checks file authorization again for every read. The URLs are local to the running process.

Optional installations contact upstream services such as GitHub, Hugging Face and Python or PyTorch package indexes. The services receive ordinary connection and download metadata. The application’s media and inference paths do not send projects or clips to those providers. WebView2 provisioning, system libraries and network shares have their own behavior. Building from source contacts package registries when dependencies are absent.

Update checks contact the public GitHub release feed and can be disabled at startup in **Settings → Updates**. When you choose to download an update, the app contacts the release asset service. The requests contain no project document or footage.

Check storage usage and remove optional modules in Settings where removal is offered. Before deleting any file referenced by a project, verify that it is not the only copy of a source or recovered audio file. Before sharing a project, crash log or screenshot, check filenames, absolute paths and any content displayed.

Le montage et les calculs des modèles s’exécutent sur l’ordinateur. Les projets et les copies de récupération peuvent contenir des chemins locaux. Les installations facultatives contactent les fournisseurs de modèles et de moteurs. La recherche de mises à jour contacte GitHub et peut être désactivée au démarrage. Vérifiez le contenu des fichiers, journaux et captures avant de les transmettre.
