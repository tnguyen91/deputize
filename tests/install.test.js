import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fixture, read } from "./fixture.js";

async function installer(t, installed = true) {
  const f = await fixture(t, { installed: false });
  const binary = path.join(f.data, "codex-cli", "node_modules", "@openai",
    "codex-" + process.platform + "-" + process.arch, "vendor", "test", "bin", "codex");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  const stub = path.join(f.home, "binary");
  fs.writeFileSync(stub, `#!/bin/sh
if test "$1" = --version; then echo "codex-cli $(cat "$HOME/version")"; exit; fi
exec "$HOME/test bin/codex" "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(f.home, "target"), binary);
  if (installed) {
    fs.copyFileSync(stub, binary);
    fs.writeFileSync(path.join(f.home, "version"), "0.1.0");
  }
  fs.writeFileSync(path.join(f.bin, "npm"), `#!/bin/sh
set -eu
echo "$*" >> "$HOME/npm.calls"
sleep 0.3
echo "\${4##*@}" > "$HOME/version"
cp "$HOME/binary" "$(cat "$HOME/target")"
`, { mode: 0o755 });
  await f.start();
  const { call, client } = await f.connect();
  const install = (await client.listTools()).tools.find((tool) => tool.name === "install_codex");
  const wanted = install.description.match(/\d+\.\d+\.\d+/)[0];
  const calls = path.join(f.home, "npm.calls");
  return { call, calls, wanted };
}

test("check_setup flags a mismatched private CLI and install_codex replaces it once", async (t) => {
  const { call, calls, wanted } = await installer(t);
  const setup = await call("check_setup");
  assert.match(setup.text, /0\.1\.0.*install_codex/s);
  assert.ok(setup.text.includes(wanted));
  assert.equal((await call("install_codex")).error, false);
  const updated = await call("check_setup");
  assert.ok(updated.text.includes(wanted));
  assert.doesNotMatch(updated.text, /install_codex/);
  assert.match((await call("install_codex")).text, /already installed/);
  assert.equal(read(calls), "install --no-audit --no-fund @openai/codex@" + wanted + "\n");
});

test("install_codex refuses to replace a private CLI during a running task", async (t) => {
  const { call, calls } = await installer(t);
  const start = await call("start_task", { project: "sample", instructions: "Write a test file in this project." });
  assert.equal(start.error, false, start.text);
  const result = await call("install_codex");
  assert.equal(result.error, true);
  assert.match(result.text, /running.*stop_task/);
  assert.ok(!fs.existsSync(calls));
});

test("two simultaneous install_codex calls run one npm", async (t) => {
  const { call, calls, wanted } = await installer(t, false);
  const results = await Promise.all([call("install_codex"), call("install_codex")]);
  assert.ok(results.every((result) => !result.error));
  assert.equal(read(calls), "install --no-audit --no-fund @openai/codex@" + wanted + "\n");
});
