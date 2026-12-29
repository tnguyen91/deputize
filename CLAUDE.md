# Deputize

Use Node.js 18.19 or newer. Run `npm ci`, then `npm run build`.
`build.js` bundles `src/server.js` and `src/remote.js` into `dist/deputize.mjs`.
It packs that bundle with `extension/manifest.json` into `dist/deputize.mcpb`.
Keep the package and manifest versions in sync. Never commit `dist/`.
Run `npm test` on Linux with Git and localhost sockets. Tests rebuild the bundle.
Use the stand-ins in `tests/`. Keep tests away from real accounts, services and tunnels.
Keep the data folder outside projects. Never open or copy a real .env file.
After changes, rebuild and update both installed copies if you use both transports.
For Linux HTTP installs, rerun `node dist/deputize.mjs remote setup` on the target computer.
