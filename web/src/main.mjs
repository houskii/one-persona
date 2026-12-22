/**
 * Native ES Module entrypoint for the one-persona Web Workbench (zero-build).
 */

import { mountMultiSourceChannels } from "./channels.mjs";

function boot() {
  mountMultiSourceChannels();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true });
} else {
  boot();
}
