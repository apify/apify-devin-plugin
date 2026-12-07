#!/usr/bin/env node
// Validates this repository as a Devin plugin before it is released and pinned
// in CognitionAI/devin-marketplace.
//
// Structure checks follow Cognition's plugin-template validator
// (scripts/validate-plugins.mjs): manifest name, semver version, skill and
// agent frontmatter, valid JSON. Plugin rules follow what Cognition enforces on
// its own marketplace plugins (scripts/validate.py): shortDescription <= 40
// characters, a relative logo that exists, ${NAME} credential placeholders
// without the MCP_ prefix, symlinks inside the plugin, and MCP servers declared
// in one place only. Manifest paths must stay inside the plugin (Devin rejects
// absolute, ~ and .. paths). Secrets are scanned separately by gitleaks in CI.
//
// Run: node scripts/validate-plugin.mjs [plugin-root]

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const NAME_RE = /^[a-z0-9]+([.-][a-z0-9]+)*$/;
// https://semver.org regex, as used by the release workflow.
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const LOGO_RE = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*\.(svg|png|jpg|jpeg|webp)$/;
const PLACEHOLDER_RE = /\$\{([^}]*)\}/g;
const CREDENTIAL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RUNTIME_PLACEHOLDERS = new Set(["CLAUDE_PLUGIN_ROOT", "PLUGIN_ROOT", "PLUGIN_DATA"]);
const CLIENT_SECRET_KEYS = new Set(["oauthClientSecret", "clientSecret", "client_secret"]);
// Manifest fields that hold plugin-relative paths.
const PATH_FIELDS = ["skills", "agents", "rules", "hooks", "commands"];
// MCP files Devin (or a compatible layout) may read without being told to.
const CONVENTIONAL_MCP = ".mcp.json";
const STRAY_MCP = ["mcp.json", "mcp_config.json"];
const SKIP_DIRS = new Set([".git", "node_modules"]);

export function validatePlugin(root) {
  root = resolve(root);
  const errors = [];
  const fail = (msg) => errors.push(msg);

  checkJsonFiles(root, fail);
  checkSymlinks(root, fail);

  const manifestPath = join(root, ".devin-plugin", "plugin.json");
  if (!existsSync(manifestPath)) {
    fail("missing .devin-plugin/plugin.json");
    return errors;
  }
  const manifest = readJson(manifestPath);
  if (manifest === undefined) return errors; // reported by checkJsonFiles
  if (!isObject(manifest)) {
    fail(".devin-plugin/plugin.json: top level must be an object");
    return errors;
  }

  checkManifest(root, manifest, fail);
  checkSkills(root, manifest, fail);
  checkAgents(root, fail);
  checkMcp(root, manifest, fail);
  return errors;
}

function checkManifest(root, manifest, fail) {
  const where = ".devin-plugin/plugin.json";
  if (manifest.name === undefined) fail(`${where}: "name" is required`);
  else if (typeof manifest.name !== "string" || !NAME_RE.test(manifest.name))
    fail(`${where}: name "${manifest.name}" must be lowercase alphanumeric with single '-' or '.' separators`);

  if (manifest.version === undefined) fail(`${where}: "version" is required`);
  else if (typeof manifest.version !== "string" || !SEMVER_RE.test(manifest.version))
    fail(`${where}: version "${manifest.version}" is not a valid semantic version`);

  const short = manifest.shortDescription;
  if (typeof short !== "string" || !short.trim()) fail(`${where}: shortDescription must be a non-empty string`);
  else if (short.length > 40) fail(`${where}: shortDescription must be 40 characters or fewer (has ${short.length})`);

  if (manifest.logo !== undefined) {
    if (typeof manifest.logo !== "string" || !LOGO_RE.test(manifest.logo))
      fail(`${where}: logo must be a relative image path inside the plugin (no URL, absolute, ~ or .. path)`);
    else if (!isFile(join(root, manifest.logo))) fail(`${where}: logo "${manifest.logo}" does not exist`);
  }

  for (const field of PATH_FIELDS) {
    if (manifest[field] === undefined) continue;
    for (const path of asList(manifest[field])) checkPath(root, `${where}: "${field}"`, path, fail);
  }
}

function checkSkills(root, manifest, fail) {
  const dirs = manifest.skills === undefined ? ["skills"] : asList(manifest.skills).filter((p) => isSafePath(p));
  for (const dir of dirs) {
    const abs = join(root, dir);
    if (!isDir(abs)) continue;
    for (const entry of readdirSync(abs)) {
      if (!isDir(join(abs, entry))) continue;
      const file = join(abs, entry, "SKILL.md");
      if (!existsSync(file)) fail(`${rel(root, join(abs, entry))}: missing SKILL.md`);
      else checkFrontmatter(root, file, entry, fail);
    }
  }
}

// Devin loads agents/<name>.md and agents/<name>/AGENT.md.
function checkAgents(root, fail) {
  const abs = join(root, "agents");
  if (!isDir(abs)) return;
  for (const entry of readdirSync(abs)) {
    const path = join(abs, entry);
    if (isDir(path)) {
      const file = join(path, "AGENT.md");
      if (!existsSync(file)) fail(`${rel(root, path)}: missing AGENT.md`);
      else checkFrontmatter(root, file, entry, fail);
    } else if (entry.endsWith(".md")) {
      checkFrontmatter(root, path, entry.slice(0, -3), fail);
    }
  }
}

function checkFrontmatter(root, file, expectedName, fail) {
  const label = rel(root, file);
  const fm = frontmatter(readFileSync(file, "utf8"));
  if (!fm) return fail(`${label}: missing YAML frontmatter`);
  if (!fm.name) fail(`${label}: frontmatter missing "name"`);
  if (!fm.description) fail(`${label}: frontmatter missing "description"`);
  if (fm.name && fm.name !== expectedName)
    fail(`${label}: frontmatter name "${fm.name}" should match directory "${expectedName}"`);
}

// Top-level `key: value` pairs only, like Cognition's template validator.
function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx > 0 && !/^\s/.test(line)) fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
  }
  return fields;
}

// Resolves every MCP source Devin would read, per
// https://docs.devin.ai/cli/extensibility/plugins/overview (Manifest > MCP Servers),
// and requires exactly one.
function checkMcp(root, manifest, fail) {
  const where = ".devin-plugin/plugin.json";
  const decl = manifest.mcpServers;
  const files = [];
  let inline = null;
  let suppressConvention = false;

  if (typeof decl === "string" || Array.isArray(decl)) {
    files.push(...asList(decl));
  } else if (isObject(decl) && Array.isArray(decl.paths)) {
    files.push(...decl.paths);
    suppressConvention = decl.exclusive === true;
  } else if (isObject(decl)) {
    if (Object.keys(decl).length > 0) {
      inline = decl;
      suppressConvention = true;
    }
  } else if (decl !== undefined) {
    fail(`${where}: "mcpServers" must be a path, a list of paths, or a server map`);
  }

  const sources = new Map(); // label -> server map
  if (inline) sources.set(`${where} (inline)`, inline);
  for (const path of files) {
    if (!checkPath(root, `${where}: "mcpServers"`, path, fail)) continue;
    const label = rel(root, join(root, path));
    sources.set(label, serversIn(root, label, fail));
  }
  if (existsSync(join(root, CONVENTIONAL_MCP)) && !sources.has(CONVENTIONAL_MCP)) {
    if (suppressConvention)
      fail(`${CONVENTIONAL_MCP}: not read because the manifest declares MCP servers elsewhere; remove it so servers are declared in one place`);
    else sources.set(CONVENTIONAL_MCP, serversIn(root, CONVENTIONAL_MCP, fail));
  }
  for (const stray of STRAY_MCP) {
    if (existsSync(join(root, stray)) && !sources.has(stray))
      fail(`${stray}: stray MCP config; declare MCP servers in one place only`);
  }
  if (existsSync(join(root, "plugin.json")))
    fail("root plugin.json: shadow manifest; keep the manifest in .devin-plugin/plugin.json only");

  if (sources.size > 1)
    fail(`MCP servers are declared in more than one place (${[...sources.keys()].join(", ")}); keep one`);

  for (const [label, servers] of sources) {
    if (!servers) continue;
    for (const [name, config] of Object.entries(servers)) checkServer(root, `${label} (${name})`, config, fail);
  }
}

function serversIn(root, label, fail) {
  const data = readJson(join(root, label));
  if (data === undefined) return null; // missing or invalid; reported elsewhere
  const servers = isObject(data) && isObject(data.mcpServers) ? data.mcpServers : data;
  if (!isObject(servers)) {
    fail(`${label}: must contain an "mcpServers" object`);
    return null;
  }
  return servers;
}

function checkServer(root, where, config, fail) {
  if (!isObject(config)) return fail(`${where}: server config must be an object`);
  for (const key of Object.keys(config))
    if (CLIENT_SECRET_KEYS.has(key)) fail(`${where}: "${key}" is a client secret; Devin rejects servers that carry one`);

  let strings;
  if ("command" in config) {
    const args = config.args ?? [];
    const env = config.env ?? {};
    if (!Array.isArray(args)) return fail(`${where}: args must be a list`);
    if (!isObject(env)) return fail(`${where}: env must be an object`);
    if (typeof config.cwd === "string") checkPath(root, `${where}: cwd`, config.cwd, fail, { mustExist: false });
    strings = [config.command, ...args, ...Object.values(env)];
    for (const [key, value] of Object.entries(env)) {
      if (typeof value !== "string") continue;
      for (const name of placeholders(value))
        if (!RUNTIME_PLACEHOLDERS.has(name) && name !== key)
          fail(`${where}: env ${key} references \${${name}}; a saved credential is matched by the env key, so it must be \${${key}}`);
    }
  } else {
    const headers = config.headers ?? {};
    if (typeof config.url !== "string" || !config.url.startsWith("https://"))
      return fail(`${where}: needs an https url or a command`);
    if (!isObject(headers)) return fail(`${where}: headers must be an object`);
    strings = [config.url, ...Object.values(headers)];
  }

  for (const value of strings) {
    if (typeof value !== "string") {
      fail(`${where}: has a non-string value`);
      continue;
    }
    for (const name of placeholders(value)) {
      if (RUNTIME_PLACEHOLDERS.has(name)) continue;
      if (!CREDENTIAL_NAME_RE.test(name)) fail(`${where}: placeholder \${${name}} is not a credential name the runtime can resolve`);
      else if (name.startsWith("MCP_"))
        fail(`${where}: placeholder \${${name}} uses the retired MCP_ prefix; name the credential \${${name.slice(4)}}`);
    }
  }
}

// `${NAME:-default}` falls back to `default` when NAME has no saved value.
function placeholders(value) {
  return [...value.matchAll(PLACEHOLDER_RE)].map((m) => m[1].split(":-", 1)[0]);
}

function isSafePath(path) {
  if (typeof path !== "string" || !path.trim()) return false;
  if (path.startsWith("/") || path.startsWith("\\") || path.startsWith("~") || /^[A-Za-z]:/.test(path)) return false;
  return !path.split(/[\\/]/).includes("..");
}

function checkPath(root, where, path, fail, { mustExist = true } = {}) {
  if (!isSafePath(path)) {
    fail(`${where} path ${JSON.stringify(path)} must be relative to the plugin root (no absolute, ~ or .. paths)`);
    return false;
  }
  if (mustExist && !existsSync(join(root, path))) {
    fail(`${where} path "${path}" does not exist`);
    return false;
  }
  return true;
}

function checkJsonFiles(root, fail) {
  for (const file of walk(root)) {
    if (!file.endsWith(".json") || lstatSync(file).isSymbolicLink()) continue;
    try {
      JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      fail(`${rel(root, file)}: invalid JSON (${e.message})`);
    }
  }
}

function checkSymlinks(root, fail) {
  const realRoot = realpathSync(root);
  for (const file of walk(root)) {
    if (!lstatSync(file).isSymbolicLink()) continue;
    let target;
    try {
      target = realpathSync(file);
    } catch {
      fail(`symlink ${rel(root, file)} is broken`);
      continue;
    }
    if (target !== realRoot && !target.startsWith(realRoot + sep))
      fail(`symlink ${rel(root, file)} must point inside the plugin`);
  }
}

// Yields every file and symlink under root; does not follow symlinks.
function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

const asList = (value) => (Array.isArray(value) ? value : [value]);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isFile = (path) => existsSync(path) && statSync(path).isFile();
const isDir = (path) => existsSync(path) && statSync(path).isDirectory();
const rel = (root, path) => relative(root, path).split(sep).join("/");

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..");
  const errors = validatePlugin(root);
  if (errors.length) {
    console.error(`Plugin validation failed with ${errors.length} error(s):`);
    for (const e of errors) {
      console.error(`  - ${e}`);
      if (process.env.GITHUB_ACTIONS) console.log(`::error title=Plugin validation::${e}`);
    }
    process.exit(1);
  }
  console.log("Plugin validation passed.");
}
