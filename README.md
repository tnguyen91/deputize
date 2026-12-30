# Deputize

Deputize lets Claude hand coding work to another model and check the result. You ask from any Claude that supports custom connectors, on the web, desktop or phone. The Codex CLI does the work on your own computer, with your own ChatGPT plan.

**Example** — Ask Claude, “In my calendar project, fix the date parser so it rejects blank input. Add a regression test, run it and show me the diff.” Claude gets a task ID, checks the command exit codes and can show you the parser and test changes.

**Funnel makes your address public. Only the key protects it.** Anyone with the key can read project files, run tasks that edit or delete files, enable internet access and use your ChatGPT plan. Keep the key out of chats, URLs and project files.

**Tested on Linux only.** macOS and Windows are untested.

Use one copy per person, on a computer you control. [OpenAI’s sign-in terms](https://openai.com/policies/sign-in-with-chatgpt-terms/) require that only you control where your sign-in runs. Use your own account. No shared hosting or shared organization connector.

## Before you start

You need Claude, a ChatGPT plan with Codex access, Git and Node.js 18.19 or newer with npm. To let Claude reach your computer, you also need a Tailscale account.

## Set up

Keep your computer on, awake and online. Linux setup requires systemd user services.

1. Get the source and build it. Run the later `node` commands in the same folder.

   ```sh
   git clone https://github.com/tnguyen91/deputize.git
   cd deputize
   npm ci
   npm run build
   ```

2. Run the setup command. It prints the key file’s location, normally `~/.deputize/remote-key`. Repeating setup keeps your key and, on Linux, the [settings](#settings) of the installed service.

   ```sh
   node dist/deputize.mjs remote setup
   ```

3. **Linux** setup installs and starts `deputize.service`. Run `loginctl enable-linger` to keep it running after logout. **macOS and Windows** users should keep this command running in a terminal and start it again after a restart.

   ```sh
   node dist/deputize.mjs remote
   ```

4. Install [Tailscale](https://tailscale.com/download) on this computer and sign in. In another terminal, run this on Linux. Omit `sudo` on Windows and on macOS with the Tailscale app.

   ```sh
   sudo tailscale funnel --bg 8787
   ```

   Follow the browser prompt to enable [Funnel](https://tailscale.com/kb/1223/funnel). Append `/mcp` to the public HTTPS address it prints, for example `https://example.ts.net/mcp`.

5. Open Claude’s [Connectors directory](https://claude.ai/customize/connectors). Select **Add → Add custom connector**. Enter the HTTPS URL ending in `/mcp`. Use **Deputize** if asked for a name. Click **Continue**.
6. Open the key file privately in a text editor. Choose **API key**, paste just the key and select `x-api-key` under **Send as** or the header selector. If **API key** is missing, choose **No sign-in** and add `x-api-key` with that value under **Request headers**. Look under **Advanced** if needed. [Claude’s connector instructions](https://claude.com/docs/connectors/custom/add-unlisted.md) cover both forms.
7. Click **Add**, then **Connect** if shown. Ask Claude to call `check_setup`, then `install_codex` if needed, then `sign_in`.
8. Open [OpenAI’s device page](https://auth.openai.com/codex/device) yourself. Sign in with your own ChatGPT account and enter the one-time code within 15 minutes. You may need to enable device code login in ChatGPT’s security settings first. Ask Claude to call `check_setup` again.

## How it works

Each project is a folder inside your projects folder. Put your files there first or let `start_task` create a project. Cloud chat files do not appear on this computer. The model gets the task instructions, without the rest of your chat. With `allow_internet` enabled it can clone a public repository.

Deputize starts tasks only inside the projects folder. Each task runs in the Codex sandbox with its project as the working directory. Account apps, plugins and memories are off. Commands run without asking for approval. Internet access for commands and web search start off. The model still receives task content, and tool results go back to Claude.

**The sandbox has limits.** A task can damage its project. Commands may write to temporary folders and read files outside the project. On Linux, Deputize blocks specific paths such as the key, sign-in file, SSH folder and `/run/user/<your id>`, where systemd, D-Bus and the keyring listen. That deny list does not cover the whole home folder or apply on macOS or Windows. Commands may inherit sensitive environment variables. The file reader refuses real `.env` files, but the model’s instruction to avoid them cannot stop a program from reading them. Internet access can let a command send data elsewhere. It also opens connections to programs on this computer: local ports, and Unix sockets outside the blocked paths, such as the one of a running browser. Without it, a task cannot even start a local server. Use trusted projects and keep secrets out of reach.

Git takes a snapshot before the first run. `review_changes` compares that snapshot with files on disk, including edits by other programs and follow-ups. Snapshots live outside the project. Snapshots and diffs exclude `.env` and `.env.*` files regardless of case or project ignore rules. The exception is `.env.example`. Keep it free of secrets. Other ignored files can be missing from the diff. Files in repositories inside the project count too. A repository cloned during the task is compared with the commit its remote has. If Deputize cannot read its history, all its files show as new. Ask Claude to check the diff and command exit codes before accepting the model’s report.

## What to hand over

Deputize saves Claude usage when a job takes long to do but is quick to check: finding a bug behind a failing command, making a failing test pass, large mechanical edits, long test runs, or research with a short answer. Design, unclear requirements, security-sensitive code and small edits are better left to Claude. Deputize tells Claude this when it connects.

- **Each task starts a clean session.** The model knows only its instructions and the project files. `continue_task` keeps the conversation for a correction.
- **Give a check.** `start_task` takes a `check` command that exits with 0 only when the job is done. The model has to run it last, and `task_status` reports the exit code Codex recorded. It says “not proven” if the command never ran by itself. Deputize does not run the check a second time.
- **Come back later.** Every status call makes Claude read its whole chat again. Let Claude start the task, then ask for the result when you want it.
- **In Claude Code on the same computer, let it wait.** `start_task` names a `wait` command that ends with the task and prints the result. Claude Code runs it in the background and continues when it ends. Waiting uses no tokens.
- **Give tasks your own skills.** Put a folder with a `SKILL.md` in `~/.deputize/codex-home/skills` and name the skill in the instructions. Tasks can read it but not change it. They cannot read `~/.claude`.

## Tools

| Tool | What it does |
| --- | --- |
| `check_setup` | Checks installation, sign-in, Git and folders. Shows the default model when available. |
| `list_models` | Lists available models and efforts and marks the default. |
| `install_codex` | Installs or updates the private Codex CLI with npm when no tasks are running. |
| `sign_in` | Returns a device link and one-time code. |
| `sign_out` | Removes the sign-in used by Deputize. |
| `start_task` | Starts work in a project and returns a task ID. |
| `task_status` | Reports progress, ChatGPT plan usage and, at the end, the check, changed files and the model’s response. |
| `continue_task` | Resumes the conversation with new instructions. |
| `stop_task` | Stops a running task. Changes stay on disk. |
| `list_tasks` | Lists the 20 most recent tasks. |
| `review_changes` | Lists changes since the task began, edited files first, or shows the diff for one file or folder. |
| `list_project_files` | Lists project files, skipping common dependency and cache folders. |
| `read_project_file` | Reads lines from a regular text file up to 10 MiB in the project. |

Without a model, Deputize picks the first visible entry from `codex debug models` in ascending priority order. It saves that choice with the task. Effort defaults to `high` when supported, otherwise to the model’s default. A follow-up keeps the earlier model, effort and internet setting unless you change them. When switching models, an unsupported prior effort falls back to the new model’s default rule.

## Plan usage

Each model call sends the whole conversation again, so long tasks cost far more than short ones. Deputize has Codex summarize the conversation at about 100,000 tokens. The model can lose details when that happens. `task_status` shows how much of your ChatGPT limits is used, and how much was used when the run started. Other Codex use at the same time counts too. Every ten seconds Deputize checks running tasks and stops a run once a limit has risen by 25 percentage points since the run started. It can go slightly over. Changed files stay, and `continue_task` picks the work up with another 25 points. This needs the server to be running. Small tasks and a lower effort use less.

## Settings

Set environment variables before setup or starting the server. Use absolute paths. Use the same settings when replacing the key.

On Linux, repeating setup keeps the installed service’s settings. A variable you set replaces its old value, and an empty one, such as `DEPUTIZE_CODEX_BINARY=`, restores the default. The service also keeps the `PATH` from the first setup. To record a new `PATH`, delete `~/.config/systemd/user/deputize.service` (under `XDG_CONFIG_HOME` if set) and run setup with all your settings.

| Variable | Default | Use |
| --- | --- | --- |
| `DEPUTIZE_HOME` | `~/.deputize` | Private data, key, installation, profile, task logs and snapshots. Keep outside projects. |
| `DEPUTIZE_PROJECTS` | `~/deputize-projects` | Parent folder for projects. Keep private files outside it. |
| `DEPUTIZE_PORT` | `8787` | HTTP port on `127.0.0.1`. |
| `DEPUTIZE_CODEX_BINARY` | Private installation | Path to a compatible Codex executable. |
| `DEPUTIZE_WINDOWS_SANDBOX` | `elevated` | Windows only. Try `unelevated` only if the sandbox fails to start. |

## Replace the key or turn it off

Run `node dist/deputize.mjs remote new-key`. The old key stops working immediately for new requests. Update the connector header with the new file contents or add the connector again.

Running tasks can continue after shutdown. Use `stop_task` first to stop them.

- Turn off public access with `sudo tailscale funnel --bg 8787 off`. Omit `sudo` on Windows and on macOS with the Tailscale app. See [Funnel commands](https://tailscale.com/docs/reference/tailscale-cli/funnel).
- On Linux run `systemctl --user disable --now deputize.service`. On macOS or Windows press Ctrl+C in the server terminal.

## Troubleshooting

- **Can’t connect?** Check `tailscale funnel status` and the `/mcp` suffix. New DNS records can take ten minutes. On Linux check `systemctl --user status deputize.service`.
- **401 or 429?** Check the `x-api-key` header and key file. For 429 wait a minute before retrying.
- **Port in use?** Stop the other listener or set `DEPUTIZE_PORT` before setup. Use that port in the foreground command’s environment and both Funnel commands.
- **Wrong project folder?** Ask Claude to run `check_setup`. Correct `DEPUTIZE_PROJECTS` and rerun setup.
- **Missing diff?** Install Git before starting a new task. A missing initial snapshot cannot be recreated.

## Limits

Only one task can run per project at a time. Status calls can wait up to 150 seconds. In lists of more than 100 changes, a top-level folder with more than 20 new files becomes one line. Replies are cut at 12,000 characters. File listings show up to 300 files and reads return up to 400 lines. HTTP accepts only POST to `/mcp`, with a 1 MiB body limit. The server accepts up to 200 simultaneous connections. It checks for incomplete headers every two seconds with a ten-second timeout. All callers share separate limits of 300 authenticated requests and 20 failed key checks per minute.

## Updating

Stop active tasks. Get the updated source and run `npm ci` and `npm run build` again. On Linux, rerun `node dist/deputize.mjs remote setup` to refresh the service. It keeps its settings. On macOS or Windows restart `node dist/deputize.mjs remote`.

Claude keeps its own copy of the tool list. If an update changed the tools, open the connector’s page in Claude, choose **Refresh tools list** in the three-dot menu and start a new chat. Open chats keep the old list.

Ask Claude to run `check_setup`. If the private CLI version differs from the one Deputize needs, call `install_codex` before starting tasks. Deputize leaves `DEPUTIZE_CODEX_BINARY` overrides alone.

## Uninstalling

Stop tasks and call `sign_out` before disconnecting. Turn off public access and the server as above. Remove the connector from Claude. On Linux delete `~/.config/systemd/user/deputize.service` (under `XDG_CONFIG_HOME` if set) and run `systemctl --user daemon-reload`.

The source folder, `~/.deputize` and `~/deputize-projects` remain, or the custom folders you chose. Remove the source and private data folder if no longer needed. The private folder contains the key, local installation, prompts, logs and snapshots. Keep your projects unless you mean to delete your work.

## Development

Run `npm ci`, `npm test` and `npm run build`. Tests need Linux, Git and localhost sockets. They use stand-ins for Codex and systemd. The build uses esbuild. Run `node dist/deputize.mjs --help` for commands and `node dist/deputize.mjs --version` for the bundle’s version.

## License

[MIT](LICENSE). Deputize is not affiliated with or endorsed by OpenAI or Anthropic. See [SECURITY.md](SECURITY.md) for private reporting.
