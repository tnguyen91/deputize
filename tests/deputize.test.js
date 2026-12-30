import { bundle, source, host, read, touch, ping, fixture, freePort, waitFor } from "./fixture.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
before(() => run(process.execPath, ["build.js"]));

const toolNames = [
  "check_setup", "list_models", "install_codex", "sign_in", "sign_out", "start_task", "task_status",
  "continue_task", "stop_task", "list_tasks", "review_changes", "list_project_files", "read_project_file",
];

test("bundle exposes the 13 tools, its version and instructions", async (t) => {
  const f = await fixture(t);
  await f.start(bundle);
  const { client, call } = await f.connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), toolNames);
  assert.match(tools.find((tool) => tool.name === "sign_in").description, /device/);
  const pkg = JSON.parse(read("package.json"));
  assert.equal(client.getServerVersion().version, pkg.version);
  assert.equal(client.getServerVersion().name, pkg.name);
  assert.match((await call("check_setup")).text, /stand-in Codex.*Signed in: yes/s);
  assert.match((await call("list_models")).text, /cobalt/);
  assert.match((await call("install_codex")).text, /already installed/);
  assert.match(client.getInstructions(), /save.*Claude usage.*check.*end your turn.*own computer.*public repository.*allow_internet/s);
  assert.ok(client.getInstructions().length < 2000, "Claude Code cuts instructions after 2 KB");
});

test("README lists every tool", () => {
  assert.deepEqual(read("README.md").match(/(?<=^\| `)[a-z_]+(?=` \|)/gm), toolNames);
});

test("key check precedes body parsing, wrong attempts are limited independently", async (t) => {
  const f = await fixture(t);
  await f.start();
  const missing = await f.request({ "content-length": "9999999" }, "{");
  assert.equal(missing.status, 401);
  assert.equal(missing.headers["www-authenticate"], "Bearer");
  assert.equal((await f.request({}, ping, "/mcp?key=" + f.key())).status, 401);
  const wrong = { "x-api-key": "wrong" };
  for (let i = 0; i < 18; i++) assert.equal((await f.request(wrong)).status, 401);
  assert.equal((await f.request(wrong)).status, 429);
  assert.equal((await f.request({ authorization: "Bearer " + f.key() })).status, 200);
  assert.equal((await f.request(wrong)).status, 429);
  const { call } = await f.connect();
  assert.equal((await call("list_tasks")).text, "No tasks yet.");
});

test("300 correct requests per minute", async (t) => {
  const f = await fixture(t);
  await f.start();
  const headers = { "x-api-key": f.key() };
  for (let i = 0; i < 300; i++) assert.equal((await f.request(headers, "{")).status, 400);
  assert.equal((await f.request(headers)).status, 429);
  assert.equal((await f.request()).status, 401);
});

test("body limit for fixed and chunked input, bad JSON, routes, disconnect and port conflict", async (t) => {
  const f = await fixture(t);
  await f.start();
  const headers = { "x-api-key": f.key(), host: "example.ts.net" };
  const mb = " ".repeat(1024 * 1024);
  for (const body of [mb + "{", [mb, "{"]]) {
    const result = await f.request(headers, body);
    assert.equal(result.status, 413);
    assert.match(result.text, /1 MB/);
  }
  assert.equal((await f.request(headers, "{")).status, 400);
  assert.equal((await f.request(headers, "", "/")).status, 404);
  for (const method of ["GET", "DELETE"]) assert.equal((await f.request(headers, "", "/mcp", method)).status, 405);
  const socket = net.connect(f.port, host);
  await once(socket, "connect");
  socket.write(`POST /mcp HTTP/1.1\r\nHost: localhost\r\nx-api-key: ${f.key()}\r\nContent-Length: 500\r\n\r\n{`);
  await delay(20);
  socket.destroy();
  assert.equal((await f.request(headers, ping.padEnd(mb.length))).status, 200);
  assert.match(await f.command(source, ["remote"], 1), /already in use/);
  assert.equal((await f.request(headers)).status, 200);
});

test("new-key replaces the private key immediately and tool output is redacted", async (t) => {
  const f = await fixture(t);
  await f.start();
  const old = f.key();
  assert.match(await f.command(source, ["remote", "new-key"]), /remote-key/);
  assert.ok(old !== f.key());
  assert.equal(fs.statSync(f.keyFile).mode & 0o777, 0o600);
  assert.equal((await f.request({ "x-api-key": old })).status, 401);
  fs.mkdirSync(path.join(f.projects, "sample"));
  fs.writeFileSync(path.join(f.projects, "sample", "test.txt"), f.key());
  const { call } = await f.connect();
  assert.match((await call("read_project_file", { project: "sample", file: "test.txt" })).text, /redacted/);
  assert.match((await call("read_project_file", { project: "sample", file: f.key() })).text, /redacted/);
});

test("simultaneous device sign-ins reuse the pending code until exit or expiry", async (t) => {
  const f = await fixture(t);
  const clock = path.join(f.home, "clock.cjs");
  fs.writeFileSync(clock, `const now = Date.now;
    Date.now = () => now() + (require("node:fs").existsSync(process.env.HOME + "/later") ? 16 * 60_000 : 0);`);
  await f.start(source, ["--require", clock]);
  const { call } = await f.connect();
  assert.equal((await call("sign_out")).error, false);
  const [first, second] = await Promise.all([call("sign_in"), call("sign_in")]);
  assert.deepEqual(first, second);
  assert.equal(first.error, false);
  assert.match(first.text, /https:\/\/auth.openai.com\/codex\/device.*OWN ChatGPT account.*ABCD-EFGHI.*15 minutes.*security settings/);
  assert.doesNotMatch(first.text, /\x1b/);
  assert.deepEqual(await call("sign_in"), first);
  const count = () => read(path.join(f.home, "codex.calls")).match(/login --device-auth/g).length;
  assert.equal(count(), 1);
  process.kill(Number(read(path.join(f.home, "children")).trim()));
  await delay(100);
  assert.equal((await call("sign_in")).error, false);
  assert.equal(count(), 2);
  touch(path.join(f.home, "later"));
  assert.equal((await call("sign_in")).error, false);
  assert.equal(count(), 3);
});

const instructions = "Write a test file for this project.";
const taskId = (result) => {
  assert.equal(result.error, false);
  return result.text.match(/Started task ([a-f0-9]{8})/)[1];
};

for (const crossProcess of [false, true]) {
  test("project lock prevents simultaneous starts " + (crossProcess ? "across two servers" : "in one server"), async (t) => {
    const f = await fixture(t);
    // Pause the first snapshot after its busy check until the other request answers.
    fs.writeFileSync(path.join(f.bin, "git"), `#!/bin/sh
if test "$1" = init && mkdir "$HOME/paused" 2>/dev/null; then
  for i in $(seq 1 250); do
    test -f "$HOME/resume" && break
    sleep 0.02
  done
fi
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });
    await f.start();
    const first = await f.connect();
    const otherPort = crossProcess ? await freePort() : f.port;
    if (crossProcess) await f.start(source, [], otherPort);
    const second = await f.connect(otherPort);
    const args = { project: "shared", instructions };
    const start = first.call("start_task", args);
    await waitFor(() => fs.existsSync(path.join(f.home, "paused")));
    const other = await second.call("start_task", args);
    touch(path.join(f.home, "resume"));
    const id = taskId(await start);
    assert.equal(other.error, true);
    assert.match(other.text, /starting in shared/);
    await waitFor(() => fs.existsSync(path.join(f.projects, "shared", "result.txt")));
    assert.equal(read(path.join(f.home, "codex.calls")).match(/^exec --json/gm).length, 1);
    assert.match((await second.call("start_task", args)).text, /still running/);
    assert.match((await second.call("stop_task", { task_id: id })).text, /Stopped/);
    assert.match((await first.call("task_status", { task_id: id })).text, /stopped/);
  });
}

test("dead lock owner is reclaimed and launch restores the deny rules", async (t) => {
  const f = await fixture(t);
  await f.start();
  const { call } = await f.connect();
  const lock = path.join(f.data, "tasks", "sample.lock");
  fs.mkdirSync(lock);
  touch(path.join(lock, "2147483647-1-stale"));
  for (const name of ["config.toml", "internet.config.toml"]) touch(path.join(f.data, "codex-home", name));
  const task_id = taskId(await call("start_task", { project: "sample", instructions, allow_internet: true }));
  assert.ok(!fs.existsSync(lock));
  await waitFor(() => fs.existsSync(path.join(f.projects, "sample", "result.txt")));
  const config = read(path.join(f.home, "launched.toml"));
  // Through the sockets in /run/user a command could have systemd run something outside the sandbox.
  for (const hidden of [f.keyFile, "/run/user/" + os.userInfo().uid]) {
    assert.ok(config.includes(JSON.stringify(hidden) + ' = "deny"'), hidden);
  }
  assert.match(config, /\[permissions.deputize-internet\]\nextends = "deputize"/);
  assert.match(read(path.join(f.home, "launched-internet.toml")), /default_permissions = "deputize-internet"/);
  assert.equal((await call("stop_task", { task_id })).error, false);
});

test("tasks survive a restart, report completion and crash, and resume only once", async (t) => {
  const f = await fixture(t);
  const server = await f.start();
  const first = await f.connect();
  const task_id = taskId(await first.call("start_task", { project: "running", instructions }));
  const crashed = taskId(await first.call("start_task", { project: "crashed", instructions }));
  const project = path.join(f.projects, "running");
  const other = path.join(f.projects, "crashed");
  await waitFor(() => fs.existsSync(path.join(project, "result.txt")) && fs.existsSync(path.join(other, "result.txt")));
  server.kill("SIGKILL");
  await once(server, "exit");
  touch(path.join(other, "crash"));
  const restarted = await f.start(bundle);
  const second = await f.connect();
  assert.match((await second.call("task_status", { task_id })).text, /running for/i);
  const waiting = http.request({
    host, port: f.port, method: "POST", path: "/mcp",
    headers: { "x-api-key": f.key(), accept: "application/json, text/event-stream", "content-type": "application/json" },
  });
  waiting.end(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "task_status", arguments: { task_id, wait_seconds: 1 } },
  }));
  await once(waiting, "finish");
  await delay(100);
  const disconnected = once(waiting, "error");
  waiting.destroy();
  assert.equal((await disconnected)[0].code, "ECONNRESET");
  await delay(1100);
  await waitFor(async () => (await second.call("task_status", { task_id: crashed })).text.includes(": crashed"));
  touch(path.join(project, "finish"));
  assert.match((await second.call("task_status", { task_id, wait_seconds: 3 })).text, /finished.*All done/s);
  restarted.kill();
  await once(restarted, "exit");
  await f.start();
  const { call } = await f.connect();
  assert.match((await call("task_status", { task_id })).text, /finished/);
  assert.match((await call("review_changes", { task_id })).text, /result.txt/);
  assert.match((await call("list_project_files", { project: "running" })).text, /result.txt/);
  fs.unlinkSync(path.join(project, "finish"));
  const resume = () => call("continue_task", { task_id, message: "Continue" });
  const results = await Promise.all([resume(), resume()]);
  assert.equal(results.filter((r) => !r.error).length, 1);
  await waitFor(() => read(path.join(project, "result.txt")) === "Continue");
  assert.equal(read(path.join(f.home, "codex.calls")).match(/resume demo-thread/g).length, 1);
  assert.match((await call("task_status", { task_id })).text, /run 2 .*: running/);
  await call("stop_task", { task_id });
});

test("task_status shows what a run takes from the ChatGPT plan, while it runs and afterwards", async (t) => {
  const f = await fixture(t);
  await f.start();
  const { call } = await f.connect();
  const id = (await call("start_task", { project: "demo", instructions: "Write the demo result carefully." })).text.match(/[a-f0-9]{8}/)[0];
  await waitFor(() => fs.existsSync(path.join(f.projects, "demo", "result.txt")));
  assert.match(read(path.join(f.home, "launched.toml")), /^model_auto_compact_token_limit = 100000$/m);
  assert.doesNotMatch((await call("task_status", { task_id: id })).text, /ChatGPT plan/);

  const sessions = path.join(f.data, "codex-home", "sessions", "2026", "12", "29");
  fs.mkdirSync(sessions, { recursive: true });
  const resets = Math.floor(Date.now() / 1000) + 7200;
  const record = (minutes, primary, secondary, resetsAt = resets) => JSON.stringify({
    timestamp: new Date(Date.now() + minutes * 60_000).toISOString(), type: "event_msg",
    payload: { type: "token_count", rate_limits: {
      primary: primary && { used_percent: primary, window_minutes: 300, resets_at: resetsAt },
      secondary: { used_percent: secondary, window_minutes: 10080, resets_at: resets + 86400 },
    } },
  }) + "\n";
  const session = path.join(sessions, "rollout-2026-12-29T10-53-23-demo-thread.jsonl");
  // The first record belongs to an earlier run, and the last line is still being written.
  fs.writeFileSync(session, record(-60, 1, 5) + record(1, 2, 8) + record(2, 65, 17) + '{"type":"event_msg","payload":{"type":"token_count"');
  const running = (await call("task_status", { task_id: id })).text;
  assert.match(running, /: running/);
  assert.match(running, /ChatGPT plan used: 5-hour limit 65% \(2% when this run started\), resets .+; 7-day limit 17% \(8% when this run started\)/);

  // A limit that reset during the run has no comparable start, and some plans have no 5-hour limit.
  fs.writeFileSync(session, record(1, 90, 8, resets - 9000) + record(2, 3, 9));
  assert.match((await call("task_status", { task_id: id })).text, /5-hour limit 3%, resets/);
  fs.writeFileSync(session, record(1, null, 8));
  assert.match((await call("task_status", { task_id: id })).text, /ChatGPT plan used: 7-day limit 8%/);

  touch(path.join(f.projects, "demo", "finish"));
  const finished = (await call("task_status", { task_id: id, wait_seconds: 10 })).text;
  assert.match(finished, /Tokens for the whole task, all runs: 21047756 in \(20840331 of them cached\), 32696 out\./);
  assert.match(finished, /ChatGPT plan used/);
});

test("a run stops after 25 points of a ChatGPT limit, also after a restart, and can continue", async (t) => {
  const f = await fixture(t);
  const server = await f.start();
  const first = await f.connect();
  const costly = taskId(await first.call("start_task", { project: "costly", instructions }));
  const result = path.join(f.projects, "costly", "result.txt");
  await waitFor(() => fs.existsSync(result));
  const sessions = path.join(f.data, "codex-home", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const session = path.join(sessions, "rollout-demo-thread.jsonl");
  const resets = Math.floor(Date.now() / 1000) + 7200;
  const record = (used) => JSON.stringify({
    timestamp: new Date(Date.now() + 1000).toISOString(),
    payload: { type: "token_count", rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: resets }, secondary: null } },
  }) + "\n";
  // High use from before the run does not count, and 24 points is still allowed.
  fs.writeFileSync(session, record(60) + record(84));
  server.kill("SIGKILL");
  await once(server, "exit");
  await f.start();
  const { call } = await f.connect();
  await delay(11_000);
  assert.match((await call("task_status", { task_id: costly })).text, /: running/);
  fs.appendFileSync(session, record(86));
  const stopped = (await call("task_status", { task_id: costly, wait_seconds: 15 })).text;
  assert.match(stopped, /: stopped/);
  assert.match(stopped, /Deputize stopped this run after 26 points of the 5-hour limit\. .*Ask the user before calling continue_task/);
  assert.equal(read(result), instructions);

  fs.unlinkSync(session);
  assert.equal((await call("continue_task", { task_id: costly, message: "Go on" })).error, false);
  await waitFor(() => read(result) === "Go on");
  const again = (await call("task_status", { task_id: costly })).text;
  assert.match(again, /run 2 .*: running/);
  assert.doesNotMatch(again, /Deputize stopped/);
  await call("stop_task", { task_id: costly });
  assert.doesNotMatch((await call("task_status", { task_id: costly })).text, /Deputize stopped/);
});

test("a finished task answers briefly with the check's recorded exit code and the changed files", async (t) => {
  const f = await fixture(t);
  await f.start();
  const { call } = await f.connect();
  const check = "npm test -- --grep 'date parser'";
  const ran = (command, exit_code, aggregated_output = "") =>
    JSON.stringify({ type: "item.completed", item: { type: "command_execution", command, exit_code, aggregated_output } }) + "\n";
  const proper = `/bin/bash -lc "npm test -- --grep 'date parser'"`;
  const cases = [
    [ran("/bin/bash -lc ls", 0) + ran(proper, 1) + ran(proper, 0), /Check passed: exit 0 for npm test/],
    [ran(`/bin/bash -lc "cd sub && npm test -- --grep 'date parser'"`, 0) + ran("/bin/bash -lc ls", 0), /Check passed: exit 0 for .*, with 1 later command/],
    [ran(proper, 1, "3 tests failed"), /Check FAILED: exit 1 for .*3 tests failed/s],
    // The pipe hides the exit code of the test.
    [ran(`/bin/bash -lc "npm test -- --grep 'date parser' | tail"`, 0), /Check NOT PROVEN/],
    ["", /Check NOT PROVEN/],
  ];
  for (const [index, [log, expected]] of cases.entries()) {
    const project = "check" + index;
    fs.writeFileSync(path.join(f.home, "ran"), log);
    const started = await call("start_task", { project, instructions, check });
    assert.match(started.text, /end your turn/i);
    const result = path.join(f.projects, project, "result.txt");
    await waitFor(() => fs.existsSync(result) && read(result).includes(check));
    touch(path.join(f.projects, project, "finish"));
    const { text } = await call("task_status", { task_id: taskId(started), wait_seconds: 10 });
    assert.match(text, expected);
    assert.match(text, /2 files changed.*A finish.*A result.txt/s);
    assert.equal(/Last commands/.test(text), !/Check passed/.test(text) && log !== "");
  }
});

test("wait ends with the task and reports it, with the installed service's settings", async (t) => {
  const f = await fixture(t);
  await f.command(bundle, ["remote", "setup"]);
  const { call } = await f.connect();
  // Another shell knows none of the settings.
  const original = { ...f.env };
  for (const name of Object.keys(f.env)) if (name.startsWith("DEPUTIZE_")) delete f.env[name];
  t.after(() => Object.assign(f.env, original));
  const echo = { type: "command_execution", command: "echo " + f.key(), exit_code: 0 };
  fs.writeFileSync(path.join(f.home, "ran"), JSON.stringify({ type: "item.completed", item: echo }) + "\n");
  for (const [ending, code, expected] of [["finish", 0, /: finished.*A result.txt.*echo \[redacted\].*All done/s], ["crash", 1, /: crashed/]]) {
    const started = await call("start_task", { project: ending, instructions });
    const task_id = taskId(started);
    const [, program, script] = started.text.match(/"([^"]+)" "([^"]+)" wait ([a-f0-9]{8})/);
    assert.deepEqual([program, script], [process.execPath, path.join(f.data, "deputize.mjs")]);
    const folder = path.join(f.projects, ending);
    await waitFor(() => fs.existsSync(path.join(folder, "result.txt")));
    let ended = false;
    const waiting = f.command(script, ["wait", task_id], code).finally(() => { ended = true; });
    await delay(1500);
    assert.equal(ended, false, "wait ended before the task");
    touch(path.join(folder, ending));
    assert.match(await waiting, expected);
  }
  assert.match(await f.command(bundle, ["wait", "aaaabbbb"], 1), /No task aaaabbbb/);
});

test("CLI rejects unknown arguments and setup from source before making changes", async (t) => {
  const f = await fixture(t);
  for (const args of [["other"], ["remote", "foo"], ["remote", "setup", "extra"], ["wait"], ["wait", "../x"], ["wait", "aaaabbbb", "extra"]]) {
    assert.match(await f.command(source, args, 1), /Usage/);
  }
  assert.match(await f.command(source, ["remote", "setup"], 1), /npm run build/);
  assert.ok(!fs.existsSync(f.data));
});

test("Linux setup twice preserves the key and installs a working bundle with spaces and percent signs", async (t) => {
  const f = await fixture(t);
  const setup = () => f.command(bundle, ["remote", "setup"]);
  const output = await setup();
  assert.match(output, /remote-key.*loginctl enable-linger.*Tailscale.*sign in.*tailscale funnel --bg .*Claude.*\/mcp.*x-api-key/s);
  assert.match(output, /^1\. .*\n2\. .*\n3\. .*sudo tailscale.*\n4\. .*x-api-key/);
  assert.ok(output.includes("funnel --bg " + f.port));
  const key = f.key();
  assert.ok(/^[\w-]{43}$/.test(key));
  assert.equal(Buffer.from(key, "base64url").length, 32);
  assert.equal(fs.statSync(f.keyFile).mode & 0o777, 0o600);
  const installed = path.join(f.data, "deputize.mjs");
  touch(installed);
  fs.chmodSync(f.data, 0o755);
  await setup();
  assert.equal(fs.statSync(f.data).mode & 0o777, 0o700);
  assert.ok(f.key() === key);
  assert.equal(read(installed), read(bundle));
  const unit = read(path.join(f.config, "systemd", "user", "deputize.service"));
  const escaped = (value) => JSON.stringify(value).replaceAll("%", "%%");
  assert.ok(unit.includes(`ExecStart=${escaped(process.execPath)} ${escaped(installed)} remote`));
  for (const variable of ["DEPUTIZE_PROJECTS=" + f.projects, "DEPUTIZE_HOME=" + f.data, "DEPUTIZE_PORT=" + f.port]) {
    assert.ok(unit.includes("Environment=" + escaped(variable)));
  }
  assert.ok(unit.includes(escaped(f.bin).slice(1, -1)));
  assert.ok(unit.includes("Environment=" + escaped("DEPUTIZE_CODEX_BINARY=" + path.join(f.bin, "codex"))));
  assert.match(unit, /Environment="PATH=.*\/usr\/bin/);
  assert.match(unit, /^KillMode=process$/m);
  assert.ok(!unit.includes(key));
  assert.equal(read(path.join(f.home, "systemctl.calls")),
    "--user daemon-reload\n--user enable deputize.service\n--user restart deputize.service\n".repeat(2));
  assert.equal((await f.request({ "x-api-key": key })).status, 200);
});

test("setup again keeps the installed settings unless new ones are given", async (t) => {
  const f = await fixture(t);
  const unit = path.join(f.config, "systemd", "user", "deputize.service");
  const setting = (name) => {
    const line = read(unit).split("\n").find((text) => text.startsWith(`Environment="${name}=`));
    return line && JSON.parse(line.slice("Environment=".length)).replaceAll("%%", "%").slice(name.length + 1);
  };
  const setup = () => f.command(bundle, ["remote", "setup"]);
  const names = ["DEPUTIZE_PROJECTS", "DEPUTIZE_HOME", "DEPUTIZE_PORT", "DEPUTIZE_CODEX_BINARY", "PATH"];
  const settings = () => Object.fromEntries(names.map((name) => [name, setting(name)]));
  f.env.DEPUTIZE_PROJECTS = path.join(f.home, `odd "projects" 100% $HOME back\\slash`);
  await setup();
  const first = settings();
  assert.equal(first.DEPUTIZE_PROJECTS, f.env.DEPUTIZE_PROJECTS);
  const key = f.key();

  // A later shell knows none of the settings, and its PATH holds a folder that will be gone tomorrow.
  const original = { ...f.env };
  for (const name of names.slice(0, 4)) delete f.env[name];
  f.env.PATH = path.join(f.home, "temporary session") + ":" + f.env.PATH;
  const output = await setup();
  assert.deepEqual(settings(), first);
  assert.ok(output.includes("funnel --bg " + f.port), output);
  assert.ok(output.includes(f.keyFile), output);
  assert.equal(f.key(), key);
  assert.ok(!fs.existsSync(path.join(f.home, ".deputize")));
  assert.equal((await f.request({ "x-api-key": key })).status, 200);

  // A setting that is given wins, and the others stay.
  const moved = path.join(f.home, "moved projects");
  f.env.DEPUTIZE_PROJECTS = moved;
  await setup();
  assert.deepEqual(settings(), { ...first, DEPUTIZE_PROJECTS: moved });
  Object.assign(f.env, original);
});

test("--help and --version describe the bundled command without creating files", async (t) => {
  const f = await fixture(t);
  const help = await f.command(bundle, ["--help"]);
  assert.equal(await f.command(bundle, []), help);
  assert.match(help, /Deputize.*node dist\/deputize\.mjs.*remote setup.*remote new-key.*wait <task>.*--version/is);
  assert.equal((await f.command(bundle, ["--version"])).trim(), JSON.parse(read("package.json")).version);
  assert.ok(!fs.existsSync(f.data));
});

test("remote without a key exits with the setup command", async (t) => {
  const f = await fixture(t);
  assert.match(await f.command(bundle, ["remote"], 1), /node dist\/deputize\.mjs remote setup/);
  assert.ok(!fs.existsSync(f.keyFile));
});
