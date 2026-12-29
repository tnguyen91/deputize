import { build } from "esbuild";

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
console.log(`Built ${outfile}.`);
