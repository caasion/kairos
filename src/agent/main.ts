// Entry point bundled to dist/kairos-cli.cjs (esbuild.cli.mjs). See cli.ts.

import { run } from "./cli";

const { code, out } = run(process.argv.slice(2));
process.stdout.write(JSON.stringify(out, null, 1) + "\n");
process.exitCode = code;
