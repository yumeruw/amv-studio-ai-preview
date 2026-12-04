import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { preventBrowserContextMenu } from "./nativeUiInteractions";
import { LocaleProvider } from "./LocaleProvider";
import "./ControlStyles.css";

document.addEventListener("contextmenu", preventBrowserContextMenu);

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error('Élément racine "root" introuvable.');
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <LocaleProvider><App /></LocaleProvider>
  </React.StrictMode>,
);
