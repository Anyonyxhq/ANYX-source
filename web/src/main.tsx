import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
// Fonts are bundled and served from this site: no request goes to a font CDN.
import "@fontsource-variable/bitcount-grid-double/full.css";
import "@fontsource-variable/geist/wght.css";
import "@fontsource-variable/geist-mono/wght.css";
import "./styles.css";
import { initMotion } from "./motion/motion";
import { enableMotionClass } from "./motion/reveal";
import { upgradeLegacyHash } from "./lib/hooks";

upgradeLegacyHash();
initMotion();
enableMotionClass();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
