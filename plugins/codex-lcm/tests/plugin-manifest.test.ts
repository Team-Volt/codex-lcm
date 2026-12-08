import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { CODEX_HOOK_NAMES, CODEX_HOST } from "../src/host-profile.ts";

test("npm package includes runtime wiring and excludes local evidence", () => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "lcm-pack-cache-"));
  try {
    const result = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "--cache", cache], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const packed: unknown = JSON.parse(result.stdout);
    assert.ok(Array.isArray(packed));
    const files = packed[0].files.map((file: { path: string }) => file.path) as string[];
    for (const required of [".codex-plugin/plugin.json", ".mcp.json", "bin/codex-lcm", "hooks/hooks.codex.json", "skills/lcm-recall/SKILL.md", "src/cli.ts", "LICENSE"]) {
      assert.ok(files.includes(required), required);
    }
    assert.deepEqual(files.filter((file) => /(^|\/)(\.omo|\.superpowers|\.codegraph|tests|node_modules)(\/|$)/u.test(file)), []);
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

test("Codex plugin manifest points to MCP and skills", () => {
  const manifest = JSON.parse(fs.readFileSync(".codex-plugin/plugin.json", "utf8"));
  const packageJson = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const lockfile = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));

  assert.equal(manifest.name, "codex-lcm");
  assert.equal(manifest.version, packageJson.version);
  assert.equal(lockfile.version, packageJson.version);
  assert.equal(lockfile.packages[""].version, packageJson.version);
  assert.equal(manifest.license, "MIT");
  assert.equal(manifest.author.name, "Team Volt");
  assert.equal(manifest.mcpServers, "./.mcp.json");
  assert.equal(manifest.hooks, "./hooks/hooks.codex.json");
  assert.equal(manifest.skills, "./skills/");
  assert.equal(manifest.interface.displayName, "Codex LCM");
  assert.equal(manifest.interface.developerName, "Team Volt");
});

test("package and repository declare the MIT license", () => {
  const packageJson = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const packageLicense = fs.readFileSync("LICENSE", "utf8");
  const repositoryLicense = fs.readFileSync("../../LICENSE", "utf8");

  assert.equal(packageJson.license, "MIT");
  assert.equal(packageJson.author, "Team Volt");
  assert.equal(packageLicense, repositoryLicense);
  assert.match(packageLicense, /^MIT License$/mu);
  assert.match(packageLicense, /^Copyright \(c\) 2026 Team Volt$/mu);
});

test("plugin includes a compact skill with routable frontmatter", () => {
  const skill = fs.readFileSync("skills/lcm-recall/SKILL.md", "utf8");
  const frontmatterEnd = skill.indexOf("\n---\n", 4);

  assert.notEqual(frontmatterEnd, -1);
  const frontmatter = skill.slice(0, frontmatterEnd + 5);
  assert.match(frontmatter, /^---\n/mu);
  assert.match(frontmatter, /^name: lcm-recall$/mu);
  assert.match(frontmatter, /^description: \S/mu);
  assert.match(frontmatter, /Use first/u);
  assert.match(frontmatter, /what did we do/u);
  assert.match(frontmatter, /source-backed session evidence/u);
  assert.match(frontmatter, /curated memory/u);
  assert.equal(Buffer.byteLength(skill, "utf8") <= 6_000, true);
});

test("MCP manifest registers the local stdio server", () => {
  const manifest = JSON.parse(fs.readFileSync(".mcp.json", "utf8"));

  assert.deepEqual(manifest.mcpServers["codex-lcm"], {
    cwd: ".",
    command: "node",
    args: ["./bin/codex-lcm", "mcp"],
  });
});

test("hook manifest registers all required Codex lifecycle hooks", () => {
  const manifest = JSON.parse(fs.readFileSync("hooks/hooks.codex.json", "utf8"));
  const events = [...CODEX_HOOK_NAMES];

  assert.deepEqual(Object.keys(manifest.hooks), events);
  assert.deepEqual(Object.keys(CODEX_HOST.hooks), events);
  for (const event of events) {
    const command = manifest.hooks[event][0].hooks[0].command;
    assert.match(command, new RegExp(CODEX_HOST.pluginRootToken.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
    assert.doesNotMatch(command, /CLAUDE_PLUGIN_ROOT/u);
    assert.doesNotMatch(command, /CURSOR_PLUGIN_ROOT/u);
    assert.match(command, new RegExp(`codex-lcm" hook ${event}`, "u"));
  }
});

test("marketplace entry installs the repository plugin root", () => {
  const marketplace = JSON.parse(fs.readFileSync("../../.agents/plugins/marketplace.json", "utf8"));

  assert.equal(marketplace.name, "codex-lcm");
  assert.equal(marketplace.plugins[0].name, "codex-lcm");
  assert.deepEqual(marketplace.plugins[0].source, { source: "local", path: "./plugins/codex-lcm" });
  assert.equal(marketplace.plugins[0].policy.installation, "AVAILABLE");
  assert.equal(marketplace.plugins[0].policy.authentication, "ON_INSTALL");
});
