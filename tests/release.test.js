import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

// Source archives have no Git index. Include their release files too.
function archiveFiles(folder = ".") {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(folder, entry.name);
    if (entry.isFile()) return [file];
    if (!entry.isDirectory() || ["node_modules", "dist"].includes(entry.name)) return [];
    if (entry.name.startsWith(".") && entry.name !== ".github") return [];
    return archiveFiles(file);
  });
}

test("release files contain no personal paths, emails, private Funnel hosts or retired name", () => {
  const files = fs.existsSync(".git/HEAD") || (fs.existsSync(".git") && fs.statSync(".git").isFile())
    ? execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean)
    : archiveFiles();
  assert.ok(files.includes("src/server.js") && files.includes("README.md"));
  const patterns = {
    "home path": /[\\/](?:home|Users|root)[\\/]+[\w.-]+/i,
    "email address": /[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i,
    "retired name": new RegExp("as" + "tra", "i"),
  };
  const problems = [];
  for (const file of files) {
    if (/^\.env(?:\.|$)/i.test(path.basename(file))) continue;
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) continue;
    const source = file + "\n" + fs.readFileSync(file, "utf8");
    for (const [label, pattern] of Object.entries(patterns)) {
      if (pattern.test(source)) problems.push(file + " contains a " + label);
    }
    for (const host of source.match(/(?:[\w-]+\.)+ts\.net\b/gi) ?? []) {
      if (host.toLowerCase() !== "example.ts.net") problems.push(file + " contains a private Funnel host");
    }
  }
  assert.deepEqual(problems, []);
});
