import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fixture, read, touch, waitFor } from "./fixture.js";

const job = { project: "sample", instructions: "Write a test file for this project." };

async function session(t, options) {
  const f = await fixture(t, options);
  await f.start();
  const { call } = await f.connect();
  const calls = () => read(path.join(f.home, "codex.calls"));
  const models = (text) => fs.writeFileSync(path.join(f.home, "models"), text);
  const task = (id) => JSON.parse(read(path.join(f.data, "tasks", id + ".json")));
  async function start(options = {}) {
    const result = await call("start_task", { ...job, ...options });
    assert.equal(result.error, false, result.text);
    return result.text.match(/Started task (\w+)/)[1];
  }
  return { ...f, call, calls, models, task, start };
}

test("fresh setup gives just the installation step", async (t) => {
  const { call } = await session(t, { installed: false });
  const result = await call("check_setup");
  assert.equal(result.error, false);
  assert.match(result.text, /not installed.*Next: call install_codex/s);
  assert.doesNotMatch(result.text, /call sign_in|Default model/);
});

test("setup skips model discovery when signed out and tolerates unreadable or empty lists", async (t) => {
  const { call, calls, models, home } = await session(t);
  await call("sign_out");
  const signedOut = await call("check_setup");
  assert.equal(signedOut.error, false);
  assert.match(signedOut.text, /Signed in: no.*Next: call sign_in/s);
  assert.doesNotMatch(signedOut.text, /Default model/);
  assert.doesNotMatch(calls(), /debug models/);
  fs.unlinkSync(path.join(home, "signed-out"));
  for (const data of ["broken", '{"models":[]}']) {
    models(data);
    const setup = await call("check_setup");
    assert.equal(setup.error, false);
    assert.match(setup.text, /Signed in: yes.*list_models/s);
    assert.doesNotMatch(setup.text, /Default model/);
    const result = await call("start_task", job);
    assert.equal(result.error, true);
    assert.match(result.text, /list_models/);
  }
});

test("lowest listed priority is the marked default and tasks save the actual model and effort", async (t) => {
  const f = await session(t);
  const list = (await f.call("list_models")).text;
  assert.match(list, /^cobalt \(default\).*high.*ochre.*steady/s);
  assert.doesNotMatch(list, /hidden/);
  assert.match((await f.call("check_setup")).text, /Default model: cobalt/);
  const task = f.task(await f.start());
  assert.equal(task.model, "cobalt");
  assert.equal(task.effort, "high");
  await waitFor(() => f.calls().includes("--model cobalt --effort high"));
  assert.doesNotMatch(read(path.join(f.data, "codex-home", "config.toml")), /^model\s*=/m);
  f.models(JSON.stringify({ models: [{ visibility: "list", priority: 1, slug: "umber",
    default_reasoning_level: "steady", supported_reasoning_levels: [{ effort: "steady" }] }] }));
  assert.match((await f.call("check_setup")).text, /Default model: umber/);
  const other = f.task(await f.start({ project: "other" }));
  assert.equal(other.model, "umber");
  assert.equal(other.effort, "steady");
  await waitFor(() => f.calls().includes("--model umber --effort steady"));
  assert.equal(f.task(task.id).model, "cobalt");
});

test("valid effort names come from the selected model and errors list real choices", async (t) => {
  const f = await session(t);
  for (const [options, expected] of [
    [{ model: "missing" }, /cobalt, ochre/],
    [{ effort: "steady" }, /quick, high/],
    [{ model: "ochre", effort: "high" }, /quick, steady/],
    [{ effort: "--bad value" }, /Invalid effort.*list_models/i],
  ]) {
    const result = await f.call("start_task", { ...job, ...options });
    assert.equal(result.error, true);
    assert.match(result.text, expected);
  }
  assert.ok(!fs.existsSync(path.join(f.projects, job.project)));
  const id = await f.start({ model: "ochre", effort: "quick" });
  assert.equal(f.task(id).effort, "quick");
  await waitFor(() => f.calls().includes("--model ochre --effort quick"));
});

test("continue_task preserves a supported effort and replaces an unsupported one only on model change", async (t) => {
  const f = await session(t);
  fs.mkdirSync(path.join(f.projects, job.project));
  touch(path.join(f.projects, job.project, "finish"));
  const task_id = await f.start();
  const resume = async (model, effort) => {
    await waitFor(async () => (await f.call("task_status", { task_id })).text.includes(": finished"));
    return f.call("continue_task", { task_id, message: "Continue", model, effort });
  };
  const invalid = await resume("ochre", "high");
  assert.equal(invalid.error, true);
  assert.match(invalid.text, /quick, steady/);
  assert.equal(f.task(task_id).runs, 1);
  for (const [model, effort, expected] of [
    ["ochre", undefined, "steady"], ["cobalt", undefined, "high"],
    ["cobalt", "quick", "quick"], ["ochre", undefined, "quick"], [undefined, undefined, "quick"],
  ]) {
    const result = await resume(model, effort);
    assert.equal(result.error, false, result.text);
    assert.equal(f.task(task_id).model, model ?? "ochre");
    assert.equal(f.task(task_id).effort, expected);
  }
  await waitFor(() => f.calls().includes("--model ochre --effort quick resume demo-thread"));
  f.models(JSON.stringify({ models: [{ visibility: "list", priority: 1, slug: "ochre",
    default_reasoning_level: "steady", supported_reasoning_levels: [{ effort: "steady" }] }] }));
  const stale = await resume();
  assert.equal(stale.error, true);
  assert.match(stale.text, /steady/);
});
