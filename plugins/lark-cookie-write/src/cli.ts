/**
 * CLI entry: `node dist/cli.js` runs the lark-cookie-write stdio plugin.
 */
import { runCookieWritePlugin } from "./index.js";

const server = runCookieWritePlugin();
server.closed.then(() => process.exit(0));
