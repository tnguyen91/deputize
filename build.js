import { packExtension } from "@anthropic-ai/mcpb";
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";

const outfile = "dist/deputize.mjs";
const { metafile } = await build({
  entryPoints: ["src/server.js"],
  outfile,
  bundle: true,
  metafile: true,
  platform: "node",
  target: "node18.19",
  format: "esm",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});

// The licenses of the bundled libraries require their notices in every copy.
const libraries = new Set(Object.keys(metafile.inputs).flatMap((file) => file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/) ?? []));
const notices = [...libraries].sort().map((folder) => {
  const { name, version } = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"));
  return `${name} ${version}\n\n${fs.readFileSync(path.join(folder, "LICENSE"), "utf8")}`;
});

// Pack the manifest, the license texts and the same bundle that runs over HTTP.
const extensionPath = fs.mkdtempSync("dist/extension-");
try {
  fs.copyFileSync("extension/manifest.json", path.join(extensionPath, "manifest.json"));
  fs.copyFileSync(outfile, path.join(extensionPath, "deputize.mjs"));
  fs.copyFileSync("LICENSE", path.join(extensionPath, "LICENSE"));
  fs.writeFileSync(path.join(extensionPath, "THIRD-PARTY-LICENSES.txt"), notices.join("\n\n---\n\n"));
  if (!await packExtension({ extensionPath, outputPath: "dist/deputize.mcpb", silent: true })) {
    throw new Error("Packaging failed. Check the manifest and dist folder, then run npm run build again.");
  }
} finally {
  fs.rmSync(extensionPath, { recursive: true, force: true });
}
console.log("Built dist/deputize.mjs and dist/deputize.mcpb.");
