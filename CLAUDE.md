# Deputize

Use Node.js 18.19 or newer. Run `npm ci`, then `npm run build`.
`build.js` bundles `src/server.js` and `src/remote.js` into `dist/deputize.mjs`.
Never commit `dist/`.
Run `npm test` on Linux with Git and localhost sockets. Tests rebuild the bundle.
Use the stand-ins in `tests/`. Keep tests away from real accounts, services and tunnels.
Keep the data folder outside projects. Never open or copy a real .env file.
After changes, rebuild and rerun `node dist/deputize.mjs remote setup` on the target computer to update the installed copy.
Tasks spend the ChatGPT plan. Before judging or changing token use, compare `rate_limits` in the `token_count` records under `codex-home/sessions`.
