// Entry point bundled to dist/kairos-mcp.cjs (esbuild.cli.mjs). See mcp.ts.

import { main } from "./mcp";

main(process.argv.slice(2)).catch((e: unknown) => {
	process.stderr.write(`kairos-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
	process.exit(1);
});
