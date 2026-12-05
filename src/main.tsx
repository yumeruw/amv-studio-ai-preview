import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import App from "./App";
import DerushConsentDialog from "./DerushConsentDialog";
import { preventBrowserContextMenu } from "./nativeUiInteractions";
import { LocaleProvider } from "./LocaleProvider";
import "./ControlStyles.css";

document.addEventListener("contextmenu", preventBrowserContextMenu);

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error('Élément racine "root" introuvable.');
}

const consentWindow = '__TAURI_INTERNALS__' in window && getCurrentWebviewWindow().label.startsWith('derush-consent-');

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    {consentWindow ? <DerushConsentDialog /> : <LocaleProvider><App /></LocaleProvider>}
  </React.StrictMode>,
);
