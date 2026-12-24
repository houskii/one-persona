/**
 * @one-persona/lark-cookie-write — lark cookie write driver plugin.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { PluginManifest } from "@one-persona/protocol";
import { runStdioPlugin, type StdioPluginHandlers, type StdioPluginServer } from "@one-persona/plugin-sdk";

import { createCookieWriteRuntime, type CookieWriteOptions } from "./plugin.js";

export * from "./plugin.js";

const here = dirname(fileURLToPath(import.meta.url));

/** Load the shipped `one-persona-plugin.json` manifest. */
export function loadManifest(): PluginManifest {
  const manifestPath = resolve(here, "..", "one-persona-plugin.json");
  return JSON.parse(readFileSync(manifestPath, "utf8")) as PluginManifest;
}

/** Build SDK handlers backed by a cookie-write runtime. */
export function createCookieWriteHandlers(options: CookieWriteOptions = {}): StdioPluginHandlers {
  const runtime = createCookieWriteRuntime(options);
  return {
    onInitialize: (init) => runtime.onInitialize(init),
    listActions: () => runtime.listActions(),
    previewAction: (name, args) => runtime.previewAction(name, args),
    executeAction: (params) => runtime.executeAction(params),
    health: () => runtime.health(),
    onShutdown: () => runtime.shutdown(),
  };
}

/** Create + start the stdio plugin server (used by the CLI and tests). */
export function runCookieWritePlugin(options: CookieWriteOptions = {}): StdioPluginServer {
  const manifest = loadManifest();
  return runStdioPlugin({ manifest, handlers: createCookieWriteHandlers(options) });
}
