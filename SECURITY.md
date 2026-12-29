# Security

Use [GitHub private vulnerability reporting](https://github.com/tnguyen91/deputize/security/advisories/new).
Include the version, operating system, steps to reproduce and impact.
Keep reports private. Remove keys, sign-in codes, tokens and personal files.

In scope are the MCP server, extension, installer, key checks, sandbox configuration,
project boundaries and disclosure of private data through tools, logs or snapshots.

Anyone with the connector key can use all tools. They can read project files, run
commands through tasks, change or delete files, allow internet access and use your
plan. If the key leaks, turn off Funnel, run `node dist/deputize.mjs remote new-key`
and update the connector. Check for running tasks and stop any you don't recognize.

On Unix, Deputize sets its data folder to owner-only access (0700) at setup and
startup. Processes running as you can still read prompts, logs and snapshots.
Snapshots and diffs exclude `.env` and `.env.*` files in any case, except
`.env.example`. This does not prevent task commands from reading those files.
