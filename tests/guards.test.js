import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fixture, source, touch } from "./fixture.js";

test("task_status sees completion written just as the process exits", async (t) => {
  const f = await fixture(t);
  const hook = path.join(f.home, "finish.cjs");
  fs.writeFileSync(hook, `const kill = process.kill;
process.kill = (pid, signal) => {
  if (pid === 2147483647 && signal === 0) {
    require("node:fs").appendFileSync(process.env.DEPUTIZE_HOME + "/tasks/aaaabbbb.run1.jsonl", '{"type":"turn.completed"}');
    throw Object.assign(new Error(), { code: "ESRCH" });
  }
  return kill(pid, signal);
};`);
  await f.start(source, ["--require", hook]);
  const task = { id: "aaaabbbb", project: "test", pid: 2147483647, runs: 1 };
  fs.writeFileSync(path.join(f.data, "tasks", task.id + ".json"), JSON.stringify(task));
  const { call } = await f.connect();
  assert.match((await call("task_status", { task_id: task.id })).text, /: finished/);
});

test("read_project_file rejects pipes and files over 10 MB before reading", async (t) => {
  const f = await fixture(t);
  const hook = path.join(f.home, "read.cjs");
  // Guard the test itself against hanging if the server tries to read the pipe.
  fs.writeFileSync(hook, `const fs = require("node:fs");
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  if (/\\/(pipe|large)$/.test(file)) throw new Error("attempted read");
  return read(file, ...args);
};`);
  await f.start(source, ["--require", hook]);
  const { call } = await f.connect();
  const root = path.join(f.projects, "sample");
  fs.mkdirSync(root);
  execFileSync("mkfifo", [path.join(root, "pipe")]);
  touch(path.join(root, "large"));
  fs.truncateSync(path.join(root, "large"), 10 * 1024 * 1024 + 1);
  const results = await Promise.all(["pipe", "large"].map((file) => call("read_project_file", { project: "sample", file })));
  assert.ok(results.every((result) => result.error));
  assert.match(results[0].text, /regular file/);
  assert.match(results[1].text, /10 MB/);
});

test("new-key creates a private home and server startup tightens an existing home", async (t) => {
  const f = await fixture(t);
  const mode = () => fs.statSync(f.data).mode & 0o777;
  await f.command(source, ["remote", "new-key"]);
  const created = mode();
  fs.chmodSync(f.data, 0o755);
  await f.start();
  assert.deepEqual([created, mode()], [0o700, 0o700]);
});
