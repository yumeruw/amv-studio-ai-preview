import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import App from "./App";
import { preventBrowserContextMenu } from "./nativeUiInteractions";
import { LocaleProvider } from "./LocaleProvider";
import "./ControlStyles.css";

document.addEventListener("contextmenu", preventBrowserContextMenu);

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error('Élément racine "root" introuvable.');
}

const isProgram = '__TAURI_INTERNALS__' in window && getCurrentWebviewWindow().label.startsWith('program-');
const ProgramDisplay = React.lazy(() => import('./ProgramDisplay'));

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <LocaleProvider>{isProgram ? <React.Suspense fallback={null}><ProgramDisplay /></React.Suspense> : <App />}</LocaleProvider>
  </React.StrictMode>,
);
