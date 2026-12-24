/**
 * CLI entry: `node dist/cli.js` runs the lark-cookie-write stdio plugin.
 *
 * P0-4: SIGINT / SIGTERM trigger the graceful shutdown path, which via
 * `server.shutdown()` runs the `onShutdown` hook and tears down any spawned
 * browser process group (never orphaning Chrome on a signal-killed host).
 */
import { runCookieWritePlugin } from "./index.js";

const server = runCookieWritePlugin();
server.closed.then(() => process.exit(0));

let signalHandling = false;
const handleSignal = (): void => {
  if (signalHandling) return;
  signalHandling = true;
  // `server.shutdown()` is idempotent: it runs the onShutdown hook (tearing
  // down any spawned browser process group) and resolves `server.closed`,
  // which exits the process with code 0. The hard timer is a fuse in case a
  // teardown hangs.
  try {
    server.shutdown();
  } catch {
    process.exit(1);
  }
  const fuse = setTimeout(() => process.exit(1), 3_000);
  fuse.unref?.();
};

process.once("SIGINT", handleSignal);
process.once("SIGTERM", handleSignal);
