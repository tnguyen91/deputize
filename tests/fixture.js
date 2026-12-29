import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
export const bundle = path.resolve("dist/deputize.mjs");
export const source = path.resolve("src/server.js");
export const host = "127.0.0.1";
export const read = (file) => fs.readFileSync(file, "utf8");
export const touch = (file) => fs.writeFileSync(file, "");
export const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

export async function waitFor(check) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail("Timed out waiting for " + check);
}

export async function fixture(t, { installed = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "deputize 50% "));
  const data = path.join(home, "data home");
  const projects = path.join(home, "my projects");
  const config = path.join(home, "user config");
  const bin = path.join(home, "test bin");
  fs.mkdirSync(bin);
  for (const name of ["systemctl", "codex"]) {
    const file = path.join(bin, name);
    fs.copyFileSync(path.join("tests", name), file);
    fs.chmodSync(file, 0o755);
  }
  const listener = net.createServer().listen(0, host);
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const env = {
    HOME: home, DEPUTIZE_HOME: data, DEPUTIZE_PROJECTS: projects, XDG_CONFIG_HOME: config,
    DEPUTIZE_CODEX_BINARY: path.join(bin, "codex"), DEPUTIZE_PORT: String(port), PATH: bin + ":" + process.env.PATH,
  };
  if (!installed) delete env.DEPUTIZE_CODEX_BINARY;
  const keyFile = path.join(data, "remote-key");
  const key = () => read(keyFile).trim();
  const keys = new Set();
  let output = "";
  const capture = (data) => { output += data; };
  const clients = [];
  const servers = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    for (const server of servers) {
      if (server.exitCode === null && !server.signalCode) {
        server.kill();
        await once(server, "exit");
      }
    }
    for (const name of ["children", "service.pid"]) {
      const file = path.join(home, name);
      if (!fs.existsSync(file)) continue;
      for (const pid of read(file).trim().split("\n")) {
        try {
          process.kill(Number(pid));
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
    for (const name of ["service.log", "systemctl.calls", "codex.calls"]) {
      if (fs.existsSync(path.join(home, name))) capture(read(path.join(home, name)));
    }
    fs.rmSync(home, { force: true, recursive: true });
    for (const secret of keys) assert.ok(!output.includes(secret), "Key leaked in output or tool results");
  });

  async function command(entry, args, code = 0) {
    const result = await run(process.execPath, [entry, ...args], { env, timeout: 15000 }).catch((error) => error);
    capture(result.stdout + result.stderr);
    if (fs.existsSync(keyFile)) keys.add(key());
    assert.ok(!result.killed, "Command timed out");
    assert.equal(result.code ?? 0, code, result.stderr);
    return result.stdout + result.stderr;
  }

  async function start(entry = source, nodeArgs = []) {
    if (!fs.existsSync(keyFile)) await command(source, ["remote", "new-key"]);
    const child = spawn(process.execPath, [...nodeArgs, entry, "remote"], { env });
    servers.push(child);
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => assert.fail("Deputize exited early"))]);
    return child;
  }

  async function connect(stdio = false) {
    const transport = stdio
      ? new StdioClientTransport({ command: process.execPath, args: [bundle], env, stderr: "pipe" })
      : new StreamableHTTPClientTransport(new URL(`http://${host}:${port}/mcp`), {
        requestInit: { headers: { "x-api-key": key() } },
      });
    if (stdio) transport.stderr.on("data", capture);
    const client = new Client({ name: "deputize-tests", version: "1" });
    clients.push(client);
    await client.connect(transport);
    assert.equal(transport.sessionId, undefined);
    async function call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      capture(JSON.stringify(result));
      return { error: Boolean(result.isError), text: result.content[0].text };
    }
    return { client, call };
  }

  function request(headers = {}, body = ping, url = "/mcp", method = "POST") {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host, port, method, path: url, signal: AbortSignal.timeout(5000),
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers },
      }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => {
          capture(text + JSON.stringify(res.headers));
          resolve({ status: res.statusCode, headers: res.headers, text });
        });
        res.on("error", reject);
      });
      req.on("error", reject);
      if (Array.isArray(body)) {
        for (const chunk of body) req.write(chunk);
        req.end();
      } else req.end(body);
    });
  }

  return { home, data, projects, config, bin, port, keyFile, key, command, start, connect, request };
}
