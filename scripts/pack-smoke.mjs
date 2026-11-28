#!/usr/bin/env node
// Pack-and-smoke test for the published packages.
//
// For each package: clean build, `npm pack`, check that every file referenced
// by main/module/types/exports/typesVersions is in the tarball, install the
// tarball into a fresh temp consumer, then `require()` and `import` every
// public entry and check the expected named exports.
//
// Usage:
//   node scripts/pack-smoke.mjs                 # all packages
//   node scripts/pack-smoke.mjs core            # one or more by directory name
//   node scripts/pack-smoke.mjs --skip-build    # reuse existing dist/
//   node scripts/pack-smoke.mjs --keep          # keep temp dirs for debugging
//
// Requires: node >= 20, npm, yarn (Classic) and per-package node_modules
// (run `yarn install:packages` first).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Public entries per package, with the runtime exports each must provide.
 * Type-only exports are not checked here (they do not exist at runtime).
 */
const PACKAGES = {
  core: {
    name: "@nextwrappers/core",
    entries: {
      ".": {
        function: [
          "wrapper",
          "merge",
          "stack",
          "chain",
          "wrapperM",
          "mergeM",
          "stackM",
          "chainM"
        ]
      },
      "./pagesapi": {
        function: ["wrapper", "merge", "stack", "chain", "createApiHandler"],
        object: ["HTTP_METHODS"]
      }
    }
  },
  "async-local-storage": {
    name: "@nextwrappers/async-local-storage",
    entries: { ".": { function: ["asyncLocalStorage"] } }
  },
  "matching-paths": {
    name: "@nextwrappers/matching-paths",
    entries: { ".": { function: ["matchingPaths"] } }
  }
};

const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const keep = args.includes("--keep");
const selected = args.filter((a) => !a.startsWith("--"));
for (const s of selected) {
  if (!PACKAGES[s]) {
    console.error(`[pack-smoke] unknown package "${s}" (expected one of: ${Object.keys(PACKAGES).join(", ")})`);
    process.exit(2);
  }
}
const dirs = selected.length ? selected : Object.keys(PACKAGES);

// Node >= 22.12 can require() ESM files, which would hide a CJS entry that is
// really ESM. Turn that off for the CJS check where the flag exists.
const cjsNodeFlags = process.allowedNodeEnvironmentFlags.has("--experimental-require-module")
  ? ["--no-experimental-require-module"]
  : [];

function fail(msg) {
  throw new Error(msg);
}

function run(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, {
    stdio: opts.capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
    ...opts
  });
}

/** Collect every file path a manifest points at. */
function referencedFiles(pkg) {
  const refs = new Set();
  const add = (v) => {
    if (typeof v === "string") {
      if (!v.includes("*")) refs.add(path.posix.normalize(v.replace(/^\.\//, "")));
    } else if (Array.isArray(v)) v.forEach(add);
    else if (v && typeof v === "object") Object.values(v).forEach(add);
  };
  add(pkg.main);
  add(pkg.module);
  add(pkg.types);
  add(pkg.typings);
  add(pkg.exports);
  add(pkg.typesVersions);
  return [...refs];
}

/** Every conditional export object must list `types` first. */
function checkTypesFirst(pkg) {
  const visit = (key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.includes("types") && keys[0] !== "types") {
        fail(`${pkg.name}: exports["${key}"] must put "types" before other conditions (got ${keys.join(", ")})`);
      }
      for (const [k, child] of Object.entries(v)) visit(k, child);
    }
  };
  if (pkg.exports) for (const [k, v] of Object.entries(pkg.exports)) visit(k, v);
}

function specifier(name, entry) {
  return entry === "." ? name : `${name}/${entry.replace(/^\.\//, "")}`;
}

/** Source for a consumer script that checks exports (shared between CJS and ESM). */
function checkSource(kind, name, entries, pkgExports) {
  const condition = kind === "cjs" ? "require" : "import";
  const lines = [];
  if (kind === "cjs") lines.push(`const assert = require("node:assert/strict");`);
  else lines.push(`import assert from "node:assert/strict";`);
  lines.push(`const results = [];`);
  if (kind === "esm") lines.push(`const load = async (s) => import(s);`);
  else lines.push(`const load = async (s) => require(s);`);
  lines.push(`const resolve = (s) => ${kind === "cjs" ? "require.resolve(s)" : "import.meta.resolve(s)"};`);
  lines.push(`(async () => {`);
  for (const [entry, expected] of Object.entries(entries)) {
    const spec = specifier(name, entry);
    lines.push(`  {`);
    lines.push(`    const spec = ${JSON.stringify(spec)};`);
    lines.push(`    const resolved = String(resolve(spec)).replace(/\\\\/g, "/");`);
    const target = pkgExports[entry]?.[condition];
    if (typeof target !== "string") fail(`${name}: exports["${entry}"].${condition} must be a string path`);
    const suffix = `/node_modules/${name}/${target.replace(/^\.\//, "")}`;
    lines.push(
      `    assert.ok(resolved.endsWith(${JSON.stringify(suffix)}), spec + " (${condition}) resolved to " + resolved + ", expected ${suffix}");`
    );
    lines.push(`    const mod = await load(spec);`);
    for (const fn of expected.function ?? []) {
      lines.push(`    assert.equal(typeof mod[${JSON.stringify(fn)}], "function", spec + " should export function ${fn}");`);
    }
    for (const obj of expected.object ?? []) {
      lines.push(`    assert.equal(typeof mod[${JSON.stringify(obj)}], "object", spec + " should export object ${obj}");`);
    }
    lines.push(`    results.push(spec + " -> " + resolved.replace(/^.*node_modules\\//, ""));`);
    lines.push(`  }`);
  }
  lines.push(`  for (const r of results) console.log("  ok ${kind}: " + r);`);
  lines.push(`})().catch((e) => { console.error(e); process.exit(1); });`);
  return lines.join("\n") + "\n";
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nextwrappers-pack-smoke-"));
let failed = false;

try {
  for (const dir of dirs) {
    const { name, entries } = PACKAGES[dir];
    const pkgDir = path.join(root, "packages", dir);
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    if (pkg.name !== name) fail(`packages/${dir}/package.json name is ${pkg.name}, expected ${name}`);
    console.log(`\n[pack-smoke] ${name}@${pkg.version}`);

    checkTypesFirst(pkg);
    for (const entry of Object.keys(entries)) {
      if (!pkg.exports?.[entry]) fail(`${name}: exports is missing "${entry}"`);
    }

    if (!skipBuild) {
      fs.rmSync(path.join(pkgDir, "dist"), { recursive: true, force: true });
      run("yarn", ["--cwd", pkgDir, "build"]);
    }

    // npm pack --json prints the tarball name and file list.
    const packDir = path.join(tmpRoot, `${dir}-pack`);
    fs.mkdirSync(packDir);
    const packOut = run("npm", ["pack", "--json", "--pack-destination", packDir], {
      cwd: pkgDir,
      capture: true
    });
    const [info] = JSON.parse(packOut);
    const tarball = path.join(packDir, info.filename);
    const shipped = new Set(info.files.map((f) => f.path));
    console.log(`  packed ${info.filename} (${info.files.length} files)`);

    const missing = referencedFiles(pkg).filter((f) => !shipped.has(f));
    if (missing.length) {
      fail(`${name}: package.json references files not in the tarball: ${missing.join(", ")}\n  shipped: ${[...shipped].join(", ")}`);
    }

    // Fresh consumer: only the tarball (and its declared dependencies).
    const consumer = path.join(tmpRoot, `${dir}-consumer`);
    fs.mkdirSync(consumer);
    fs.writeFileSync(
      path.join(consumer, "package.json"),
      JSON.stringify({ name: `smoke-${dir}`, private: true, version: "0.0.0" }, null, 2)
    );
    run(
      "npm",
      ["install", tarball, "--no-audit", "--no-fund", "--ignore-scripts", "--no-package-lock", "--loglevel=error"],
      { cwd: consumer }
    );

    fs.writeFileSync(path.join(consumer, "check.cjs"), checkSource("cjs", name, entries, pkg.exports));
    fs.writeFileSync(path.join(consumer, "check.mjs"), checkSource("esm", name, entries, pkg.exports));
    run(process.execPath, [...cjsNodeFlags, "check.cjs"], { cwd: consumer });
    run(process.execPath, ["check.mjs"], { cwd: consumer });
    console.log(`  PASS ${name}`);
  }
} catch (e) {
  failed = true;
  console.error(`\n[pack-smoke] FAIL: ${e.message}`);
} finally {
  if (keep) console.log(`\n[pack-smoke] temp dir kept: ${tmpRoot}`);
  else fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log(`\n[pack-smoke] all packages passed: ${dirs.join(", ")}`);
