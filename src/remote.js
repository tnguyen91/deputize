import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual, webcrypto } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const unit = "deputize.service";
const unitFolder = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user");
const unitFile = path.join(unitFolder, unit);
// The shell always has a PATH, so the installed one wins. Only the service gets it: setup itself must not search it.
let servicePath = process.env.PATH || "";
// This runs before anything reads the settings, here or in server.js.
if (process.platform === "linux" && /^(remote setup|wait)\b/.test(process.argv.slice(2).join(" ")) && fs.existsSync(unitFile)) {
  for (const [, setting] of fs.readFileSync(unitFile, "utf8").matchAll(/^Environment=("(?:DEPUTIZE_\w+|PATH)=.*")$/gm)) {
    const [, name, value] = JSON.parse(setting.replaceAll("%%", "%")).match(/^(\w+)=(.*)$/s);
    if (name === "PATH") servicePath = value;
    else process.env[name] ??= value;
  }
}

export const deputizeHome = path.resolve(process.env.DEPUTIZE_HOME || path.join(os.homedir(), ".deputize"));
export const keyFile = path.join(deputizeHome, "remote-key");
const host = "127.0.0.1";
const port = Number(process.env.DEPUTIZE_PORT || 8787);
const bodyLimit = 1024 * 1024;

export function writeAtomic(file, contents, keepExisting = false) {
  const temporary = file + "." + randomBytes(8).toString("hex");
  try {
    fs.writeFileSync(temporary, contents, { mode: 0o600, flag: "wx" });
    if (!keepExisting) return fs.renameSync(temporary, file);
    // link publishes a complete key only if no other setup has already created it.
    try {
      fs.linkSync(temporary, file);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function ensurePrivateHome() {
  fs.mkdirSync(deputizeHome, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(deputizeHome, 0o700);
}

export function newKey(keepExisting = false) {
  ensurePrivateHome();
  if (!keepExisting || !readKey()) writeAtomic(keyFile, randomBytes(32).toString("base64url") + "\n", keepExisting);
  if (!keepExisting) console.log(`Key replaced. Update Claude's x-api-key header with the contents of ${keyFile}. Keep it private.`);
}

export function readKey() {
  try {
    const key = fs.readFileSync(keyFile, "utf8").trim();
    if (!/^[\w-]{43}$/.test(key)) throw new Error(`Invalid key in ${keyFile}. Run node dist/deputize.mjs remote new-key.`);
    return key;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

const digest = (value) => createHash("sha256").update(value).digest();

function authorized(headers, key) {
  if (!key) return false;
  const bearer = headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
  const expected = digest(key);
  return [headers["x-api-key"], bearer].some((value) => value && timingSafeEqual(digest(value), expected));
}

// Funnel sends all clients through the same local address.
const good = [];
const bad = [];
function overLimit(times, limit) {
  const now = Date.now();
  while (times[0] <= now - 60_000) times.shift();
  if (times.length >= limit) return true;
  times.push(now);
  return false;
}

function rejectRequest(res, status, message, headers = {}) {
  res.writeHead(status, { "Content-Type": "text/plain", Connection: "close", ...headers });
  res.end(message);
}

async function handleRequest(req, res, buildServer) {
  if (req.url.split("?")[0] !== "/mcp") return rejectRequest(res, 404, "Unknown path. Send requests to /mcp.");
  if (req.method !== "POST") return rejectRequest(res, 405, "Unsupported method. Use POST.", { Allow: "POST" });
  const key = readKey();
  const valid = authorized(req.headers, key);
  if (valid ? overLimit(good, 300) : overLimit(bad, 20)) {
    return rejectRequest(res, 429, "Too many requests. Try again in a minute.");
  }
  if (!valid) return rejectRequest(res, 401, "Missing or incorrect key. Check the x-api-key header.", { "WWW-Authenticate": "Bearer" });

  const chunks = [];
  let size = 0;
  if (Number(req.headers["content-length"]) > bodyLimit) return rejectRequest(res, 413, "Body exceeds 1 MB. Send a smaller request.");
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) return rejectRequest(res, 413, "Body exceeds 1 MB. Send a smaller request.");
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return rejectRequest(res, 400, "Invalid JSON. Check the request body and try again.");
  }
  if (res.destroyed) return;
  const server = buildServer(key);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once("close", () => server.close().catch(() => console.error("Could not close the MCP transport. Restart Deputize if this persists.")));
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

function checkPort() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port. Set DEPUTIZE_PORT to an integer from 1 to 65535.");
}

export function serve(buildServer) {
  checkPort();
  // Node 18 doesn't expose the global crypto used by the SDK.
  globalThis.crypto ??= webcrypto;
  const server = http.createServer({ headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 2000 }, (req, res) => {
    res.on("error", () => res.destroy());
    handleRequest(req, res, buildServer).catch((error) => {
      if (res.destroyed || req.aborted) return;
      console.error("MCP request failed. Check the key file and server configuration.", error.code || error.name);
      if (res.headersSent) res.destroy();
      else rejectRequest(res, 500, "Request failed. Check the Deputize logs and retry.");
    });
  });
  server.maxConnections = 200;
  server.on("error", (error) => {
    console.error(error.code === "EADDRINUSE"
      ? `Port ${port} is already in use. Stop the other listener or change DEPUTIZE_PORT.`
      : `Could not listen on ${host}:${port}. Check the port and permissions. ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.log(`Deputize listening on http://${host}:${port}/mcp. Key file: ${keyFile}`));
}

function probe() {
  return new Promise((resolve) => {
    const req = http.request({ host, port, method: "POST", path: "/mcp", signal: AbortSignal.timeout(1000) }, (res) => {
      res.resume();
      resolve(res.statusCode === 401 && res.headers["www-authenticate"] === "Bearer");
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}

async function installService(projectsRoot) {
  const bundle = path.join(deputizeHome, "deputize.mjs");
  writeAtomic(bundle, fs.readFileSync(process.argv[1]));
  fs.mkdirSync(unitFolder, { recursive: true });
  const environment = {
    DEPUTIZE_PROJECTS: projectsRoot, DEPUTIZE_HOME: deputizeHome, DEPUTIZE_PORT: port,
    ...(process.env.DEPUTIZE_CODEX_BINARY && { DEPUTIZE_CODEX_BINARY: process.env.DEPUTIZE_CODEX_BINARY }),
    // Without the Set, the installed PATH would grow with every setup.
    PATH: [...new Set([path.dirname(process.execPath), ...servicePath.split(":"), "/usr/local/bin", "/usr/bin", "/bin"])]
      .filter(Boolean).join(":"),
  };
  const quote = (value) => JSON.stringify(value).replaceAll("%", "%%");
  const argument = (value) => quote(value).replaceAll("$", () => "$$");
  writeAtomic(unitFile, `[Unit]
Description=Deputize

[Service]
ExecStart=${argument(process.execPath)} ${argument(bundle)} remote
${Object.entries(environment).map(([name, value]) => "Environment=" + quote(name + "=" + value)).join("\n")}
KillMode=process
Restart=on-failure

[Install]
WantedBy=default.target
`);
  const run = promisify(execFile);
  try {
    await run("systemctl", ["--user", "daemon-reload"]);
    await run("systemctl", ["--user", "enable", unit]);
    await run("systemctl", ["--user", "restart", unit]);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("systemctl was not found. Run setup on a Linux system with systemd user services.");
    throw new Error(`Could not start ${unit}. Check systemctl --user status ${unit} and retry setup.`);
  }
  for (let i = 0; i < 40; i++) {
    if (await probe()) return;
    await delay(200);
  }
  throw new Error(`No Deputize response on ${host}:${port}. Check systemctl --user status ${unit}.`);
}

export async function setup(projectsRoot) {
  checkPort();
  const linux = process.platform === "linux";
  if (linux && !process.argv[1].endsWith(".mjs")) {
    throw new Error("Build first with npm run build, then run node dist/deputize.mjs remote setup.");
  }
  newKey(true);
  if (linux) await installService(projectsRoot);
  console.log(`1. Keep the key in ${keyFile} private. Anyone with it can run tasks on this computer.
2. ${linux
    ? "Deputize is running. To keep it running after logout, run loginctl enable-linger."
    : "Keep node dist/deputize.mjs remote running in a separate terminal."}
3. Install Tailscale, sign in and run ${linux ? "sudo " : ""}tailscale funnel --bg ${port}
4. In Claude, add a personal connector. Append /mcp to the public HTTPS address. Choose API key and send the file contents as x-api-key.
5. Ask Claude to call check_setup and follow the sign-in steps.`);
}
