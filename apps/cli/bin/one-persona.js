#!/usr/bin/env node
// One Persona v2 unified CLI entrypoint.
import { runCli } from "../dist/cli.js";

runCli(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
