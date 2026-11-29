# Threat model

This is ocpp-mimic's threat model: what it exposes, who could misuse that, and what stops them. It goes through each entry point with STRIDE (spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege). Every threat ends in one of five outcomes:

- **Mitigated**: an existing control, named with the test that checks it;
- **Fixed**: found by this review and fixed, with the issue;
- **Task**: left to an M12 task, which names the threat in its scope;
- **Accepted**: left as it is, with the reason;
- **For the owner**: a repository setting only its owner changes, open until it is changed.

First written for M12 (T143, #339) on 0.4.2 and brought up to date by the M12 acceptance (T152) for 0.5.0. Any change that adds an entry point updates it too. [SECURITY.md](../SECURITY.md) says how to report a problem.

## What ocpp-mimic protects, and from whom

ocpp-mimic is a test tool. Developers and testers run it on their own machine, in CI or in a container, to drive virtual charging stations against a CSMS. It protects:

- **control of the stations**, and through them the traffic sent to a CSMS;
- **systems nobody meant to test**: stations, load plans and the adversarial pack must not reach a CSMS by accident;
- **secrets that pass through it**: API tokens, Basic Auth passwords, client keys, credentials in CSMS URLs;
- **the machine it runs on**: its files and its position in the network;
- **its releases**: the npm package and the image must be what the repository built.

Whoever runs ocpp-mimic, and whoever holds its API token, controls every station by design. So do the scenario, persona and load plan files the user chooses to run: they are code-like input, like a script. The adversaries are:

| | Adversary | Reaches ocpp-mimic through |
| --- | --- | --- |
| A1 | Someone on the network of an engine or CSMS that listens beyond loopback | The engine's API, the CSMS's station endpoint and control API |
| A2 | A web page open in the user's browser | Requests to the token-less API on 127.0.0.1 (cross-site requests, DNS rebinding) |
| A3 | A hostile or broken CSMS the stations connect to | OCPP frames, URLs and files it sends the stations |
| A4 | A hostile charger connecting to the built-in CSMS | The station endpoint `/ocpp/<id>` |
| A5 | Someone who shares a log, mapping or persona the user then reads | The files ocpp-mimic reads |
| A6 | A supply-chain attacker | Dependencies, GitHub Actions, the base image, the registries |

## Entry points

| | Entry point | Listens on by default | Authentication |
| --- | --- | --- | --- |
| E1 | The engine (`serve`, `demo`, `run`, `replay`, `load --port`): HTTP API, `/metrics`, the events WebSocket `/api/events` and the Web UI | 127.0.0.1:7300 (`--host` changes it; the image uses 0.0.0.0) | Optional API token (`OCPP_MIMIC_API_TOKEN`) on `/api/*` except `/api/health`, on `/metrics` and on events; the Web UI's files are public |
| E2 | The built-in CSMS (`csms`, and inside `demo`, `run`, `load`): the station endpoint `/ocpp/<id>` and the control API on the same port | 127.0.0.1:9100 for `csms`; a random loopback port in runs | Stations: optional Basic Auth password, TLS and client certificates (security profiles 0 to 3). Control API: optional token, none in `demo`, `run` and `load` |
| E3 | The stations' connections to a CSMS, and what the CSMS sends back | Outbound ws:// or wss:// to addresses `--allow-csms` admits | Per persona and profile: none, Basic Auth, TLS, client certificate |
| E4 | Outbound HTTP ocpp-mimic makes: the scenario `http` step, the usage model's `remoteStart` hook, real file transfers, the CSMS probe, OTLP | | |
| E5 | Files ocpp-mimic reads: scenarios, personas, load plans, tariffs, logs and import mappings, PEM files | | |
| E6 | Data it writes: the SQLite store, log directories, session exports | | |
| E7 | Releases and CI: the npm package, the image, the workflows, the dependencies | | |
| E8 | The process environment: command-line options and environment variables | | |

## Threats

### E1 The engine

| | | Threat | Outcome |
| --- | --- | --- | --- |
| 1.1 | S | Anyone who reaches the port controls every station | **Mitigated**: loopback by default; the API token, compared in constant time on a hash of both sides, on the API, `/metrics` and events (`api-token.test.ts`); a warning when the engine listens beyond loopback without a token. **Accepted** that it is only a warning: the image listens on 0.0.0.0 so that a published port works, and the guide publishes it on `127.0.0.1:7300` with a token |
| 1.2 | S, T | A web page posts to the token-less API on 127.0.0.1, or reads it through DNS rebinding (A2) | **Mitigated** in T147: without a token, the API, `/metrics`, events and the CSMS's control API refuse a Host that is not an address of this machine and requests from other origins (`local-api.test.ts`); the Web UI has a Content-Security-Policy and refuses framing |
| 1.3 | I | The Web UI's files are served without the token | **Accepted**: they are the public build and hold no data; the UI asks for the token before it calls the API. The help and the guide said the token covered the Web UI, and now say what it covers |
| 1.4 | I | `/api/health` tells anyone the version and the subprotocols | **Accepted**: probes need it, and the version is public |
| 1.5 | I | The API and events show raw frames, with the passwords a CSMS sends (AuthorizationKey, BasicAuthPassword, network profiles) | **Accepted** for token holders, who control the stations anyway; files are E6 |
| 1.6 | D | One malformed request (`GET http://[`, `GET /%`, a bad path segment) ended the process, before the token check | **Fixed** in #354: 400 for paths that cannot be parsed, and no handler can throw out (`http-guard.test.ts`) |
| 1.7 | D | Huge frames on the events WebSocket (the ws library allows 100 MiB) | **Mitigated** in T144: 64 KiB from a client, more closes it with 1009 (`limits.test.ts`) |
| 1.11 | D | An invalid WebSocket frame from an events client ended the engine (no `error` listener on the socket) | **Fixed** in T144 (#340): it closes that client (`limits.test.ts`) |
| 1.12 | I | The API's 500 answer carried the text of whatever was thrown | **Fixed** in T152, found by CodeQL: an Error's message only, else `internal error` |
| 1.8 | D | Many slow connections | **Accepted**: Node's request and header timeouts apply, and the engine is not a public service |
| 1.9 | E | Station definitions name PEM files on the engine's host (`security.ca`, `cert`, `key`): a token holder could make the engine read any file it can read, and tell from the error whether a path exists | **Mitigated** in T147: through the API, only `test-pki:<file>` and files under `serve --cert-dir` (`local-api.test.ts`) |
| 1.10 | E | A station's `usage.remoteStart` hook, set through the API, made the engine send requests to any URL | **Mitigated** in T147: through the API, only to this machine or a host `--allow-csms` admits (`local-api.test.ts`) |

### E2 The built-in CSMS

| | | Threat | Outcome |
| --- | --- | --- | --- |
| 2.1 | S | Any charger connects under any id (A4) | **Accepted** for profile 0, which is what a test CSMS needs; Basic Auth, TLS and client certificates are available (`security.test.ts`, `ocpp201-security.yaml`) |
| 2.2 | S | The Basic Auth password was compared with `===`, not in constant time | **Fixed** in T151: digests compared with `timingSafeEqual` (`builtin-csms.test.ts`) |
| 2.3 | S, T | A second connection with the same id replaced the first in the CSMS's map without closing it, so commands went to the newcomer while the old one stayed | **Fixed** in T151, found by the pack's `two-connections` and `many-connections`: the older connection is closed (`builtin-csms.test.ts`, `pack.test.ts`) |
| 2.4 | S | With `clientCertificates: optional`, an untrusted certificate is requested but not refused | **Accepted**: `optional` exists to test stations that may send one; it then falls back to the password, and `required` refuses |
| 2.5 | E | Given a CA, the CSMS signs any CSR a station sends (SignCertificate) | **Accepted**: runs use the public test CA, and `csms` without one answers Rejected |
| 2.6 | I | The control API has no token in `demo`, `run` and `load` | **Accepted**: loopback only, and only while the command runs |
| 2.7 | D | One malformed request (a target that cannot be parsed, `/ocpp/%ZZ`, `/api/sites/%ZZ`) ended the process; a failing body handler could too | **Fixed** in #354 (`http-guard.test.ts`) |
| 2.8 | D | Huge frames from a station (100 MiB by default), deep nesting | **Mitigated** in T144: 1 MiB by default (`csms --max-frame`), more closes the connection with 1009; frames nested deeper than 64 levels are refused before anything walks them, a CALL with FormationViolation (`limits.test.ts`, `ocppj.test.ts`) |
| 2.10 | D | An invalid WebSocket frame from a station (a reserved opcode) ended the CSMS, with no password needed (no `error` listener on the socket) | **Fixed** in T144 (#340): it closes that station's connection (`limits.test.ts`) |
| 2.9 | D | Message floods and slow clients from a station | **Mitigated**: the pack's `flood` (500 calls at once, all answered) and `slow-client` (an upgrade request dripping in over 6 s while another station boots) pass against the built-in CSMS (T149); **accepted** beyond that for a test CSMS |
| 2.11 | T | The built-in CSMS answered requests that break their schema (a 100,000-character idTag, a connector id `"one"`) instead of refusing them with a CALLERROR | **Fixed** in T151: every CALL is checked against its schema before a handler sees it (`builtin-csms.test.ts`, `pack.test.ts`) |
| 2.12 | D | A frame nested too deep got no answer from the built-in CSMS: the parser refused it (T144), but no CALLERROR went back | **Fixed** in T151: a broken CALL gets the CALLERROR the parser names (`builtin-csms.test.ts`) |

### E3 The stations' connections to a CSMS

| | | Threat | Outcome |
| --- | --- | --- | --- |
| 3.1 | S | A station, load plan or the adversarial pack reaches a CSMS nobody meant to test | **Mitigated**: `--allow-csms` admits only this machine by default, also for the addresses a CSMS sends in SetNetworkProfile (`fleet.test.ts`). `ocpp-mimic adversarial` refuses an address it does not admit before connecting, with exit 2, and its load cases keep to fixed caps whatever the options (`pack.test.ts`, `adversarial.test.ts`) |
| 3.2 | S | `ws://localhost:80@other.example` passed the allow list while the station connected to `other.example` | **Fixed** in #356: the parsed address is compared, not its text (`fleet.test.ts`) |
| 3.3 | T, I | A CSMS's TLS certificate is not checked | **Mitigated**: Node verifies it by default, against the CA given or installed; profiles 2 and 3 require wss:// and TLS 1.2 |
| 3.4 | I | Profile 1 sends the Basic Auth password over plain ws:// | **Accepted**: OCPP's profile 1 does exactly that; testers who care use profile 2 |
| 3.5 | T | A hostile CSMS sends malformed or unexpected frames (A3) | **Mitigated**: every frame is checked against OCA's schemas (`oca-schemas.test.ts`). T145 fuzzes the parser and the RPC layer with random text, and real stations of each version with random requests OCA's schemas accept: each is answered, with an answer OCA accepts or a CALLERROR other than InternalError, and the station stays connected (`ocppj.fuzz.test.ts`, `stations.fuzz.test.ts`) |
| 3.6 | D | A CSMS sends huge frames (100 MiB by default), or deeply nested ones | **Mitigated** in T144: 1 MiB by default (`serve --max-frame`), more closes the connection with 1009; nesting as 2.8 (`limits.test.ts`) |
| 3.7 | E | A CSMS changes a station's credentials or certificates (AuthorizationKey, BasicAuthPassword, SetNetworkProfile, CertificateSigned) | **Accepted**: that is the protocol, and the station is virtual |
| 3.8 | E | A persona with `firmware.transfer: real` downloads from any URL the CSMS names | **Accepted**: off by default (no built-in persona has it), and a real station does the same |
| 3.9 | D | A firmware location with a long run of digits made the version parser's regular expression take quadratic time; 1.6 sets no maxLength on it, so a CSMS could stall a station with one UpdateFirmware | **Fixed** in T152, found by CodeQL: the version is read without a backtracking regular expression (`firmware.test.ts`) |

### E4 Outbound HTTP

| | | Threat | Outcome |
| --- | --- | --- | --- |
| 4.1 | E | A scenario's `http` step calls any URL, with `{{env.X}}` values | **Accepted**: scenarios are trusted like scripts; values from the environment are masked in step messages |
| 4.2 | E | `usage.remoteStart` hooks from personas, scenarios and load plans call any URL | **Accepted** for files the user runs; through the API see 1.10 |
| 4.3 | I | The usage model sent the CSMS control token to the station's loopback CSMS without first checking that it is the built-in one | **Fixed** in T147: it probes first, as the API's remote start does (`local-api.test.ts`: another server on this machine got the token three times before) |
| 4.4 | I | OTLP pushes metrics to the configured endpoint with its headers | **Accepted**: the operator configures it |

### E5 Files ocpp-mimic reads

| | | Threat | Outcome |
| --- | --- | --- | --- |
| 5.1 | E | A YAML file runs code or expands without bound | **Mitigated**: the `yaml` package with its core schema has no code-running tags, and caps aliases at 100 |
| 5.2 | D | A huge file is read whole into memory | **Mitigated** in T144: 8 MiB for scenarios, personas, load plans, tariffs, mappings and PEM files, 256 MiB for logs (`limits.test.ts`) |
| 5.3 | T | Paths in scenarios (certificates, replay logs) and output paths are not confined | **Accepted**: scenarios are trusted, and these paths are how scenarios name their files |
| 5.4 | D | An import mapping's `pattern` is a regular expression that can backtrack for a long time | **Accepted**: mappings come from the user |
| 5.5 | I | `ocpp-mimic import` leaves 2.x identifiers and secrets unmasked (`idToken.idToken` and `groupIdToken`, so eMAIDs too, `additionalIdToken`, BasicAuthPassword in SetVariables, network profile and APN passwords), and skips masking when a file says it is masked, even with `--mask` | **Fixed** in #357 |
| 5.6 | T | A malformed scenario, persona, load plan, tariff or log crashes ocpp-mimic | **Mitigated** in T145: random documents give problems, never an exception (`readers.fuzz.test.ts`) |
| 5.7 | D | Templates with `{{` and many spaces, and long runs of `/` or `-` in URLs and file names, made regular expressions take quadratic time | **Fixed** in T152, found by CodeQL: templates are trimmed in code and the trims use no regular expression (`template.test.ts`, `trim.test.ts`) |
| 5.8 | T | A file could change between the size check and the read | **Fixed** in T152, found by CodeQL: the size limit and the Web UI's files read through one handle |

### E6 Data ocpp-mimic writes

| | | Threat | Outcome |
| --- | --- | --- | --- |
| 6.1 | I | The SQLite store keeps station passwords, AuthorizationKey, BasicAuthPassword, network profiles, a station's private key and raw frames in plain text, with the umask's permissions | **Accepted**: the store is the stations' state, and they need these values back after a restart. SECURITY.md says to treat stores and logs as secrets. The store is created readable by its owner only (T147, `local-api.test.ts`) |
| 6.2 | I | Log directories and session exports hold raw frames with the passwords a CSMS sent | **Accepted**: they exist to show what went over the wire; `ocpp-mimic import` masks a log before it is shared |

### E7 Releases and CI

| | | Threat | Outcome |
| --- | --- | --- | --- |
| 7.1 | T | A release is not what the repository built | **Mitigated**: npm provenance, image provenance and SBOM, and a build attestation, all from `release.yml` on a tag. From 0.5.0 the GitHub Release's package is attested too, with its sigstore bundle attached; SECURITY.md says how to verify each |
| 7.2 | T | A stolen npm token publishes a version | **Mitigated** once the trusted publisher is set up on npmjs.com (#333): no long-lived token remains |
| 7.3 | T | A moved action tag or a compromised action runs in CI with its permissions | **Mitigated** in T146: every action is pinned to a commit SHA, every workflow starts read-only and jobs ask for more only where needed (`tools/workflows.test.mjs` checks both); Dependabot proposes new pins after a week |
| 7.4 | T | `acceptance.yml` put its `version` input into shell scripts directly | **Fixed** in T146: it goes through `env`, and `tools/workflows.test.mjs` refuses inputs or event text pasted into any script |
| 7.5 | T | The base image `node:24-slim` was used by tag | **Mitigated** in T146: pinned by its multi-platform digest, with Dependabot proposing new ones |
| 7.6 | T | A new dependency version is malicious, or the code has a known weakness | **Mitigated**: pnpm's `minimumReleaseAge` holds new versions back for 7 days, and Dependabot waits as long; `--frozen-lockfile` in CI; CodeQL's extended security queries on every pull request and main, and OpenSSF Scorecard each week (T146) |
| 7.7 | I | The npm package contains the test PKI's private keys | **Accepted**: it is public and for tests only, as SECURITY.md says |
| 7.8 | D | minimatch 10.2.6 has an advisory (GHSA-g3hv-75wg-m249: a crafted glob takes long to expand) | **Accepted**: only ESLint uses it, in development, on the globs of our own configuration; it is not in the package. The fix is in minimatch 11, which `@eslint/config-array` does not take yet, and Dependabot will propose it when it does |
| 7.9 | I, T | Private vulnerability reporting, which SECURITY.md names, secret scanning with push protection, Dependabot alerts and a rule for main are repository settings that were off at the M12 acceptance | **For the owner**: settings only the owner changes; recorded in the M12 acceptance |

### E8 The process environment

| | | Threat | Outcome |
| --- | --- | --- | --- |
| 8.1 | I | Secrets given as options (`--api-token`, `--csms-api-token`, `--password`, `--salt`, `--otlp-header`) show in the process list | **Accepted**: the tokens and the salt also come from environment variables, which the guide recommends; `--password` is for test CSMSs |
| 8.2 | I | A scenario reads any environment variable through `{{env.X}}` | **Accepted**: scenarios are trusted; `--var env=...` is refused so a variable cannot pose as one |

## Findings of this review

| Finding | Outcome |
| --- | --- |
| One malformed request ended the engine or the built-in CSMS (1.6, 2.7) | Fixed in #354 |
| `--allow-csms` passed `ws://localhost:80@other.example` (3.2) | Fixed in #356 |
| `import` left 2.x identifiers and secrets unmasked (5.5) | Fixed in #357 |
| The help and the guide said the token protects the Web UI (1.3) | Corrected with this document |
| Foreign Host and Origin (1.2), file paths and hook URLs through the API (1.9, 1.10), the CSMS token sent unprobed (4.3), store file permissions (6.1) | T147, done |
| Frame, nesting and file size limits (1.7, 2.8, 3.6, 5.2) | T144, done |
| An invalid WebSocket frame ended the CSMS or the engine (1.11, 2.10), found during T144 | Fixed in T144 (#340) |
| The parser, validators and readers under random input (3.5, 5.6) | T145, done. Its findings: a session fee above maxCost took the price past it, rounded parts could add up past maxCost, minCost was decided on another total than the one reported, and the OCA check refused multiples of 0.1 such as 0.3 |
| Actions by tag, missing workflow permissions, `acceptance.yml` input, base image by tag (7.3 to 7.5) | T146, done |
| The CSMS's password comparison and second connections under one id (2.2, 2.3), schema-breaking requests and deep frames (2.11, 2.12) | T151, done: the built-in CSMS passes every case of the pack that has a verdict |
| CodeQL's first scans of main (T146): 17 alerts (1.12, 3.9, 5.7, 5.8, a placeholder named `__proto__` in a payment URL template, the API token's digests, three in tests) | T152, fixed: no CodeQL alert is open |
| The pack as a command and in CI | T150, done: `ocpp-mimic adversarial`; CI fails when the built-in CSMS fails a case on any version, and runs the pack against CitrineOS and SteVe without gating |
