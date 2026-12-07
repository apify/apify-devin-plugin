// Run: node --test scripts/validate-plugin.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { validatePlugin } from "./validate-plugin.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const SKILL = "---\nname: hello\ndescription: Says hello.\n---\n\n# Hello\n";

// Builds a minimal valid plugin; `manifest` is merged over the defaults and
// `files` adds or replaces files (null removes one).
function makePlugin({ manifest = {}, files = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "devin-plugin-"));
  const all = {
    ".devin-plugin/plugin.json": JSON.stringify({
      name: "apify",
      version: "1.0.0",
      shortDescription: "Short and sweet",
      skills: "skills",
      ...manifest,
    }),
    "skills/hello/SKILL.md": SKILL,
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    if (content === null) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function errorsFor(options) {
  const root = makePlugin(options);
  try {
    return validatePlugin(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertError(errors, pattern) {
  assert.ok(
    errors.some((e) => pattern.test(e)),
    `expected an error matching ${pattern}, got:\n${errors.join("\n") || "(none)"}`,
  );
}

const httpServer = (extra = {}) => ({ apify: { url: "https://mcp.apify.com/", transport: "http", ...extra } });

test("the repository itself passes", () => {
  assert.deepEqual(validatePlugin(repoRoot), []);
});

test("a minimal plugin passes", () => {
  assert.deepEqual(errorsFor(), []);
});

test("manifest: missing manifest", () => {
  assertError(errorsFor({ files: { ".devin-plugin/plugin.json": null } }), /missing \.devin-plugin\/plugin\.json/);
});

test("manifest: name is required and must be lowercase with - or . separators", () => {
  assertError(errorsFor({ manifest: { name: undefined } }), /"name" is required/);
  assertError(errorsFor({ manifest: { name: "Apify_Plugin" } }), /name "Apify_Plugin"/);
  assert.deepEqual(errorsFor({ manifest: { name: "acme.tools" } }), []);
});

test("manifest: version must be semver", () => {
  assertError(errorsFor({ manifest: { version: undefined } }), /"version" is required/);
  assertError(errorsFor({ manifest: { version: "1.0" } }), /not a valid semantic version/);
  assertError(errorsFor({ manifest: { version: "v1.0.0" } }), /not a valid semantic version/);
  assert.deepEqual(errorsFor({ manifest: { version: "1.2.0-beta.1" } }), []);
});

test("manifest: shortDescription is required and at most 40 characters", () => {
  assertError(errorsFor({ manifest: { shortDescription: undefined } }), /shortDescription/);
  assertError(errorsFor({ manifest: { shortDescription: "  " } }), /shortDescription/);
  assertError(errorsFor({ manifest: { shortDescription: "x".repeat(41) } }), /40 characters or fewer/);
  assert.deepEqual(errorsFor({ manifest: { shortDescription: "x".repeat(40) } }), []);
});

test("json: every JSON file must parse", () => {
  assertError(errorsFor({ files: { "hooks.json": "{ not json" } }), /hooks\.json: invalid JSON/);
  assertError(errorsFor({ files: { ".devin-plugin/plugin.json": "{" } }), /plugin\.json: invalid JSON/);
});

test("skills: SKILL.md needs frontmatter with name and description matching the directory", () => {
  assertError(errorsFor({ files: { "skills/hello/SKILL.md": "# Hello\n" } }), /missing YAML frontmatter/);
  assertError(
    errorsFor({ files: { "skills/hello/SKILL.md": "---\nname: hello\n---\n" } }),
    /frontmatter missing "description"/,
  );
  assertError(
    errorsFor({ files: { "skills/hello/SKILL.md": "---\nname: other\ndescription: x\n---\n" } }),
    /name "other" should match directory "hello"/,
  );
  assertError(errorsFor({ files: { "skills/empty/notes.md": "x" } }), /missing SKILL\.md/);
});

test("agents: flat and directory agents need frontmatter", () => {
  assertError(errorsFor({ files: { "agents/apify.md": "# no frontmatter\n" } }), /agents\/apify\.md: missing YAML frontmatter/);
  assertError(
    errorsFor({ files: { "agents/reviewer/AGENT.md": "---\nname: reviewer\n---\n" } }),
    /frontmatter missing "description"/,
  );
  assert.deepEqual(errorsFor({ files: { "agents/apify.md": "---\nname: apify\ndescription: Routes.\n---\n" } }), []);
});

test("paths: manifest paths must be relative, without ~ or ..", () => {
  assertError(errorsFor({ manifest: { skills: "/abs/skills" } }), /"skills".*must be relative/);
  assertError(errorsFor({ manifest: { skills: "~/skills" } }), /"skills".*must be relative/);
  assertError(errorsFor({ manifest: { skills: ["skills", "../other"] } }), /"skills".*must be relative/);
  assertError(errorsFor({ manifest: { mcpServers: "../mcp.json" } }), /"mcpServers".*must be relative/);
  assertError(errorsFor({ manifest: { skills: "missing" } }), /"skills" path "missing" does not exist/);
});

test("logo: must be a relative path to an existing image", () => {
  assertError(errorsFor({ manifest: { logo: "https://apify.com/logo.svg" } }), /logo.*relative/);
  assertError(errorsFor({ manifest: { logo: "../logo.svg" } }), /logo.*relative/);
  assertError(errorsFor({ manifest: { logo: "logo.svg" } }), /logo "logo.svg" does not exist/);
  assert.deepEqual(errorsFor({ manifest: { logo: "logo.svg" }, files: { "logo.svg": "<svg/>" } }), []);
});

test("mcp: credential placeholders must be plain ${NAME} without the MCP_ prefix", () => {
  const headers = (value) => ({ manifest: { mcpServers: httpServer({ headers: { Authorization: value } }) } });
  assertError(errorsFor(headers("Bearer ${MCP_APIFY_TOKEN}")), /retired MCP_ prefix.*\$\{APIFY_TOKEN\}/);
  assertError(errorsFor(headers("Bearer ${apify-token}")), /not a credential name/);
  assert.deepEqual(errorsFor(headers("Bearer ${APIFY_TOKEN}")), []);
  assert.deepEqual(errorsFor(headers("Bearer ${APIFY_TOKEN:-anonymous}")), []);
});

test("mcp: a stdio env value must reference its own key", () => {
  const stdio = (env) => ({ manifest: { mcpServers: { apify: { command: "npx", args: ["-y", "x"], env } } } });
  assertError(errorsFor(stdio({ APIFY_TOKEN: "${TOKEN}" })), /env APIFY_TOKEN references \$\{TOKEN\}/);
  assert.deepEqual(errorsFor(stdio({ APIFY_TOKEN: "${APIFY_TOKEN}" })), []);
  assert.deepEqual(errorsFor(stdio({ ROOT: "${PLUGIN_ROOT}/bin" })), []);
});

test("mcp: no client secrets and only https urls", () => {
  assertError(errorsFor({ manifest: { mcpServers: httpServer({ oauthClientSecret: "x" }) } }), /client secret/);
  assertError(errorsFor({ manifest: { mcpServers: { apify: { url: "http://mcp.apify.com/" } } } }), /https url/);
});

test("mcp: placeholders in a referenced .mcp.json are checked too", () => {
  const errors = errorsFor({
    manifest: { mcpServers: ".mcp.json" },
    files: { ".mcp.json": JSON.stringify({ mcpServers: httpServer({ headers: { Authorization: "${MCP_X}" } }) }) },
  });
  assertError(errors, /\.mcp\.json.*retired MCP_ prefix/);
});

test("mcp: servers are declared in one place only", () => {
  const dotMcp = JSON.stringify({ mcpServers: httpServer() });
  // The manifest pointing at the conventional file is a single source.
  assert.deepEqual(errorsFor({ manifest: { mcpServers: ".mcp.json" }, files: { ".mcp.json": dotMcp } }), []);
  assert.deepEqual(errorsFor({ files: { ".mcp.json": dotMcp } }), []);
  assert.deepEqual(errorsFor({ manifest: { mcpServers: httpServer() } }), []);

  assertError(
    errorsFor({ manifest: { mcpServers: "config/mcp.json" }, files: { "config/mcp.json": dotMcp, ".mcp.json": dotMcp } }),
    /declared in more than one place/,
  );
  assertError(errorsFor({ manifest: { mcpServers: httpServer() }, files: { ".mcp.json": dotMcp } }), /\.mcp\.json/);
  assertError(errorsFor({ files: { "mcp.json": dotMcp } }), /mcp\.json/);
  assertError(errorsFor({ files: { "mcp_config.json": dotMcp } }), /mcp_config\.json/);
  assertError(errorsFor({ files: { "plugin.json": "{}" } }), /root plugin\.json/);
  assertError(errorsFor({ manifest: { mcpServers: "config/missing.json" } }), /does not exist/);
});

test("symlinks must stay inside the plugin", () => {
  const root = makePlugin({ files: { "docs/readme.md": "x" } });
  try {
    symlinkSync(join(root, "docs/readme.md"), join(root, "inside.md"));
    assert.deepEqual(validatePlugin(root), []);
    symlinkSync(tmpdir(), join(root, "outside"));
    assertError(validatePlugin(root), /symlink outside must point inside the plugin/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
