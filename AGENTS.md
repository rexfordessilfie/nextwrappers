# AGENTS.md

Guide for contributors and coding agents working in this repo.

## Layout

- `packages/core` — `@nextwrappers/core`: `wrapper`/`stack`/`chain`/`merge` (route handlers), the `*M` middleware variants, and `@nextwrappers/core/pagesapi` (Pages Router API helpers, `createApiHandler`).
- `packages/async-local-storage` — `@nextwrappers/async-local-storage`: `asyncLocalStorage()` wrapper.
- `packages/matching-paths` — `@nextwrappers/matching-paths`: `matchingPaths()` middleware wrapper (uses `path-to-regexp`).
- `examples/als` — Next.js example app for async-local-storage (own lockfile; not part of CI).
- `scripts/pack-smoke.mjs` — pack-and-smoke test for all three packages.
- `.github/workflows/ci.yml` — CI: install, build, test, pack smoke.
- `package.json` (root) — private; only holds scripts that call into each package.

This is **not** a Yarn/npm workspace. Each package has its own `package.json` and `yarn.lock`, installed separately. The add-on packages import core from source (`../../core`), so tsup inlines core into their bundles; they do not depend on `@nextwrappers/core` at runtime.

## Install / build / test

Use Node 20 or 22 (CI uses 22) and Yarn Classic (1.x).

```sh
yarn install:packages   # yarn install --frozen-lockfile in each package
yarn build              # tsup build of core, async-local-storage, matching-paths
yarn test               # AVA suites for core and matching-paths (ALS has no tests)
yarn test:pack          # pack smoke (see below)
```

Per package: `yarn --cwd packages/<name> install|build|test`.

AVA runs the core and matching-paths TypeScript suites via `--import=tsx`. Both suites must pass in CI. Async-local-storage has no AVA tests.

## Pack smoke

`yarn test:pack` (or `node scripts/pack-smoke.mjs [core|async-local-storage|matching-paths] [--skip-build] [--keep]`), for each package:

1. Cleans `dist/` and builds it.
2. Runs `npm pack` and checks that every file named by `main`/`module`/`types`/`exports`/`typesVersions` is in the tarball, and that `types` comes first in each exports condition object.
3. Installs the tarball into a fresh temp consumer.
4. `require()`s and `import`s every public entry (including `@nextwrappers/core/pagesapi`), checks that each condition resolves to the file the exports map names and that the expected runtime exports exist. The CJS check runs with `--no-experimental-require-module` where the flag exists, so an ESM file behind `require` can't slip through.

The consumer install needs registry access (for `path-to-regexp`).

## Packaging notes

- tsup 6.7 with `format: ["esm", "cjs"]` and no `"type": "module"` emits `dist/<entry>.js` (CJS), `dist/<entry>.mjs` (ESM) and `dist/<entry>.d.ts`. The `exports` maps must match those names: `types` → `.d.ts`, `import` → `.mjs`, `require` → `.js`. Put `types` first.
- `@nextwrappers/core@1.1.2` was published with `require` → `./dist/index.cjs`, a file that never existed, so `require("@nextwrappers/core")` failed. Run `yarn test:pack` after any change to entry fields, `exports`, `files` or `tsup.config.ts`.
- Core keeps `typesVersions` for `pagesapi` so consumers on `moduleResolution: node` (node10) can still find its types.
- Changing a package's exports, entry fields or emitted files is a contract change: bump that package's version.
- Each package is published on its own from its directory. `prepublishOnly` cleans and rebuilds.

## Rules

- Never commit, print or log secrets (npm tokens, `.npmrc` auth lines, `.env`).
- Don't publish from CI or from an agent session; publishing is done by hand by the maintainer.
- Leave Next.js (`^13.4.4`) and React majors alone unless that is the point of the change.
