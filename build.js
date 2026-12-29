import { packExtension } from "@anthropic-ai/mcpb";
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";

const outfile = "dist/deputize.mjs";
await build({
  entryPoints: ["src/server.js"],
  outfile,
  bundle: true,
  platform: "node",
  target: "node18.19",
  format: "esm",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});

// Pack only the manifest and the same bundle that runs over HTTP.
const extensionPath = fs.mkdtempSync("dist/extension-");
try {
  fs.copyFileSync("extension/manifest.json", path.join(extensionPath, "manifest.json"));
  fs.copyFileSync(outfile, path.join(extensionPath, "deputize.mjs"));
  if (!await packExtension({ extensionPath, outputPath: "dist/deputize.mcpb", silent: true })) {
    throw new Error("Packaging failed. Check the manifest and dist folder, then run npm run build again.");
  }
} finally {
  fs.rmSync(extensionPath, { recursive: true, force: true });
}
console.log("Built dist/deputize.mjs and dist/deputize.mcpb.");
