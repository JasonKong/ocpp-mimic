# Contributing to ocpp-mimic

Thank you for helping. This page says how to build and test ocpp-mimic, how changes are made, and under which terms contributions are accepted.

## Build and test

You need Node.js 24 (see `.nvmrc`) and pnpm 12 (see `packageManager` in `package.json`).

```bash
pnpm install
pnpm build
pnpm lint && pnpm format:check && pnpm typecheck && pnpm test && pnpm test:scenarios
```

Fuzz tests (`*.fuzz.test.ts`) feed random input to the OCPP-J parser and the RPC layer, the readers of scenarios, personas, load plans, tariffs and logs, the reference price, and real stations of each version (requests made from OCA's request schemas, whose answers must pass OCA's response schemas). `pnpm test` runs a few hundred cases of each with a fixed seed. `FUZZ_RUNS=20000 FUZZ_SEED=<n> pnpm vitest run fuzz` runs more; the **Fuzz** workflow, started by hand in GitHub Actions, does that with a random seed and prints it in its summary, so a failure replays with the same seed. Fix what it finds with a test that keeps it found.

`pnpm serve` starts the engine with the Web UI on <http://127.0.0.1:7300>. The [user guide](docs/guide.md) explains how to use it, and the [design](docs/design.md) how it works.

## How changes are made

- Open an issue first for anything larger than a small fix, so the approach can be agreed before the work.
- One issue, one branch, one pull request. The pull request has a summary and a verification section.
- Everything written to the repository is in English: code, comments, commit messages, pull requests and documentation. `docs/design.zh-CN.md` and `docs/guide.zh-CN.md` are translations; change the English file first.
- A change to the design updates `docs/design.md`. A change users can see (CLI, engine API, Web UI, scenario format, personas, the built-in CSMS, load tests, logs) updates `docs/guide.md` and adds a line to `CHANGELOG.md`.
- `packages/core` stays pure logic without IO; `packages/engine` owns all IO; the CLI and the Web UI only call the engine. `CLAUDE.md` lists these rules in detail.
- Tests use synthetic data only. Do not add logs, identifiers or other data from real charging stations, CSMSs or other projects.
- CI must be green before a pull request is merged.

## Supply chain

- Every GitHub Action is pinned to a commit SHA, with its version in a comment, and every workflow starts read-only (`permissions: contents: read`); a job asks for more only when it needs it. Workflow inputs reach scripts through `env`, never pasted into them. `tools/workflows.test.mjs` checks all three in CI.
- The image's base is pinned by digest. Dependabot (`.github/dependabot.yml`) proposes updates to npm packages, actions and the base image each week, only for versions at least 7 days old, as pnpm's `minimumReleaseAge` asks of installs. Minor and patch updates come grouped; a major update comes in a pull request of its own, so a breaking change holds up nothing else. Node.js stays on 24, an LTS release (the image and `@types/node`), and TypeScript on 6.0 (typescript-eslint and vue-tsc need it): Dependabot does not propose those.
- CodeQL (`codeql.yml`) scans every pull request and main, and OpenSSF Scorecard (`scorecard.yml`) scores the repository each week; both report to the repository's code scanning alerts.

Some of what Scorecard checks are repository settings, which the workflows do not change. The owner sets them:

- branch protection on `main`: pull requests, the CI checks, no force pushes;
- private vulnerability reporting (Security → Settings), which SECURITY.md asks reporters to use;
- code scanning in its advanced setup (the CodeQL workflow), not the default setup, which would refuse the workflow's results.

## Releasing

Releases are cut from `main` by the owner:

1. `node tools/prepare-release.mjs <version>` sets the version everywhere and turns the changelog's Unreleased section into the version's section; edit the section into release notes if needed.
2. Merge that change through a pull request as usual.
3. Tag the merge commit on `main` with `v<version>` and push the tag.

The `release` workflow then runs the CI checks, checks the tag against the version and the changelog, packs and smoke-tests the npm package, builds the image for linux/amd64 and linux/arm64, pushes it to `ghcr.io/jasonkong/ocpp-mimic` with provenance and smoke-tests it on both architectures, and creates the GitHub Release with the changelog section and the tarball. Then it publishes the tarball to npm with provenance, as below. Pull requests that touch packaging run the same package and image checks, the publish script's tests and a dry run of it, without publishing anything.

### Publishing to npm

`tools/npm-publish.mjs` publishes from the `release` workflow. Once set up, it publishes by npm's trusted publishing: npm trusts this repository's `release.yml`, which proves who it is with a short-lived OIDC identity, so no token is stored anywhere. A trusted publisher can only be set up for a package that is already on npm, so the first version needs a token, once:

1. On npmjs.com, create a granular access token with read and write access to packages and a short expiry, and add it to this repository as the Actions secret `NPM_TOKEN`. Release as usual: the `npm` job publishes with the token.
2. In the package's settings on npmjs.com, add a trusted publisher: GitHub Actions, owner `JasonKong`, repository `ocpp-mimic`, workflow `release.yml`, no environment.
3. Delete the `NPM_TOKEN` secret and revoke the token. Under the package's publishing access you can also require two-factor authentication and disallow tokens.

From then on releases publish by trusted publishing; while `NPM_TOKEN` exists, it is used instead. Without either (no token, and the package not on npm yet) the job leaves a notice and the GitHub Release carries the package. A version already on npm is skipped, so a release can be re-run. A prerelease goes to the `next` dist-tag and a version older than `latest` to `previous`, so neither moves `latest`.

Releases up to 0.4.1 cannot be re-run to publish to npm: a re-run uses the workflow of its own tag, and up to 0.4.0 it named the tarball in a form npm reads as a GitHub repository, while 0.4.1's npm job looked for pnpm, which it does not install. They stay on their GitHub Releases.

## Terms for contributions

ocpp-mimic is licensed under the Business Source License 1.1 ([LICENSE](LICENSE)), and its licensor also offers commercial licenses. So that every contribution can be released under both, by submitting a contribution you confirm that:

1. you wrote it, or otherwise have the right to submit it under these terms; and
2. you license it to the licensor and to everyone who receives ocpp-mimic under the Apache License, Version 2.0, which lets the licensor include it in versions released under the Business Source License, under commercial licenses, and under the Change License.

If you cannot agree to this, please open an issue describing the change instead of a pull request.
