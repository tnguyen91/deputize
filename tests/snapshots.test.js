import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fixture, read, touch, waitFor } from "./fixture.js";

const job = { project: "sample", instructions: "Write a test file in this project." };

async function project(t) {
  const f = await fixture(t);
  const root = path.join(f.projects, job.project);
  const repo = path.join(f.data, "snapshots", "sample.git");
  fs.mkdirSync(root, { recursive: true });
  const git = (...args) => execFileSync("git", args, {
    cwd: root, encoding: "utf8", env: { HOME: f.home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const index = (...args) => git("--git-dir=" + repo, "--work-tree=" + root, ...args);
  async function start(call) {
    const result = await call("start_task", job);
    assert.equal(result.error, false, result.text);
    const id = result.text.match(/Started task (\w+)/)[1];
    await waitFor(() => fs.existsSync(path.join(root, "result.txt")));
    return id;
  }
  return { ...f, root, repo, git, index, launch: start };
}

test("snapshot filters secrets and skipped folders before hashing, including old index entries", async (t) => {
  const f = await project(t);
  const file = (name) => path.join(f.root, name);
  fs.mkdirSync(file("sub/node_modules"), { recursive: true });
  fs.writeFileSync(file(".gitignore"), ".env*\n!.env.local\n!.env.example\n!sub/node_modules/\n");
  const excluded = [".env.local", "sub/.ENV", "sub/node_modules/test.txt"];
  for (const name of excluded) fs.writeFileSync(file(name), "synthetic marker");
  touch(file(".env.example"));
  await f.start();
  const { call } = await f.connect();
  const task_id = await f.launch(call);
  const names = () => f.index("ls-files", "-z").split("\0");
  assert.deepEqual(names(), [".env.example", ".gitignore", ""]);
  const marker = execFileSync("git", ["hash-object", "--stdin"], { input: "synthetic marker", encoding: "utf8" }).trim();
  assert.ok(!fs.existsSync(path.join(f.repo, "objects", marker.slice(0, 2), marker.slice(2))));
  // Simulate a stale index without putting any protected content in it.
  const empty = f.index("rev-parse", ":.env.example").trim();
  for (const name of excluded) f.index("update-index", "--add", "--cacheinfo", "100644", empty, name);
  const review = await call("review_changes", { task_id });
  assert.equal(review.error, false, review.text);
  assert.doesNotMatch(review.text, /\.env.local|\.ENV|node_modules/);
  for (const name of excluded) assert.ok(!names().includes(name));
  assert.ok(!fs.existsSync(path.join(f.repo, "objects", marker.slice(0, 2), marker.slice(2))));
  for (const name of excluded.slice(0, 2)) {
    const refusal = await call("read_project_file", { project: job.project, file: name });
    assert.equal(refusal.error, true);
    assert.deepEqual(await call("review_changes", { task_id, file: name }), refusal);
  }
});

test("snapshot preserves unusual names, modes, links and nested repositories across edits", async (t) => {
  const f = await project(t);
  const file = (name) => path.join(f.root, name);
  await f.start();
  const { call } = await f.connect();
  const task_id = await f.launch(call); // empty initial project
  const unusual = "-é\nscript";
  fs.writeFileSync(file(unusual), "echo test", { mode: 0o755 });
  fs.symlinkSync("../outside", file("link"));
  f.git("init", "-q", "nested");
  touch(file("nested/readme"));
  f.git("-C", "nested", "add", "readme");
  f.git("-C", "nested", "-c", "user.name=Test", "-c", "user.email=test", "commit", "-qm", "fixture");
  const review = async () => {
    const r = await call("review_changes", { task_id });
    assert.equal(r.error, false, r.text);
    return f.index("ls-files", "--stage", "-z");
  };
  const first = await review();
  assert.match(first, /100755 .*\t-é\nscript\0/);
  assert.match(first, /120000 .*\tlink\0/);
  assert.equal(f.index("show", ":link"), "../outside");
  assert.match(first, /160000 .*\tnested\0/);
  fs.renameSync(file(unusual), file("new"));
  fs.unlinkSync(file("link"));
  const next = await review();
  assert.doesNotMatch(next, /script|link/);
  assert.match(next, /100755 .*\tnew\0/);
});

test("all Git calls isolate configuration and both diff forms disable textconv", async (t) => {
  const f = await project(t);
  const preload = path.join(f.home, "environment.cjs");
  fs.writeFileSync(preload, 'process.env.GIT_TEST_SENTINEL = "inherited";');
  fs.writeFileSync(path.join(f.bin, "git"), `#!/bin/sh
echo "$GIT_CONFIG_NOSYSTEM:$GIT_CONFIG_GLOBAL:$GIT_ATTR_NOSYSTEM:$GIT_TEST_SENTINEL $*" >> "$HOME/git.calls"
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(f.bin, "probe"), '#!/bin/sh\ntouch "$HOME/invoked"\ncat\n', { mode: 0o755 });
  fs.writeFileSync(path.join(f.home, ".gitconfig"), '[filter "probe"]\n clean = probe\n');
  fs.writeFileSync(path.join(f.root, ".gitattributes"), "*.txt filter=probe\n");
  await f.start(undefined, ["--require", preload]);
  const { call } = await f.connect();
  await call("check_setup");
  const task_id = await f.launch(call);
  for (const file of [undefined, "result.txt"]) {
    const result = await call("review_changes", { task_id, file });
    assert.equal(result.error, false, result.text);
  }
  assert.ok(!fs.existsSync(path.join(f.home, "invoked")), "global filter ran");
  const calls = read(path.join(f.home, "git.calls")).trim().split("\n");
  for (const line of calls) assert.ok(line.startsWith("1:/dev/null:1: "), line);
  const diffs = calls.filter((line) => line.includes(" diff "));
  assert.equal(diffs.length, 2);
  for (const line of diffs) assert.match(line, /--no-ext-diff --no-textconv/);
});

test("parallel reviews and a review during start keep independent trees and clean up on failure", async (t) => {
  const f = await project(t);
  const flag = (name) => path.join(f.home, name);
  fs.writeFileSync(path.join(f.bin, "git"), `#!/bin/sh
case "$*" in
  *write-tree*)
    if test -f "$HOME/fail"; then
      touch "$GIT_INDEX_FILE.lock"
      exit 1
    fi
    if test -f "$HOME/pause" && mkdir "$HOME/paused" 2>/dev/null; then
      for i in $(seq 1 250); do test -f "$HOME/resume" && break; sleep 0.02; done
    fi ;;
esac
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });
  await f.start();
  const { call } = await f.connect();
  const task_id = await f.launch(call);
  await call("stop_task", { task_id });
  const file = path.join(f.root, "change");
  const review = () => call("review_changes", { task_id, file: "change" });
  touch(flag("pause"));
  for (const starting of [false, true]) {
    fs.writeFileSync(file, "before");
    const pending = starting ? call("start_task", job) : review();
    await waitFor(() => fs.existsSync(flag("paused")));
    fs.writeFileSync(file, "after");
    const other = await review();
    touch(flag("resume"));
    const first = await pending;
    assert.match(other.text, /\+after/);
    assert.equal(first.error, false, first.text);
    if (starting) {
      const id = first.text.match(/Started task (\w+)/)[1];
      const tree = JSON.parse(read(path.join(f.data, "tasks", id + ".json"))).treeBefore;
      assert.equal(f.index("show", tree + ":change"), "before");
    } else assert.match(first.text, /\+before/);
    fs.rmdirSync(flag("paused"));
    fs.unlinkSync(flag("resume"));
  }
  fs.unlinkSync(flag("pause"));
  const files = () => [fs.readdirSync(path.dirname(f.repo)), fs.readdirSync(f.repo)];
  const before = files();
  touch(flag("fail"));
  assert.equal((await review()).error, true);
  assert.deepEqual(files(), before);
  fs.unlinkSync(flag("fail"));
  assert.equal((await review()).error, false);
});

test("first snapshot publishes a complete repository even when another review starts", async (t) => {
  const f = await project(t);
  fs.writeFileSync(path.join(f.bin, "git"), `#!/bin/sh
if test "$1" = init && mkdir "$HOME/paused" 2>/dev/null; then
  mkdir -p "$4"
  for i in $(seq 1 250); do test -f "$HOME/resume" && break; sleep 0.02; done
fi
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });
  await f.start();
  const { call } = await f.connect();
  const task_id = "aaaa1111";
  const treeBefore = execFileSync("git", ["hash-object", "-t", "tree", "--stdin"], { input: "", encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(f.data, "tasks", task_id + ".json"), JSON.stringify({ task_id, project: job.project, treeBefore }));
  const review = () => call("review_changes", { task_id });
  const first = review();
  await waitFor(() => fs.existsSync(path.join(f.home, "paused")));
  const second = await review();
  touch(path.join(f.home, "resume"));
  assert.equal((await first).error, false);
  assert.equal(second.error, false, second.text);
  assert.deepEqual(fs.readdirSync(path.dirname(f.repo)), ["sample.git"]);
});

test("a directory diff cannot reveal secrets in a pre-update baseline", async (t) => {
  const f = await project(t);
  await f.start();
  const { call } = await f.connect();
  const task_id = await f.launch(call);
  const taskPath = path.join(f.data, "tasks", task_id + ".json");
  const task = JSON.parse(read(taskPath));
  const marker = execFileSync("git", ["--git-dir=" + f.repo, "hash-object", "-w", "--stdin"],
    { input: "synthetic legacy marker", encoding: "utf8" }).trim();
  f.index("update-index", "--add", "--cacheinfo", "100644", marker, "sub/.ENV.local");
  task.treeBefore = f.index("write-tree").trim();
  fs.writeFileSync(taskPath, JSON.stringify(task));
  const directory = await call("review_changes", { task_id, file: "sub" });
  assert.doesNotMatch(directory.text, /synthetic legacy marker/);
  const summary = await call("review_changes", { task_id });
  assert.equal(summary.error, false, summary.text);
  assert.doesNotMatch(summary.text, /\.ENV.local/);
});

test("an uncommitted nested repository does not prevent review", async (t) => {
  const f = await project(t);
  f.git("init", "-q", "nested");
  await f.start();
  const { call } = await f.connect();
  const task_id = await f.launch(call);
  assert.match((await call("review_changes", { task_id })).text, /result.txt/);
});
