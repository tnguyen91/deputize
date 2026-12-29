import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fixture, host, read, source } from "./fixture.js";

test("HTTP bounds connections and expires incomplete headers while a 45-second call runs", async (t) => {
  const f = await fixture(t);
  const hook = path.join(f.home, "listen.cjs");
  fs.writeFileSync(hook, `const http = require("node:http");
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  require("node:fs").writeFileSync(process.env.HOME + "/limits", JSON.stringify([this.connectionsCheckingInterval, this.maxConnections]));
  return listen.apply(this, args);
};`);
  await f.start(source, ["--require", hook]);
  const limits = JSON.parse(read(path.join(f.home, "limits")));
  const { call } = await f.connect();
  const task = { id: "abc01234", project: "sample", pid: process.pid, runs: 1, runStartedAt: Date.now() };
  fs.writeFileSync(path.join(f.data, "tasks", task.id + ".json"), JSON.stringify(task));
  const socket = net.connect(f.port, host);
  t.after(() => socket.destroy());
  await once(socket, "connect");
  const started = Date.now();
  socket.write("POST /mcp HTTP/1.1\r\nHost: localhost\r\n");
  const expired = once(socket, "data", { signal: AbortSignal.timeout(15000) });
  const waiting = call("task_status", { task_id: task.id, wait_seconds: 45 });
  waiting.catch(() => {}); // A failed header assertion also closes the client.
  const [response] = await expired;
  assert.match(response.toString(), /408 Request Timeout/);
  assert.deepEqual(limits, [2000, 200]);
  assert.match((await waiting).text, /: running/);
  assert.ok(Date.now() - started >= 45000);
});
