# ocpp-mimic user guide

ocpp-mimic simulates OCPP charge points. One engine runs from one to thousands of virtual stations against the CSMS you are testing. You can drive them by hand in a Web UI, script them as YAML scenarios for CI, or let them charge on their own in a load test. It speaks OCPP 1.6J, 2.0.1 and 2.1.

This guide covers how to use it. For how it works inside and why, read the [design](design.md). [中文版](guide.zh-CN.md)

ocpp-mimic is source-available under the [Business Source License 1.1](../LICENSE): trying it, evaluating it and non-commercial use are free, and commercial production use needs a commercial license. The README's [License](../README.md#license) section explains it.

## Contents

1. [Install and first start](#1-install-and-first-start)
2. [Concepts](#2-concepts)
3. [The Web UI](#3-the-web-ui)
4. [Personas and EV profiles](#4-personas-and-ev-profiles)
5. [The built-in CSMS](#5-the-built-in-csms)
6. [Scenarios](#6-scenarios)
7. [OCPP versions and features](#7-ocpp-versions-and-features)
8. [Fault injection](#8-fault-injection)
9. [Fleets, load tests and metrics](#9-fleets-load-tests-and-metrics)
10. [Logs: export, import, replay and calibration](#10-logs-export-import-replay-and-calibration)
11. [Security profiles and the test PKI](#11-security-profiles-and-the-test-pki)
12. [Engine HTTP API](#12-engine-http-api)
13. [Command reference](#13-command-reference)
14. [Troubleshooting](#14-troubleshooting)

## 1. Install and first start

### Install

Pick one of three ways.

**From npm**, the quickest. You need Node.js 24 or later:

```bash
npm install --global ocpp-mimic
ocpp-mimic --version
ocpp-mimic samples scenarios
```

`ocpp-mimic samples <dir>` copies the sample personas, example scenarios, scenario templates, load plans, import mappings, logs and the pre-certification pack into `<dir>`, keeping files that are already there. With `scenarios` as the directory, the paths in this guide (`scenarios/personas`, `scenarios/examples`, `scenarios/load`, ...) work as written. On a Node.js older than 24 the command says which version it needs. A specific version installs as `npm install --global ocpp-mimic@0.4.2`. The package is on [npm](https://www.npmjs.com/package/ocpp-mimic) from 0.4.2, and each [GitHub Release](https://github.com/JasonKong/ocpp-mimic/releases) carries it too: a version before 0.4.2 installs from its own release, as `npm install --global https://github.com/JasonKong/ocpp-mimic/releases/download/v0.4.0/ocpp-mimic-0.4.0.tgz`. The npm package, the release's package (from 0.5.0) and the Docker image can each be checked against the workflow that built them: [SECURITY.md](../SECURITY.md#verifying-a-release) shows how.

**In Docker**: see [Running in Docker](#running-in-docker) below.

**From source**, to change ocpp-mimic or to follow `main`. You need Node.js 24 (the repository's `.nvmrc`; `fnm use` or `nvm use` switches to it) and pnpm 12 (`corepack enable` installs the version `package.json` names):

```bash
git clone https://github.com/JasonKong/ocpp-mimic.git
cd ocpp-mimic
pnpm install
pnpm build
alias ocpp-mimic="node $PWD/packages/cli/dist/main.js"
```

The clone's `scenarios/` already holds the samples, along with the regression suite and the CitrineOS and SteVe scenarios (those need Docker). `pnpm pack:release` builds the package a release publishes, `release/ocpp-mimic-<version>.tgz`, which `npm install --global` installs. [CONTRIBUTING.md](../CONTRIBUTING.md) explains how changes are made.

`ocpp-mimic --help` lists every command and option, and `ocpp-mimic --version` prints the version.

### Running in Docker

Each release also publishes an image, `ghcr.io/jasonkong/ocpp-mimic`, for linux/amd64 and linux/arm64. Its entrypoint is `ocpp-mimic`, and its default command is `serve --host 0.0.0.0 --store /data/ocpp-mimic.db`. That listens beyond the container's loopback, so give it an [API token](#listening-beyond-this-machine-the-api-token):

```bash
export OCPP_MIMIC_API_TOKEN="$(openssl rand -hex 24)"
docker run --rm -p 127.0.0.1:7300:7300 -e OCPP_MIMIC_API_TOKEN -v ocpp-mimic-data:/data ghcr.io/jasonkong/ocpp-mimic
```

Any other command works the same way, for example `docker run --rm ghcr.io/jasonkong/ocpp-mimic --version`, or scenarios from the current directory with `docker run --rm -v "$PWD:/work" -w /work ghcr.io/jasonkong/ocpp-mimic run scenarios/ --junit report.xml`.

The demo runs in the image too. Its CSMS stays inside the container, and `--host 0.0.0.0` lets the published port reach the engine:

```bash
docker run --rm -p 127.0.0.1:7300:7300 -e OCPP_MIMIC_API_TOKEN ghcr.io/jasonkong/ocpp-mimic demo --host 0.0.0.0
```

[`docs/examples/docker-compose.yml`](examples/docker-compose.yml) starts the engine and the built-in CSMS together. The CSMS shares the engine's network, so stations reach it at `ws://127.0.0.1:9100/ocpp` and remote starts from the Web UI work. Only the Web UI's port is published, and only on 127.0.0.1.

Inside a container, a CSMS on your machine is not on loopback. Allow its address, for example `--allow-csms ws://host.docker.internal:8180/`; on Linux, also pass `--add-host host.docker.internal:host-gateway` to `docker run`. `docker build -t ocpp-mimic .` builds the image from a clone.

### First start: a station against the built-in CSMS

You need two processes: a CSMS for the stations to connect to, and the engine that runs the stations and serves the Web UI. ocpp-mimic brings a small CSMS of its own for this.

1. Start the built-in CSMS in one terminal. Stations will connect to `ws://127.0.0.1:9100/ocpp/<station id>`.

   ```bash
   ocpp-mimic csms
   ```

2. Start the engine in a second terminal. `--personas scenarios/personas` adds the repository's sample personas to the three built-in ones.

   ```bash
   ocpp-mimic serve --personas scenarios/personas
   ```

3. Open <http://127.0.0.1:7300>.

4. Click **Add**. Enter an id such as `SIM-001`, pick `generic-1.6`, enter `ws://127.0.0.1:9100/ocpp` as the CSMS URL and click **Create and start**. The station connects, sends BootNotification, and shows its connectors as Available.

5. On connector 1, pick an EV such as `compact-40kwh`, click **Plug in**, type a card id such as `TAG-001` and click **Present card**. A transaction starts and meter values begin to flow. Open the **Sessions** tab to watch the session.

In a clone, `pnpm serve` builds and starts the engine in one step, without the sample personas.

### The quickest look: the demo

```bash
ocpp-mimic demo
```

This starts the built-in CSMS and the engine in one process, on 127.0.0.1, and prints the address of the [Demo page](#demo-page): <http://127.0.0.1:7300/#/demo>. Ctrl-C stops both. `--port` and `--csms-port` change the ports (default 7300 and 9100); `--host` lets the engine listen beyond this machine, as in a [container](#running-in-docker), with an API token.

### Keeping stations across restarts

By default the engine keeps nothing: stopping it forgets every station. `serve --store <file>` keeps stations, their configuration or Device Model, transactions, local lists, charging profiles, tariffs and sessions in a SQLite file, and restarts them when the engine starts again.

```bash
ocpp-mimic serve --personas scenarios/personas --store ocpp-mimic.db
```

### Which CSMS addresses are allowed

To keep a mistyped URL from sending traffic to a system you did not mean to test, stations may only connect to this machine by default: `ws://127.0.0.1`, `ws://localhost`, `ws://[::1]` and their `wss://` forms. To test another CSMS, allow its address with `--allow-csms` (repeat it for more):

```bash
ocpp-mimic serve --allow-csms wss://csms.staging.example.com/
```

An address matches an entry by its scheme and host, by its port when the entry names one, and by its path when the entry has one: `ws://my-csms.test:8180/ocpp` allows port 8180 and anything under `/ocpp` on that host. The host is the one the station connects to, so user info in front of it (`ws://localhost:80@other.example`) does not count as `localhost`.

Only test a CSMS you operate or have permission to test, above all with load tests.

### Listening beyond this machine: the API token

The engine's API and the built-in CSMS's control API have no login: on 127.0.0.1, the default, only this machine reaches them. Before you listen on another address (`--host 0.0.0.0`, or a published container port), set an API token. Prefer the environment variable, which keeps the token out of the process list:

```bash
export OCPP_MIMIC_API_TOKEN="$(openssl rand -hex 24)"
ocpp-mimic serve --host 0.0.0.0 --personas scenarios/personas
```

With a token, every request to `/api/*` and `/metrics` needs `Authorization: Bearer <token>`; only `GET /api/health` stays open. The Web UI's own files are public, since they hold no data; the UI asks for the token once and keeps it until the browser tab closes. `serve`, `load --port` and `csms` take `--api-token <token>` as well. A server that listens beyond loopback without a token prints a warning at start.

The built-in CSMS reads the same variable. If it has a token, give the engine that token with `--csms-api-token` or `OCPP_MIMIC_CSMS_API_TOKEN`, so remote starts from the Web UI can go through it.

Without a token, the engine's API, `/metrics`, its events and the built-in CSMS's control API still keep web pages out: a request must name this machine by address in its Host (`127.0.0.1`, `localhost`, `[::1]`, any IP address), and a request a browser sends from another page is refused with 403. That stops a site you visit from driving your stations, directly or through DNS rebinding. Scripts and other tools are not affected. To reach a server by a host name, or from a page of your own elsewhere, set a token. The CSMS's station endpoint `/ocpp/<id>` is not affected: chargers connect by whatever name they were given.

### Limits on what ocpp-mimic accepts

So that a broken or hostile peer cannot exhaust memory or stop the process:

- An OCPP frame may be at most 1 MiB (1048576 bytes). A larger one closes the connection with code 1009. That applies to stations receiving from a CSMS and to the built-in CSMS receiving from stations; `serve --max-frame <bytes>` and `csms --max-frame <bytes>` change it. The regression suite's largest frame is about 8 KiB.
- A frame may nest at most 64 levels deep. A deeper CALL gets a FormationViolation CALLERROR; OCA's deepest payload nests 13.
- Scenarios, personas, load plans, tariffs, import mappings and PEM files may be at most 8 MiB, and logs to import, replay or calibrate at most 256 MiB.
- A request the engine or the built-in CSMS cannot parse gets 400, and an invalid WebSocket frame closes only that connection.

### Versions and compatibility

`ocpp-mimic --version` prints the version; the engine's and the built-in CSMS's `GET /api/health` report it too. [CHANGELOG.md](../CHANGELOG.md) lists every user-visible change.

Versions follow semantic versioning over what you write or call:

- the CLI's commands and options;
- the scenario, persona, load plan and log formats;
- the engine HTTP API and the built-in CSMS's control API.

The TypeScript packages inside the repository are not part of it. While the major version is 0, a minor version (0.1 → 0.2) may change these; the changelog then says what changed and how to adapt. A patch version (0.1.0 → 0.1.1) only fixes bugs.

## 2. Concepts

| Term | Meaning |
| --- | --- |
| **Engine** | The process that runs the virtual stations: `ocpp-mimic serve`, or one embedded in `run`, `load` and `replay`. It owns the sockets, timers, storage and the HTTP API |
| **Station** | One virtual charge point (Charging Station in 2.x). It has an id (the chargeBoxId / station identity), a persona, a CSMS URL, connectors (EVSEs in 2.x), and state such as configuration, transactions and charging profiles |
| **Persona** | A YAML description of one kind of charge point: OCPP version, BootNotification fields, connectors, power, features, configuration defaults, timing, EV profiles and faults. Stations are created from a persona |
| **EV profile** | A simulated car: battery size, starting SoC, maximum power, phases and how it talks to the station. Plugging in with an EV makes power, energy and SoC follow a battery model |
| **CSMS** | The central system the stations connect to. Either the one you are testing, or ocpp-mimic's **built-in CSMS** |
| **Scenario** | A YAML test: stations, steps and expectations. `ocpp-mimic run` runs scenarios and reports pass or fail |
| **Load plan** | A YAML description of a fleet, timed events and pass / fail thresholds, run by `ocpp-mimic load` |
| **Session** | One charging session as the engine recorded it: who started it and how, the frames, meter values, costs and the EV's true state |

The station id is appended to the CSMS URL: a station `SIM-001` with CSMS URL `ws://127.0.0.1:9100/ocpp` connects to `ws://127.0.0.1:9100/ocpp/SIM-001`. A station speaks its persona's OCPP version and offers only that subprotocol (`ocpp1.6`, `ocpp2.0.1` or `ocpp2.1`).

**Simulated time.** Timestamps are always real time. A station's **energy multiplier** (default 1) makes energy and SoC grow that many times faster, so a full charge can take minutes instead of hours. The Web UI shows times left in wall-clock time and marks the multiplier. An EV's `departureMinutes` counts simulated minutes too: at ×40, an EV leaving after 240 minutes reports a departure 6 minutes after it was plugged in, and the energy panel compares it with the ETA on the wall clock.

### How a session starts

Sessions start in the ways chargers in the field start them:

| Start | OCPP 1.6 | OCPP 2.0.1 and 2.1 | Ends with | Used at |
| --- | --- | --- | --- | --- |
| **Free vend** (plug in and charge) | Configuration key `FreeVendEnabled` true: plugging in starts with `FreeVendIdTag` (default `FreeVend`), without Authorize | Device Model `AuthCtrlr.Enabled` false: plugging in starts with an empty token of type `NoAuthorization` | Unplugging | Home chargers, private bays, free workplace charging |
| **RFID card** | Authorize, then StartTransaction once the cable is in | Authorize, then TransactionEvent Started | The same card, or unplugging | Workplaces, fleets, public AC with roaming cards |
| **App** (remote start) | The CSMS sends RemoteStartTransaction | The CSMS sends RequestStartTransaction | A remote stop from the CSMS, or unplugging | Public AC and DC, residential car parks |
| **Valet** (the CSMS starts on plug-in) | The built-in CSMS's [auto start](#control-api): Preparing is answered with RemoteStartTransaction | Occupied is answered with RequestStartTransaction | A remote stop from the CSMS, or unplugging | Hotels, valet and dealership car parks |
| **Bank card** at the charge point | — | 2.1 with the `Payment` feature: the payment terminal authorizes the card (C18); TransactionEvent with a `DirectPayment` token | Stopping at the terminal, then NotifySettlement | Public fast charging |
| **QR code** (web payment) | — | 2.1 with `WebPayments`: the driver pays on the page behind the QR code, the CSMS sends NotifyWebPaymentStarted, then RequestStartTransaction with a `DirectPayment` token (C25) | A remote stop, or unplugging | Public AC and DC for drivers without an account |
| **Autocharge** | The station switch `autocharge`: the EV's `evccid` (MAC address) is its idTag | Its token: type MacAddress on 2.0.1, EVCCID on 2.1 | Unplugging | DC fast charging networks, fleets |

Free vend is not ISO 15118 Plug & Charge, where the EV proves who it is with a contract certificate; ocpp-mimic does not model that. `FreeVendEnabled` and `FreeVendIdTag` are ocpp-mimic's own vendor keys, the way many chargers offer free vending: GetConfiguration lists them and ChangeConfiguration changes them. Valet is something the CSMS does, not the station: the station is an ordinary one that accepts remote starts, and the CSMS starts a session (usually free, with no driver) whenever an EV is plugged in.

When the EV is full it stops drawing power: the connector goes to SuspendedEV (1.6) or the charging state to SuspendedEV (2.x), and the session stays open, with the car still occupying the bay, until it is stopped or unplugged.

## 3. The Web UI

`ocpp-mimic serve` serves the Web UI on the same port as its API (default <http://127.0.0.1:7300>). `load --port <n>` serves it too, so you can watch a load test. When the engine has an [API token](#listening-beyond-this-machine-the-api-token), the UI asks for it first. The UI only calls the engine's API; everything it does can also be done with [the API](#12-engine-http-api) or in a scenario.

### Station list and the Add form

The left column lists the stations with their OCPP version badge, connection state and connector states. Search by id, and filter by state (Connected, Connecting, Offline, Stopped), group or tag. **Start**, **Stop**, **Offline**, **Online** and **Delete** under the filters act on every station in view, through the engine's bulk API; Delete first asks, naming how many stations it removes.

**Add** opens the form:

| Field | Meaning |
| --- | --- |
| Charge point id | The station id. With **How many** above 1 it must hold one counter in braces: `SIM-{001}` makes SIM-001, SIM-002, ...; the digits give the start and the width |
| How many | 1 to 10,000 stations from the same template |
| Group (optional) | For several stations: a group name to filter by and to label metrics |
| Persona | Each persona is listed with its OCPP version |
| CSMS URL | Without the station id, which is appended. The form remembers the last one |
| Password (optional) | The Basic Auth password (1.6 AuthorizationKey, 2.x BasicAuthPassword) |

**Create and start** creates the stations and connects them.

### Fleet overview

Above the station view, the **Fleet** card counts stations per persona or per group (online, offline, stopped, charging, faulted) and shows the engine's metrics: CSMS latency p50 / p95, timeouts, CALLERRORs, connections opened and failed, connections dropped by the CSMS or the network, and transactions.

### Station view

Selecting a station opens its view, with **Station** and **Sessions** tabs.

![The station list on the left, the fleet overview and the view of an OCPP 2.1 station with a session running](images/station-view.png)

The header shows the id, version, persona, CSMS URL, connection state and, when it is not 1, the energy multiplier. Its buttons:

| Button | Effect |
| --- | --- |
| Stop / Start | Disconnect the station and stop its timers, or start it again |
| Go offline | A clean outage: the connection closes and messages queue until **Back online** |
| Half-open | The connection stays open but nothing goes through, as with a dead mobile link; the station notices only by its own timeouts |
| Delete | Remove the station and its stored state |

Below the header:

- **Inject**: pick a fault type and give its parameters as `key=value` pairs, for example `off=10s` for a power loss. Active injections are listed with a **Clear** link. See [Fault injection](#8-fault-injection).
- **Refuse remote starts**: answer every remote start with Rejected.
- **Lock the cable while charging**: a locked cable cannot be unplugged until the transaction ends or the CSMS unlocks it.
- **Autocharge**: an EV whose profile has an `evccid` (its MAC address) is identified by it as it is plugged in, as if it presented a card with that id: the idTag on 1.6, a MacAddress token on 2.0.1, an EVCCID token on 2.1.
- **Fail on purpose**: station failures some CSMS test cases need.
  - **Unlock**: UnlockConnector answers UnlockFailed.
  - **Certificates**: InstallCertificate and DeleteCertificate answer Failed.
  - **Logs**: GetLog answers Rejected.
  - **Password**: a new password is Rejected (1.6 AuthorizationKey, 2.x BasicAuthPassword).
  - **Network profile** (2.x): SetNetworkProfile answers Failed.
  - **Cable lock** (2.x): a cable plugged in cannot be locked. The station reports NotifyEvent ConnectorPlugRetentionLock Problem and does not charge until the cable is out (G05).
- **Energy ×**: the energy multiplier.

Each connector (each EVSE on a 2.x station) has a card with its status, charging state (2.x), transaction id, power, energy, SoC and, when a limit is in force, the limit. Its controls:

| Control | Effect |
| --- | --- |
| EV + **Plug in** | Plug in with an EV profile of the persona, or with no EV (the connector then draws the offered power without a battery model) |
| **Unplug** | Cable out |
| Card id, IdToken type (2.x) + **Present card** | Present a card. During a transaction the same card stops it (**Present card (stop)**) |
| **EV pauses / full**, **EV resumes** | The EV stops drawing power (SuspendedEV) and starts again |
| Fault + **Raise fault**, **Clear fault** | Raise one of the persona's faults on the connector, or clear it |

On a 2.1 station, depending on the persona's features:

| Control | Feature | Effect |
| --- | --- | --- |
| Card brand + **Pay by card**, **Stop payment** | Payment | A bank card at the EVSE's payment terminal, and the driver stopping at the terminal |
| **Priority on**, **Priority off** | (always on 2.1) | The driver's priority charging button |
| **Payment URL** | WebPayments | The URL a dynamic QR code would show, with its expiry |
| **Display** | (when there is something to show) | What the station's screen would show: tariff text, running cost, total cost |

Below the connectors, a 2.x station shows its **transaction events** (time, EVSE, transaction id, seqNo, eventType, triggerReason, chargingState, stoppedReason) and the **Device Model browser**: variables grouped by component, a filter, each variable's value, mutability and characteristics. A ReadWrite variable can be changed there as a local operator would.

The **Security** panel shows the Security Profile the station connects with, its installed certificates (CSMS roots, manufacturer roots, and whether it has its own), why the last connection attempt failed, and its latest security events, newest first. **Raise** reports a security event of your choice, with optional technical info, as `POST /api/stations/<id>/security-events` does: a critical one goes to the CSMS.

The **message log** at the bottom lists every frame in and out, with a short summary, its version badge, and marks for schema problems, CALLERRORs and injected or dropped frames. Click a row to see its JSON. **Export JSONL** downloads the log in ocpp-mimic's log format.

### Sessions view

![The Sessions tab of a station: the session list, the header with its start timeline, the energy panel with its chart, the vehicle card and the price card](images/sessions-view.png)

The **Sessions** tab lists the station's charging sessions, newest first: number, start source (Card, Remote start, No authorization, Payment), energy or the reason it failed, EVSE, token and time. The address `#/stations/<id>/sessions/<n>` links straight to a session.

A session shows:

- **Header**: the start source, token and its type, remoteStartId (2.x), transaction id, start and duration, why a start failed, the stop reason, transaction limits and payment settlement (2.1). Below it, the **start timeline**: each frame from the first request until the transaction ran, with the time each step took. Click a step to open the frame and its answer.
- **Energy panel**: delivered energy, power and SoC as reported, charging and suspended time, the time to the target as a third party would estimate it from the reported values, per-phase current and voltage, and the chart of reported and offered power and SoC. For a finished session: the total, peak power, SoC range and stop reason.
- **Vehicle card**: twelve facts about the car (battery capacity, SoC, target, departure time, maximum power, phases, ...), each with what the station reported, what can only be estimated, and what the OCPP version cannot carry at all.
- **Price card**: the CSMS's cost (2.0.1 and 2.1 send one; 1.6 has no cost messages), the station's own cost (2.1 with tariffs), and the **reference price** ocpp-mimic computes from the reported values with your tariff, with each item naming the frames it used. It says whether the costs match to the cent. OCPP 2.0.1 sends the CSMS's cost without a currency, so the card shows it in the reference tariff's currency: to compare them, give the built-in CSMS (`--tariff`) and the price card the same tariff. **Edit the reference tariff** changes it: a fixed fee, a price per kWh with an optional off-peak price and its hours, a price per charging minute and per idle minute, a minimum and maximum cost, and one tax rate.
- **Session log**: the session's frames, each CALL with its answer and response time, filterable by action, direction, errors only, and log lines. Picking a meter value row marks its moment on the chart, and clicking the chart selects the nearest row. **Export JSONL** downloads the session's frames.

**CSMS view / Show truth.** By default the panels show only what a CSMS could know from the frames. **Show truth** adds the EV model's real values beside them: the exact SoC, energy, power and time until full. An estimate that is off by more than 5 minutes or 10 % is highlighted.

**Remote start.** When the station is connected to the built-in CSMS, the Sessions tab has a remote start form (EVSE, token and type): the built-in CSMS sends RemoteStartTransaction (1.6) or RequestStartTransaction (2.x). With any other CSMS, a remote start has to come from that CSMS.

### Demo page

![The Demo page: a site of three charge points under an 11 kW limit, the charging area with a full car, and the site manager with the power over time and the limits the CSMS sent](images/demo-view.png)

**Demo** in the header (or `#/demo`) shows a small charging site to play with, for showing what OCPP does rather than for testing. It is easiest with [`ocpp-mimic demo`](#the-quickest-look-the-demo); with `serve`, start the built-in CSMS too.

1. Set up the **site**: its name, the **OCPP version** (1.6J, 2.0.1 or 2.1), **how sessions start** ([free vend, RFID card, app, valet, bank card, QR code or Autocharge](#how-a-session-starts); bank card and QR code are 2.1 only), its **charge points** (add up to six, each **single** or **dual** port), the **site capacity** (default 22 kW, or **No limit**), whether the CSMS **takes payments** (with the **hold**, what happens **past the hold**, the **idle grace** minutes, **Free under** an energy that is not charged, and the tariff; see [Payments](#payments)) and the **battery speed** (the [energy multiplier](#2-concepts); ×300 fills most cars in a minute or two). The line beside the payments sums up the tariff, by default NZD 0.50 a session, 0.40 a kWh and 0.20 an idle minute, with 15 % GST. **Edit the tariff** opens the form of the session view's [reference tariff](#the-reference-tariff): the currency, a session fee, a price per kWh with an optional off-peak price, per charging minute and per idle minute, one tax, a minimum and a maximum. The CSMS prices every payment with it from the next build, the 2.1 payment terminal's settlement too; while the form has a problem, the page says what it is and does not build. **Use the default tariff** puts the default back.
2. **Build the site**. It creates the stations `DEMO-CP-1`, `DEMO-CP-2`, ... (shown as CP-1, CP-2, ...), tagged `demo`, from the generic personas (`generic-dual-*` for a dual charge point), against the CSMS given (default `ws://127.0.0.1:9100/ocpp`). Building again deletes the `demo` stations first. Free vend sets the station's free vend setting, Autocharge its `autocharge` switch; valet turns on the built-in CSMS's auto start for each station, and the other ways turn it off. 2.1 stations get a known QR code secret, so the CSMS can check the payments. With a capacity, the stations report the power they draw and the built-in CSMS [manages the site's load](#site-load-management). With payments, the built-in CSMS takes them for the site's stations afresh, with a test account for each bay's driver (the card, the app user or the car's EVCCID) and free vend's tag not charged.
3. The **charging area** on the left shows each charge point as one pedestal; a dual one has two sockets, marked 1 and 2, each cabled to its own bay. Each bay has a car of its own, from a 25 kWh city car to a 75 kWh SUV, at different charge levels. **Plug in** a car. Then, by the way chosen: it starts by itself (free vend, Autocharge), **Tap card**, **Start in app**, **Pay by card**, **Scan the QR code and pay**, or the CSMS starts it (valet). **Tap card to stop**, **Stop in app**, **Stop at the terminal**, **Stop on the web page** and **Unplug** end it. **Plug in every car**, the start for every car (**Tap every card**, **Start every car in the app**, **Pay for every car**, **Scan every QR code**), and **Unplug every car** act on every bay at once.
4. A bay shows the station's own status (for 2.x with the charging state), the car's charge level, power and the energy it took. When the car is full, the station reports SuspendedEV, the power drops to 0 and the bay is marked **Full**, with how long the car has stayed in the bay since. The session stays open until the car is unplugged or the session is stopped. With payments, the bay also shows the payment's state, the price so far against the amount held, the idle fee once the car is full, and what was charged at the end; **Card** picks what the driver's test card does (approves, declines, asks to confirm, fails at capture) for the RFID card, app, QR code and Autocharge. A declined card does not start: the bay stays plugged in, and the page says why.
5. The **site manager** on the right adds the site up: its power now (against the capacity), the energy delivered since it was built, how many cars are charging, how many are full but still parked (and the longest stay). With a capacity it also shows:
   - the **site limit**, which you can drag to a new value while cars charge, as a grid operator might set one: the CSMS re-allocates within seconds;
   - the site's **power over time**, stacked by charge point, with the limit as a dashed line;
   - each connector's power against what it can offer, with a mark at the limit the CSMS set;
   - the **limits sent**: each SetChargingProfile the CSMS sent and the station's answer.

   A car that waits at 0 because the limit leaves no room shows **Waiting for power** (SuspendedEVSE).

   With payments it shows the tariff the CSMS prices with, the **revenue** and the money **held on cards now**, each session's payment (how it was paid, the price against the hold, its state and what was charged), and the **payment events**, apart from the OCPP messages: holds, raised holds, captures, releases, declines, the station's settlements and the drivers' notices that idle fees start.

   ![The Demo page with payments: app sessions held at NZD 50 with their running prices, one captured, one declined, an idle fee after a car is full, and the site manager's revenue, payments and payment events](images/demo-payments.png)
6. Every OCPP message flies between its charge point and the site manager's side as it happens, and **OCPP messages** lists them, newest first, with the charge point and connector each is about; click one to see its payload.

The page remembers the setup in the browser and picks up the site when it is opened again. App and valet need ocpp-mimic's built-in CSMS; with another CSMS the page says so.

## 4. Personas and EV profiles

### Personas that come with ocpp-mimic

Built in (`packages/engine/personas/`):

| Persona | Version | Description |
| --- | --- | --- |
| `generic-1.6` | 1.6 | One AC connector offering 7.36 kW, every feature profile, spec-default behaviour, three EV profiles |
| `generic-2.0.1` | 2.0.1 | One EVSE offering 7.36 kW, the covered 2.0.1 profiles, the same EV profiles |
| `generic-2.1` | 2.1 | `generic-2.0.1` as a 2.1 station; availability reported with NotifyEvent; a payment terminal (`Payment`) and a dynamic QR code (`WebPayments`) |
| `generic-dual-1.6`, `generic-dual-2.0.1`, `generic-dual-2.1` | 1.6, 2.0.1, 2.1 | The generic personas with two ports (connectors 1 and 2 on 1.6, EVSEs 1 and 2 on 2.x), each up to 7.36 kW, sharing one 11.04 kW supply: 5.52 kW each with two cars charging, 7.36 kW for one alone |

Samples in `scenarios/personas/` (load them with `--personas scenarios/personas`):

| Persona | Use |
| --- | --- |
| `regression-1.6`, `regression-2.0.1`, `regression-2.1` | Short delays for the regression scenarios |
| `load-ac-1.6`, `load-ac-2.0.1`, `load-ac-2.1` | Load tests: two connectors, 60 s heartbeat and meter interval; the 2.1 one prices with tariffs |
| `core-only-1.6`, `core-only-2.0.1` | Only the Core profile, to see how a CSMS copes without the others |
| `firmware-fails-1.6`, `firmware-fails-2.0.1`, `firmware-bad-signature-2.0.1` | Firmware updates that fail, or an image with a bad signature |
| `regression-iso15118-2.0.1`, `iso15118-20-2.1` | EVs that report charging needs (ISO 15118-2, ISO 15118-20) |
| `tariffs-2.1`, `payments-2.1` | 2.1 tariffs and local cost; payment terminal and web payments |
| `statusnotification-2.1` | A 2.1 station that reports availability with StatusNotification |

### Writing a persona

A persona is a YAML file whose name matches its `persona` id. Usually you extend a built-in one and list only the differences; `extends` merges objects key by key and replaces lists and single values.

```yaml
persona: vendorx-ac7 # made-up example
extends: generic-1.6
description: VendorX AC-7, firmware 2.5
boot:
  chargePointVendor: VendorX
  chargePointModel: AC-7
  firmwareVersion: "2.5.0"
connectors: 2
power: { offeredW: 11000 }
features: [Core, RemoteTrigger, SmartCharging]
config:
  HeartbeatInterval: 60
  MeterValueSampleInterval: 300
timing:
  startTransactionDelay: 2s
  commandDelays: { RemoteStopTransaction: 800ms }
  resetDowntime: { soft: 30s, hard: 3m }
evs:
  compact-40kwh: { capacityKWh: 40, initialSoc: 20, maxPowerW: 7400, phases: 1 }
faults:
  - { name: Ground fault, errorCode: GroundFailure, info: GND_FAULT, vendorErrorCode: E101 }
```

Put your personas in a directory and pass it with `--personas <dir>` to `serve`, `run`, `load` or `replay` (repeat it for more directories). Durations are milliseconds as a number, or a string ending in `ms`, `s`, `m` or `h`.

Fields every persona can have:

| Field | Meaning |
| --- | --- |
| `persona` | The id, up to 64 characters (required) |
| `ocpp` | `"1.6"` (default), `"2.0.1"` or `"2.1"` |
| `extends` | The persona this one builds on |
| `description` | Free text, shown in the Web UI |
| `boot` | BootNotification fields (required). 1.6: `chargePointVendor`, `chargePointModel`, `firmwareVersion`, ...; 2.x: the chargingStation block, `vendorName`, `model`, `serialNumber`, `firmwareVersion` |
| `connectors` | Number of connectors (1.6) or EVSEs with one connector each (2.x) (required) |
| `power` | `offeredW`: what each connector offers (default 7360); `evW`: what an EV draws when allowed (default: everything offered); `stationW`: one supply the connectors share, as on a dual charger (default: none). Charging connectors get equal shares of it, and what a car does not take (tapering, a lower limit) goes to the others |
| `features` | 1.6: feature profiles (Core, FirmwareManagement, RemoteTrigger, LocalAuthListManagement, Reservation, SmartCharging). 2.x: Core, AdvancedSecurity, LocalAuthListManagement, SmartCharging, Reservation, and on 2.1 also TariffAndCost, Payment, WebPayments. A message of a profile the station does not advertise gets NotSupported |
| `config` | 1.6: configuration key defaults |
| `deviceModel` | 2.x: Device Model values, component → variable → value (or an object with `actual`, `mutability`, `dataType`, `unit`, `valuesList`, ... for a variable of your own) |
| `connectorStatus` | 2.1: `NotifyEvent` (default) or `StatusNotification`, how connector availability is reported |
| `timing` | `startTransactionDelay`, `actionDelay`, `resetDowntime: { soft, hard }`, `bootRetry`, and `commandDelays` per CSMS command (how long the station takes to answer) |
| `firmware` | `downloadTime`, `installTime`, `uploadTime`; `download`, `install`, `upload`, `signature`, `installVerification` (the installed firmware's check: InstallVerificationFailed): `succeed` or `fail`; `transfer: simulated` (default) or `real` (really download and upload over HTTP(S)); `strictWhitepaper: true` (1.6: the plain UpdateFirmware gets NotSupported, and connectors not in use show Unavailable while an update waits for transactions); `unsigned: refuse` (2.x: an UpdateFirmware without signingCertificate and signature is Rejected) |
| `evs` | Named EV profiles (below) |
| `usage` | The usage model for stations that charge on their own (see [Fleets](#9-fleets-load-tests-and-metrics)) |
| `faults` | The fault catalogue offered in the Web UI: `name`, `errorCode`, `info`, `vendorErrorCode` |

### EV profiles

| Field | Meaning |
| --- | --- |
| `capacityKWh` | Battery capacity (required) |
| `initialSoc` | SoC in % when plugged in (required) |
| `maxPowerW` | The most the EV draws (required) |
| `phases` | 1 or 3 (required) |
| `taperSoc` | SoC where the power starts to fall (default 80) |
| `targetSoc` | SoC where the EV stops (default 100) |
| `communication` | `basic` (reports no SoC), `dc`, `iso15118` (2.x: sends NotifyEVChargingNeeds) or `iso15118-20` (2.1: the ISO 15118-20 needs and Display values). Without it, SoC is reported when the SoC measurand is configured |
| `departureMinutes` | ISO 15118: departure time, in minutes after plugging in (simulated minutes under an energy multiplier) |
| `controlMode` | ISO 15118-20: `ScheduledControl` (default) or `DynamicControl`. In scheduled control the station holds the EV back after Accepted or Processing until the CSMS's TxProfile arrives, or `ISO15118Ctrlr.NotificationMaxDelay` (default 30 s) has passed; the built-in CSMS sends one at the EV's maximum power |
| `minimumSoc` | ISO 15118-20: the minimum SoC the driver needs |
| `evccid` | The EV's MAC address, 12 hexadecimal digits, as it tells it over DIN 70121 or ISO 15118: a station with the **Autocharge** switch on identifies the EV by it |

The API and scenarios also take an EV profile inline instead of a name.

## 5. The built-in CSMS

ocpp-mimic contains a small CSMS for testing the simulator itself and for trying things without a real back end. It accepts every station on `/ocpp/<id>`, takes the first subprotocol the station offers (1.6, 2.0.1 or 2.1), and answers every request: BootNotification Accepted, Authorize and transactions Accepted except for idTags starting with `UNKNOWN-`, and the 2.x and 2.1 notifications. A request that breaks its schema (a field too long, of the wrong type, or nested too deep) gets a CALLERROR instead, and a second connection under a station id replaces the first, which is closed. It is a test tool, without authentication on its control API unless it has a token.

It runs in two ways:

- **Inside a scenario**: `csms: builtin`, the default. The CSMS steps `csmsCall` and `csmsReply` then let the scenario send commands and script answers.
- **As its own process**: `ocpp-mimic csms`, for the Web UI or a load test.

```bash
ocpp-mimic csms --port 9100 --delay 20ms-100ms
```

| Option | Meaning |
| --- | --- |
| `--port`, `--host` | Where to listen (default 127.0.0.1:9100) |
| `--delay <d>[-<d>]` | Answer every request after this time, or a random time in the range |
| `--heartbeat-interval <s>` | Interval given in BootNotification answers (default 60) |
| `--unknown-prefix <s>` | idTags starting with it are Invalid (default `UNKNOWN-`; empty accepts all) |
| `--password <p>` | Basic Auth password every station must present |
| `--tls-cert`, `--tls-key`, `--tls-ca`, `--client-certificates none\|optional\|required` | Serve `wss://`, optionally asking for client certificates |
| `--cso-name <name>`, `--station-id-in-cn` | Refuse a client certificate whose O does not name the CSO, or whose CN does not contain the station id |
| `--status <d>` | Print a status line this often (default 60s; 0 never). Ctrl-C prints a summary by action |
| `--tariff <file>` | Price 2.0.1 sessions with this tariff: totalCost in TransactionEvent answers, CostUpdated every minute |
| `--install-tariff` | Also send that tariff to 2.1 stations as their default tariff after each accepted boot |
| `--api-token <token>` | Require `Authorization: Bearer <token>` on the control API (default: `OCPP_MIMIC_API_TOKEN`) |
| `--max-frame <bytes>` | The largest OCPP frame accepted from a station (default 1048576); a larger one closes the connection |

It keeps no frames, so its memory stays flat over long runs.

### Control API

The CSMS process serves a small HTTP API on its WebSocket port. Scenarios reach it as `{{csmsApiUrl}}`. With `--api-token`, every request but `GET /api/health` needs `Authorization: Bearer <token>`.

| Request | Effect |
| --- | --- |
| `GET /api/health` | `{ "service": "ocpp-mimic-csms", "protocols": [...] }` |
| `POST /api/stations/<id>/remote-start` | `{ "evseId": 1, "idToken": { "idToken": "TAG-001", "type": "Central" } }`: RemoteStartTransaction or RequestStartTransaction; answers with the station's answer |
| `POST /api/stations/<id>/remote-stop` | `{ "transactionId": 3 }` (a number on 1.6, a string on 2.x): RemoteStopTransaction or RequestStopTransaction |
| `POST /api/stations/<id>/auto-start` | `{ "idToken": { "idToken": "VALET", "type": "Central" } }`: valet. Whenever an EV is plugged in at the station (1.6 Preparing, 2.x Occupied), the CSMS starts a session with this token, once per plug-in. `{ "idToken": null }` turns it off. The station need not be connected yet |
| `POST /api/stations/<id>/call` | `{ "action": "Reset", "payload": { "type": "Soft" } }`: any CSMS command of the station's version |
| `PUT /api/sites/<id>` | `{ "capacityW": 22000, "stations": ["CP-1", "CP-2"], "minimumW": 1380 }`: a site whose capacity the CSMS shares between its sessions (see below); replaces one with the same id |
| `GET`, `DELETE /api/sites/<id>` | The site with its sessions, their limits and measured power, and the limits sent; or remove it and clear its limits |
| `PUT /api/sites/<id>/payments` | `{ "stations": ["CP-1"], "holdAmount": 50, "overHold": "recharge", "minEnergyWh": 0, "idleGraceMinutes": 0, "tariff": {...} }`: the simulated payment provider for these stations' sessions (see [Payments](#payments)); all but `stations` are optional |
| `GET`, `DELETE /api/sites/<id>/payments` | Each session's payment (method, hold, running price, state, captured amount), the payment events and the revenue; or stop taking payments there |
| `PUT`, `GET /api/accounts/<idToken>` | `{ "card": { "brand": "Visa", "last4": "4242" }, "outcome": "approve", "billing": "card" }`: a driver's test card and how it behaves |
| `POST /api/stations/<id>/default-tariff` | 2.1: SetDefaultTariff with the reference tariff or `tariff`, on `evseId` (default 0, every EVSE) |
| `POST /api/stations/<id>/transaction-limit` | 2.1: `{ "transactionLimit": { "maxEnergy": 5000 }, "transactionId": "..." }`, sent with the next TransactionEvent answer |
| `POST /api/stations/<id>/driver-tariff` | 2.1: `{ "tariff": {...} }` to send with Authorize answers; `null` removes it |
| `POST /api/stations/<id>/web-payment` | 2.1: `{ "url": "..." }`, the payment page behind a QR code: checks the TOTP code, queues the URL's limits and sends NotifyWebPaymentStarted. On a [payments](#payments) site the page takes the driver's card, `outcome` and `card` as in an account, and holds on it first |

For example, from the shell:

```bash
curl -s -X POST http://127.0.0.1:9100/api/stations/SIM-001/call \
  -H 'content-type: application/json' \
  -d '{"action":"TriggerMessage","payload":{"requestedMessage":"Heartbeat"}}'
```

The engine notices when a station's CSMS is the built-in one (it asks `GET /api/health` on CSMS addresses on this machine), so the Web UI's remote start and the engine's `remote-start`, `remote-stop` and `auto-start` requests go through it. For any other CSMS they answer 409.

### Site load management

A site is a grid connection with a capacity and the stations behind it. The built-in CSMS shares the capacity between the site's running sessions with smart charging, as a CSMS or an energy manager does:

- Each session gets an equal share. A session that clearly takes less than its limit (under 90 % of it and 300 W below, by the Power.Active.Import it reports) needs only a little more than it draws, and the rest goes to the others. A car in SuspendedEV, for example a full one, keeps the minimum.
- Every session gets at least `minimumW` (default 1380 W, 6 A on one phase). When the capacity cannot give every session the minimum, some wait at 0 until power frees up: first full cars (SuspendedEV), so they never keep a charging car waiting, then the latest sessions. A charging car waiting at 0 shows SuspendedEVSE.
- The limits go out as SetChargingProfile, a TxProfile in W for the session's transaction (profile id 9000 + the connector or EVSE), when a limit moves by more than 5 % and 250 W, and lowered limits before raised ones. Smaller cuts go out too when skipping them would leave the site over its capacity, so the limits never add up to more than it.
- The CSMS re-allocates when a session starts or ends, when a car stops or starts taking power, when meter values come in, and when the site changes.

The CSMS learns what each session draws from its meter values, so the stations should report Power.Active.Import: on 1.6 add it to `MeterValuesSampledData`, on 2.x to `SampledDataCtrlr.TxUpdatedMeasurands`. Without it the CSMS still shares the capacity equally and frees a suspended car's share, but cannot pass on what a tapering car leaves. A station's own supply (`power.stationW`) still applies inside its limits.

### Payments

Many public charging CSMSs take the driver's money themselves: it holds an amount on the driver's card when a session starts, captures the price at the end, and charges again when the price outgrew the hold. OCPP carries none of this, so on 1.6 the CSMS prices from meter values and statuses alone. The built-in CSMS can play that part with a simulated payment provider: nothing reaches a real one, and the cards are test cards.

```bash
curl -s -X PUT http://127.0.0.1:9100/api/sites/lot/payments \
  -H 'content-type: application/json' -d '{"stations":["CP-1","CP-2"]}'
curl -s -X PUT http://127.0.0.1:9100/api/accounts/CARD-02 \
  -H 'content-type: application/json' -d '{"outcome":"decline"}'
```

| Setting | Meaning |
| --- | --- |
| `tariff` | The price, in the [reference tariff](#the-reference-tariff) format. Default `DEMO-NZD`: 0.50 per session, 0.40 per kWh and 0.20 per idle minute, each with 15 % GST |
| `holdAmount` | Held on the driver's card at the start (default 50) |
| `overHold` | When the price outgrows the hold: `recharge` (default) cancels the hold and charges the whole price at the end; `increment` raises the hold by `holdAmount` whenever the price comes within 5 (or 10 %) of it; `stop` stops the session once the price reaches the hold and charges the hold |
| `minEnergyWh` | Below this much energy nothing is charged and the hold is released (default 0) |
| `idleGraceMinutes` | Idle minutes not priced, from when the car stops taking power (default 0) |

The CSMS holds on the driver's card before the session starts, where a payment CSMS would:

| Way | Held | When the card is declined |
| --- | --- | --- |
| RFID card, Autocharge | When the CSMS answers Authorize (or StartTransaction, TransactionEvent with the token) | The answer says Invalid, so the station does not start |
| App | Before the CSMS sends the remote start | `remote-start` answers `{ "status": "Declined" }` and nothing goes to the station |
| QR code (2.1) | When the payment page is paid: `web-payment` with the page's `outcome` (and `card`) | `web-payment` answers `"paid": false` and sends no NotifyWebPaymentStarted |
| Bank card (2.1) | By the station's terminal; the CSMS shows the amount from the transaction's maxCost | The terminal declines |

A hold waits two minutes for its session, then is released. Each session on the site's stations gets a payment, by how it was paid:

- **card**, **app**, **autocharge** or **qr**: `held` (the hold made before the start); at the end `captured`, `released` (a price of 0, or under `minEnergyWh`) or `failed` (the capture failed: the driver owes it). A station that starts a session the CSMS was never asked about is held at the start, and stopped if its card is declined.
- **free**: a NoAuthorization token (free vend) or an account with `"billing": "free"`; `not-charged`, the energy is still priced and shown.
- **site**: the station's valet token (its [`auto-start`](#control-api)) or an account with `"billing": "site"`; billed to the site's account at 0 and marked paid.
- **terminal** (a 2.1 bank card at the station): the station's terminal holds the money and settles it (`settled-by-station`); the CSMS does not charge again.

An account's `outcome` is how its card behaves: `approve`, `decline`, `requires-action` (the driver confirms in the bank app, like 3-D Secure, then the hold goes through) or `fail-capture`. A token without an account has a test Visa that approves, with the last four digits made from the token. When the car is full the driver gets a notice that idle fees start, shown in the payment events with the holds, increments, captures and releases. These events are kept apart from the OCPP frames.

On 2.x the CSMS also sends the price so far as `totalCost` in TransactionEvent answers (unless `--tariff` gives one), so a station's payment terminal settles what the CSMS charges. Deleting a site's payments forgets its payments and sessions, so a site set up again starts afresh. The CSMS prices sessions as the engine's reference price does, so with the same tariff in the engine (`PUT /api/tariff`) each captured amount equals the session's `price.inclTax` to the cent. The CSMS learns energy from the meter values, so sample them often enough for the price you want to watch (`MeterValueSampleInterval` on 1.6, `SampledDataCtrlr.TxUpdatedInterval` on 2.x).

### The reference tariff

`--tariff` and the Web UI's price card use the same tariff format, an OCPP 2.1 TariffType as JSON. The engine starts with this reference tariff until you set your own; `scenarios/load/tariff.json`, which the load plans use, is another example, in EUR:

```json
{
  "tariffId": "reference",
  "currency": "NZD",
  "fixedFee": { "prices": [{ "priceFixed": 1.0 }] },
  "energy": { "prices": [{ "priceKwh": 0.35 }], "taxRates": [{ "type": "GST", "tax": 15 }] },
  "chargingTime": { "prices": [{ "priceMinute": 0.02 }] },
  "idleTime": { "prices": [{ "priceMinute": 0.5 }] },
  "minCost": { "exclTax": 2.0 },
  "maxCost": { "exclTax": 80.0 }
}
```

Every part may have several prices with 2.1 conditions, and the first whose conditions hold applies:

- time of day, weekday, dates and `evseKind` on any part;
- `minEnergy`/`maxEnergy` (Wh), `minCurrent`/`maxCurrent` (A), `minPower`/`maxPower` (W) and `minTime`/`maxTime`, `minChargingTime`/`maxChargingTime`, `minIdleTime`/`maxIdleTime` (s) on energy, charging time and idle time;
- `paymentBrand` and `paymentRecognition` on the fixed fee.

When no price of a part holds, that part costs nothing for the time, as on a 2.1 station. minCost replaces a lower total once the session has ended, taxed by its own `taxRates`; maxCost stops the price where it is reached; not even a session fee above it takes the total past it, nor parts that add up to a cent more once each is rounded.

The reference price replays the session's readings, power, current and charging states through the cost meter a 2.1 station prices with, so on a 2.1 tariff it agrees with the station's own cost to the cent. Energy between two readings counts only while the EV charges. One difference: time the station withholds power (SuspendedEVSE) is not billed in the reference price, which a 2.1 station counts as idle time.

The built-in CSMS evaluates times in UTC; the reference price uses the station's time zone (`ClockCtrlr.TimeZone` on 2.x, UTC otherwise). The Web UI's tariff form shows one price per part with an off-peak energy price. Set a tariff with other conditions with `PUT /api/tariff`; the price card then shows it without the form.

## 6. Scenarios

A scenario is a YAML test: stations, steps that act like a driver, the network or the CSMS, and expectations about the frames and the stations' state. `ocpp-mimic run` runs each scenario on a fresh embedded engine and reports the result, so CI needs nothing else running.

```yaml
name: Card session with periodic meter values
station:
  id: SIM-001
  persona: generic-1.6
  config: { MeterValueSampleInterval: 10 }
vars:
  TAG: TAG-001
steps:
  - presentCard: { connector: 1, idTag: "{{TAG}}", result: authorized }
  - plugIn: { connector: 1 }
  - expect: { sent: StartTransaction, payload: { connectorId: 1, idTag: "{{TAG}}" } }
  - expectConnector: { connector: 1, status: Charging }
  - expect: { sent: MeterValues, within: 15s }
  - presentCard: { connector: 1, idTag: "{{TAG}}", result: stopping }
  - expect: { sent: StopTransaction, payload: { reason: Local } }
  - unplug: { connector: 1 }
  - expectConnector: { connector: 1, status: Available }
```

### Running scenarios

```bash
ocpp-mimic run scenarios/examples
ocpp-mimic run my-tests/ --csms ws://127.0.0.1:8081 --var APP=http://127.0.0.1:3000 --junit report.xml
```

`run` takes files and directories (searched for `.yaml` and `.yml`). A file can hold several scenarios separated by `---`.

| Option | Meaning |
| --- | --- |
| `--csms <url>` | Run every scenario against this CSMS instead of its own `csms` |
| `--var NAME=value` | A template variable; repeat for more |
| `--timeout <d>` | Timeout for scenarios without their own (default 5m) |
| `--bail` | Stop after the first scenario that does not pass |
| `--junit <file>` | Also write a JUnit XML report: a test suite per file, a test case per scenario |
| `--log-dir <dir>` | Write each scenario's frames as JSONL logs |
| `--personas <dir>`, `--allow-csms <url>` | As for `serve` |

Each scenario prints PASS, FAIL (a step failed; the rest are skipped) or ERROR (an invalid file, a timeout, an engine failure), with the failing step's expected and actual values. The exit code is 0 when every scenario passed, 1 when any failed, and 2 for usage errors and files that do not validate. Every frame is checked against the Open Charge Alliance's JSON schemas; a violation fails the scenario unless it sets `checkSchemas: false`.

Example scenarios are in `scenarios/examples/`, and all of them run against the built-in CSMS; `scenarios/templates/` holds starting points for testing your own CSMS and app. `scenarios/regression/` is the suite CI runs against the built-in CSMS, and `scenarios/citrineos/` and `scenarios/steve/` run against those CSMSs.

### Scenario fields

| Field | Meaning |
| --- | --- |
| `name` | Test case name (required) |
| `description` | Free text for reports |
| `csms` | `builtin` (default) or a WebSocket URL; the station id is appended |
| `station` or `stations` | One station or a list. Fields: `id`, `persona`, and optionally `password`, `config` (1.6), `deviceModel` (2.x), `behaviour`, `energyMultiplier`, `security`, `waitForBoot` (default true: wait until BootNotification is Accepted) |
| `vars` | Default values for templates |
| `csmsOptions` | Built-in CSMS only: `tls` (`true` or `{ clientCertificates, csoName, stationIdInCommonName }`) and `passwords` (station id → password) |
| `timeout` | Limit for the whole scenario (default 5 minutes) |
| `checkSchemas` | Default true |

### Steps

Each step is a map with one step key. Steps that act on a station take `station` (default: the first), connector steps take `connector` (default 1), or `evse` on 2.x stations. Any step can carry a `name` that reports show.

Station actions:

| Step | Arguments | Effect |
| --- | --- | --- |
| `plugIn` | `connector`, `ev` | Cable in, with an EV profile by name or inline |
| `unplug` | `connector` | Cable out |
| `presentCard` | `connector`, `idTag` / `idToken`, `type`, `result` | A card; `result` optionally asserts `authorized`, `rejected`, `stopping` or `busy` |
| `presentPaymentCard` | `connector`, `brand`, `recognition`, `decline`, `settlement`, `declineIncrement`, ..., `result` | 2.1: a bank card at the payment terminal, and how its payment provider answers |
| `stopPayment` | `connector`, `result` | 2.1: the driver stops at the terminal |
| `changeEvNeeds` | `connector`, `targetSoc`, `departureMinutes`, `minimumSoc`, `result` | 2.x: the EV's needs change |
| `validateVat` | `vatNumber`, `evse`, `result` | 2.1: a VAT number for the CSMS to check |
| `evSuspend`, `evResume` | `connector` | The EV pauses or resumes |
| `fault`, `clearFault` | `connector` (0: the whole station), `errorCode`, `info`, `vendorErrorCode` | Raise or clear a fault |
| `offline` | `mode`: `clean` or `half-open` | Simulated outage |
| `online` | | End the outage |
| `stopStation`, `startStation` | | Disconnect or reconnect |
| `csmsDisconnect` | | The built-in CSMS closes the station's WebSocket; the station reconnects with its back-off |
| `dataTransfer` | `vendorId`, `messageId`, `data` | The station sends a DataTransfer; check it and its answer with `expect: { sent: DataTransfer, answer: ... }` |
| `setBehaviour` | `refuseRemoteStart`, `cableLock`, `failUnlock`, `failCertificates`, `refuseLogs`, `refusePassword`, `failNetworkProfile`, `failLock` | Test switches (a station's `behaviour` takes them too) |
| `inject`, `clearInjections` | `type`, parameters, `for` | Fault injection |
| `wait` | a duration | Pause |
| `charge` | `connector`, `duration` | Wait, and fail unless a transaction runs at the start and the end |

A step the engine refuses (unplugging a locked cable, say) fails the scenario. With `expectError: <text>` the step instead requires a refusal containing that text.

Expectations:

| Step | Passes when |
| --- | --- |
| `expect: { sent \| received: <action>, payload, answer, within, from }` | A matching CALL is recorded in time. `sent` is station → CSMS, `received` CSMS → station. `answer` matches the CALLRESULT |
| `expectNo: { sent \| received, payload, within }` | No matching CALL during `within` |
| `expectConnector: { connector, status, ..., within }` | The connector's state matches (status, errorCode, plugged, locked, transactionId, chargingState on 2.x, ...) |
| `expectStation: { registration, transport, ..., within }` | The station's state matches |

`within` defaults to 10 s. It counts only time the computer is awake, as timeouts do, so a laptop that sleeps during a wait does not fail the step. `expect` steps search after the message the previous `expect` matched, so consecutive ones also check the order; `from: step` looks only at messages after the step began and `from: start` at the whole scenario.

Built-in CSMS steps:

| Step | Effect |
| --- | --- |
| `csmsCall: { action, payload, answer \| error \| noAnswer }` | The CSMS sends a command and checks the answer, an expected CALLERROR code, or that no answer comes within `noAnswer` |
| `csmsReply: { action, payload \| error \| ignore, times }` | How the CSMS answers the station's next `times` calls of `action` (default: all) |
| `csmsAction: { action, payload, within }` | The CSMS under test must send this CALL: a precert driver makes it, or an operator with `--interactive` (see "Rehearsing CSMS certification"); an `expect: { received }` checks it |

`http` calls the system under test, for example your app's API that starts a session:

```yaml
- http:
    method: POST
    url: "{{APP}}/charges/start"
    json: { station: SIM-001 }
    expect: { status: 201, json: { state: pending } }
    save: { CHARGE: $.json.id }
```

It takes `method`, `url`, `headers`, `basicAuth`, `json`, `expect` (`status`, `json`), `within` (retry every 250 ms until it matches) and `save`.

### Matching, variables and templates

- `payload`, `answer`, the state steps and `http` `expect.json` match **partially**: fields you give must be present and equal; others are ignored. Arrays match element by element. Operators: `$exists`, `$regex`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, and for arrays `$contains` and `$size`.
- `save: { NAME: <path> }` keeps a value for later steps, on `expect` (`$.payload...`, `$.answer...`), `expectConnector`, `expectStation`, `csmsCall` (`$.answer...`) and `http` (`$.status`, `$.json...`, `$.text`).
- `{{NAME}}` is replaced from `vars`, then `--var`, then saved values. `{{env.NAME}}` reads an environment variable and is shown as `***` in reports. A string that is only a template keeps the value's type.
- Built-in variables: `{{csmsUrl}}`, `{{engineUrl}}` (the embedded engine's API), `{{csmsApiUrl}}` (the built-in CSMS's control API), `{{now}}`, `{{now+30m}}`, `{{now-1h}}`.

### Testing your own CSMS

1. Write scenarios with `csms:` set to your CSMS, or keep `builtin` and pass `--csms` when running. `scenarios/templates/app-triggered-start.yaml` is a starting point.
2. Allow the address: `--allow-csms ws://my-csms.test:8180/`.
3. Make the CSMS know the stations and cards the scenarios use, for example with `http` steps against its API at the start of the scenario.
4. Run with `--junit` in CI.

CSMS steps (`csmsCall`, `csmsReply`) need the built-in CSMS; against your CSMS, trigger its commands through its own API with `http` and then `expect` the CALL at the station. `scenarios/citrineos/` is a complete example of this against CitrineOS (`tools/citrineos/docker-compose.yml` starts it).

## 7. OCPP versions and features

### OCPP 1.6J

Every feature profile: Core, Firmware Management, Local Auth List Management, Reservation, Smart Charging and Remote Trigger, plus the Security Whitepaper (security profiles 1 to 3, certificates, signed firmware, security events and logs). The design's "OCPP 1.6J coverage" lists each message. [conformance.md](conformance.md) shows which operations the 1.6 scenarios exercise, against the built-in CSMS and against SteVe (`conformance/ocpp16.yaml`).

### OCPP 2.0.1

The station has EVSEs with connectors, a Device Model with the standard controller components, and transactions through TransactionEvent. Covered: provisioning (boot, reports, variables, network profiles, reset), authorization (local list, cache), availability, transactions with configurable start and stop points, remote control, meter values, smart charging, reservations, firmware, logs, security profiles and certificates, and ISO 15118 charging needs from the EV. Display messages, monitoring, external charging limits, ISO 15118 certificates and local controllers are out of scope and answered NotSupported. Variables a CSMS sets with SetVariables change behaviour the way ChangeConfiguration does in 1.6; you can set them in a persona's or station's `deviceModel`, in the Web UI's Device Model browser, or with `PATCH /api/stations/<id>/device-model`. While a firmware installation waits for transactions to end, the station reports InstallScheduled and makes its free EVSEs Unavailable, unless `ChargingStation.AllowNewSessionsPendingFirmwareUpdate` is true. After a connection loss the station reconnects as OCPP-J describes: `OCPPCommCtrlr.RetryBackOffWaitMinimum` seconds (default 1), doubled after each failed attempt up to `RetryBackOffRepeatTimes` times (default 6), plus up to `RetryBackOffRandomRange` seconds (default 1). A CALL with no answer fails after `OCPPCommCtrlr.MessageTimeout` (default 30 s); TransactionEvents are then tried again up to `MessageAttempts`. Clock-aligned meter values (`AlignedDataCtrlr.Interval`) go in MeterValues for an idle EVSE and in TransactionEvents during a transaction; with `AlignedDataCtrlr.SendDuringIdle` true, none are sent while any transaction runs.

Which of OCA's test cases (OCPP 2.0.1 Part 6) the scenarios follow is in [conformance.md](conformance.md): every test case of the certification profiles ocpp-mimic implements (Core, Advanced Security, Local Authorization List Management, Smart Charging and Reservation), for a charging station (`_CS`) and for a CSMS (`_CSMS`), with the scenarios that cover it or why none does. A scenario counts when its name starts with the test case id, such as `TC_B_01_CS`. The page is generated from `conformance/ocpp201.yaml` by `node tools/conformance.mjs`, and CI fails when a scenario names a test case the matrix does not have, or a covered test case loses its scenario.

### OCPP 2.1

A 2.1 station keeps all of 2.0.1 and adds:

| Feature | How to use it |
| --- | --- |
| **Tariffs and the station's own cost** | Feature `TariffAndCost`. The CSMS sets default tariffs (SetDefaultTariff) or driver tariffs (in Authorize answers); the station prices the session itself and reports costDetails, running costs and the final cost. `ocpp-mimic csms --tariff <file> --install-tariff` sends a default tariff to every 2.1 station. Persona: `tariffs-2.1` |
| **Transaction limits** | maxEnergy, maxTime, maxSoC, maxCost in a TransactionEvent answer (`transaction-limit` in the CSMS control API). The station echoes them and suspends or stops when one is reached |
| **Resuming after reset or power loss** | Set `TxCtrlr.ResumptionTimeout` above 0; Reset ImmediateAndResume and a `powerLoss` injection then resume transactions with TxResumed |
| **Payment terminal** | Feature `Payment`: **Pay by card** in the Web UI, `presentPaymentCard` in scenarios. The terminal reserves an amount, the transaction gets maxCost, and the terminal settles at the end (NotifySettlement). With its own cost (TariffAndCost) it settles at once, else once the CSMS answers the end with its cost. Settlements queue while offline and across a restart. A transaction resumed after a restart (TxCtrlr.ResumptionTimeout) keeps its cost and settles the whole session. Cards can be declined, and settlements can fail. Persona: `payments-2.1` |
| **Web payments (dynamic QR code)** | Feature `WebPayments`: **Payment URL** shows the URL with its TOTP code; the CSMS control API's `web-payment` plays the payment page. For a URL that points to an external party, each EVSE's `WebPaymentsCtrlr` has a `RoamingEvseId` for the `{roamingevseid}` placeholder (C25.FR.53) |
| **Priority charging** | **Priority on / off** in the Web UI (the driver's button) or UsePriorityCharging from the CSMS |
| **Dynamic charging profiles** | Profiles of kind Dynamic, updated by UpdateDynamicSchedule or pulled with PullDynamicScheduleUpdate |
| **ISO 15118-20 vehicle data** | EV profile with `communication: iso15118-20`: NotifyEVChargingNeeds with the 2.1 fields, and Display.\* measurands in meter values and the vehicle card. Persona: `iso15118-20-2.1` |
| **Virtual display** | The station keeps what its screen would show (tariff text, running and total cost); the Web UI shows it and scenarios can check `display` |
| **Connector availability** | Reported with NotifyEvent by default; `connectorStatus: StatusNotification` in the persona for CSMSs that expect the older message |

Not simulated: bidirectional charging (V2X), DER control, battery swap, Plug & Charge certificates and local controllers. The design's "OCPP 2.1 coverage" lists every block. OCA has not published test cases for 2.1, so [conformance.md](conformance.md) measures it by the use cases of each functional block (`conformance/ocpp21.yaml`): a 2.1 scenario covers a use case when its name carries the use case id, such as `C25`, or a 2.0.1 test case of that use case.

### Rehearsing CSMS certification: the precert pack

`ocpp-mimic precert` runs the pre-certification pack: OCA's `_CSMS` test cases of OCPP 2.0.1 Part 6 for the certification profiles ocpp-mimic implements (Core, Local Authorization List Management, Smart Charging and Reservation), written as scenarios any CSMS can run, with ocpp-mimic playing the charging stations. It is a rehearsal, not certification (OCA's test tool decides that), and it shows early where your CSMS would fail. Only run it against a CSMS you run or may test.

```bash
ocpp-mimic precert                                   # the 2.0.1 part against the built-in CSMS
ocpp-mimic samples samples                           # copies the pack to samples/precert
ocpp-mimic precert my-precert.yaml --report-dir out  # against your CSMS
```

A configuration, `precert.yaml`, says which CSMS and how ocpp-mimic reaches it; start from `samples/precert/builtin.yaml`:

| Key | What |
| --- | --- |
| `csms` | `builtin`, or the CSMS's `ws://` or `wss://` address (beyond this machine, also pass `--allow-csms`) |
| `ocpp` | `2.0.1`, or `1.6` for the 1.6 part, which follows the operations of each feature profile (OCA's 1.6 test cases are not public) |
| `driver` | How ocpp-mimic makes the CSMS send each command: `builtin`, `citrineos`, `steve` or a driver file of your own |
| `vars` | Values the driver uses, such as the address of the CSMS's API |
| `stations` | Two station ids the CSMS knows; `stationsPerScenario: true` gives each scenario its own (`<id>-<n>`) for a CSMS that takes any id |
| `security` | `profile` 0 to 3, with `password`, `ca`, `cert` and `key` as the profile needs |
| `idTokens` | Tokens the CSMS accepts (`valid`, each scenario takes the next ones), one `blocked`, one `expired`, one `unknown`, a `group` (its idToken, two members and a blocked one) and a `masterPass` group and token |

The pack's scenarios say what the CSMS must do with a `csmsAction` step (`csmsAction: { action: Reset, payload: { type: Immediate } }`) and then expect the CALL at the station. A driver turns each action into HTTP requests on the CSMS's API, written like the scenario `http` step, with an optional `login` once per scenario; templates take `station`, `action`, `ocpp`, `payload` and paths into them such as `{{payload.evseId}}`. `samples/precert/README.md` explains the format, and `drivers/citrineos.yaml` and `drivers/steve.yaml` are complete examples.

Without a driver, `--interactive` lets you do the CSMS's part: for each command ocpp-mimic prints what to make the CSMS send ("Make the CSMS send Reset to CS-1: {"type":"Immediate"}") and waits up to five minutes for it. `--case TC_B_20` runs only the scenarios of that test case; repeat it for more.

Each run prints a line per scenario and a summary per certification profile, and exits 1 when a test case fails. `--report-dir` writes `precert.md` (per profile, every test case with its outcome, then what failed) and `precert.json`; `--junit` writes a JUnit report with a suite per profile; `--log-dir` keeps each scenario's frames. The project's CI runs the pack against the built-in CSMS and CitrineOS, and its 1.6 part against SteVe.

## 8. Fault injection

Faults make a station misbehave on purpose, to see how the CSMS copes. Start one from the Web UI's **Inject** row, the API (`POST /api/stations/<id>/injections` with `{ "type": ..., parameters, "for": "1m" }`), or a scenario step (`inject: { type: latency, ms: 2000, for: 1m }`). `for` ends an injection after a time; counted ones end when used up.

| Type | Parameters | Effect |
| --- | --- | --- |
| `latency` | `ms`, `direction` (sent, received, both) | Delay frames |
| `drop` | `direction`, `count` or `probability`, `action` | Lose frames |
| `flap` | `down`, `up`, `times` | The connection drops and comes back |
| `reconnectStorm` | | Every station of the engine reconnects at once |
| `malformedJson` | `count` | Send broken JSON |
| `duplicateId` | `count` | Reuse a message id |
| `unknownId` | `count` | Answer with an id the CSMS never sent |
| `outOfOrder` | | Swap the next two frames sent |
| `noAnswer` | `action` | Ignore the CSMS's calls of an action |
| `callError` | `action`, `errorCode` (default InternalError) | Answer them with a CALLERROR |
| `schemaViolation` | `action`, `count` | An extra property in the next call of an action |
| `meterRollback` | `wh`, `connector` | The energy register goes back |
| `meterReset` | `connector` | The energy register goes to zero |
| `clockDrift` | `ms` (negative: behind) | Shift every timestamp |
| `badTimestamp` | `count` | Send malformed timestamps |
| `powerLoss` | `off`, `on`, `times` | The station goes dark for `off`, then boots from its saved state; transactions end with PowerLoss (or resume on 2.1, see above) |

Injected frames are marked in the message log and left out of the schema check. Faults of the persona's catalogue (StatusNotification errorCode, info and vendorErrorCode) are raised with **Raise fault** or the `fault` step.

### The adversarial pack: stations that misbehave on purpose

Fault injection tests how a CSMS copes with a network or a station that fails. `ocpp-mimic adversarial` tests what it does with stations that misbehave on purpose: 19 cases, each judged pass (the CSMS did the safe thing), fail, observed (the specification leaves it open: the report says what the CSMS did, for you to judge) or skipped (it does not apply here). Only test a CSMS you run or may test: the address must be one `--allow-csms` admits.

```bash
ocpp-mimic adversarial --csms ws://my-csms.test:8180/ocpp --allow-csms ws://my-csms.test:8180/ \
  --ocpp 2.0.1 --station CP-ADV-1 --station CP-ADV-2 --id-token AA0000F0 --report-dir reports
```

Give it two station ids your CSMS knows, their `--password` if it asks for one, and an `--id-token` it accepts. Without `--csms` it tests a built-in CSMS on loopback, which CI does on every version. It prints a line per case, exits 1 when a case fails, and writes `adversarial.md` (verdicts, then each case's frames as evidence), `adversarial.json` and, with `--junit`, a JUnit report. `--case <id>` runs only some.

| Cases | What they do |
| --- | --- |
| `credentials`, `two-connections`, `before-boot`, `downgrade`, `subprotocol` | Another station's id without its credentials, two connections with one id, messages before a boot, plain `ws://` to a `wss://` CSMS, an unknown subprotocol or none |
| `foreign-transaction`, `transaction-id-reuse`, `impossible-meter`, `timestamps`, `replay` | Ending another station's transaction, one transaction id twice, readings that go down, below zero or jump by 1 GWh, timestamps 6 hours off, a start sent again |
| `oversized-frame`, `deep-nesting`, `invalid-utf8`, `field-limits`, `wrong-types` | 64 KiB and 8 MiB frames, 20,000 levels of nesting, a text frame that is not UTF-8, fields past their maxLength, fields of the wrong type |
| `injection-probes` | SQL, HTML, a CSV formula and a log line break in free-text fields, each carrying one marker: search your CSMS's database, pages and exports for it. Plain text is right; markup that renders, a query that breaks, a formula that runs or a forged log line is a finding |
| `flood`, `many-connections`, `slow-client` | 500 Heartbeats at once, 25 connections under one id, an upgrade request sent one byte at a time for 6 s |

The load cases keep to fixed caps whatever the options (500 calls, 25 connections, frames up to 8 MiB, 6 s), and after each heavy case the CSMS must still boot a new station, or the case fails. Some CSMSs refuse a station id for a moment after its last connection closed, so a connection a case needs is retried for about 2 s when refused; each refusal stays in the evidence.

## 9. Fleets, load tests and metrics

### Many stations at once

`POST /api/stations/bulk` (or **How many** in the Add form) creates stations from a template:

```json
{
  "count": 100,
  "id": "SIM-{0001}",
  "persona": "load-ac-1.6",
  "csmsUrl": "ws://127.0.0.1:9100/ocpp",
  "group": "ac",
  "tags": ["north"],
  "usage": true,
  "rampUp": { "rate": 10, "jitter": 0.5 }
}
```

It creates all of them or none (409 when an id exists). `rampUp` starts `rate` stations a second (default 20); `false` starts them all at once. `POST /api/stations/bulk/start` (or `stop`, `offline`, `online`) and `DELETE /api/stations/bulk` act on a selection `{ ids, tag, group }`.

### Stations that charge on their own

The usage model makes stations charge without anyone clicking: drivers arrive at free connectors, present a card, plug in, stay, and leave. It is off by default. Turn it on in the persona (`usage`), the template or load plan group (`usage: true` or an object of overrides), or per station with `PATCH /api/stations/<id>/usage` `{ "enabled": true }`.

```yaml
usage:
  sessionsPerHour: 1 # per free connector, random arrivals
  stay: { min: 20m, max: 2h }
  evs: { compact-40kwh: 3, sedan-75kwh: 1 } # weights over the persona's evs
  idTags: { prefix: LOAD-, count: 500, unknownShare: 0.05, unknownPrefix: UNKNOWN- }
  cardFirst: 0.3 # share of drivers who present the card before plugging in
  stopBy: { card: 0.7, unplug: 0.3 }
  steps: { min: 5s, max: 30s }
```

| Field | Meaning |
| --- | --- |
| `sessionsPerHour` | Average arrivals per free connector and hour (random arrivals) |
| `stay` | How long the driver stays, uniform in the range |
| `evs` | Weights for picking among the persona's EV profiles |
| `idTags` | Card prefix and count, and the share and prefix of unknown cards |
| `cardFirst` | Share of drivers who present the card before plugging in |
| `stopBy` | Share who end with the card, and who just unplug |
| `steps` | Waits between card and plug, and before unplugging |
| `remoteShare` | Share of drivers who start in an app: they plug in and wait for a remote start instead of presenting a card, and leave by unplugging (default 0) |
| `remoteWait` | How long such a driver waits for the transaction before leaving, counted as turned away (default 2m) |
| `remoteStart` | Who sends the remote start. Absent, the built-in CSMS does, when it is the station's CSMS. Otherwise `{ url, method, headers, body }` calls your system under test, with `{station}`, `{connector}` and `{idTag}` filled in the url and the body's strings (default body `{ stationId, connectorId, idTag }`). Set through the API, the url must be on this machine or on a host `--allow-csms` admits |

Each station's random choices come from the run's `seed` and its id, so a run repeats when the CSMS answers the same way.

### Load tests

`ocpp-mimic load <plan.yaml>` runs a fleet for a time, applies timed events and judges thresholds. The CSMS can be your own (with `--allow-csms`) or `ocpp-mimic csms` in another terminal:

```bash
ocpp-mimic csms --port 9102 --delay 20ms-100ms
ocpp-mimic load scenarios/load/smoke-100.yaml --personas scenarios/personas --report-dir reports/load
```

A plan (see `scenarios/load/example.yaml`):

```yaml
name: Two groups for an hour, with a reconnect storm
csms: ws://127.0.0.1:9100/ocpp
seed: 1
duration: 60m
rampUp: { rate: 10, jitter: 0.5 }
groups:
  - name: ac
    count: 900
    id: LOAD-AC-{0001}
    persona: load-ac-1.6
    tags: [ac]
  - name: busy
    count: 100
    id: LOAD-BUSY-{0001}
    persona: load-ac-2.0.1
    usage: { sessionsPerHour: 4, stay: { min: 5m, max: 20m } }
events:
  - { at: 30m, reconnectStorm: {} }
  - at: 45m
    inject: { type: powerLoss, off: 30s }
    stations: { share: 0.05, group: ac }
thresholds:
  bootAcceptedWithin: 60s
  recoverWithin: 120s
  unexpectedDisconnects: 0
  lateWork: { p99: 1s, max: 5s }
  csmsLatency: { p95: 1s }
  timeouts: 0
  callErrors: 0
  schemaViolations: 0
  eventLoopDelay: { p99: 100ms }
  memory: { rss: 2GB, heapGrowth: 10% }
  sessions: { min: 0.8 }
```

`memory.heapGrowth` compares the heap floor of the last 5 minutes with the floor of an earlier 5-minute window. That window starts after minute 10 and only once the number of charging connectors has stopped rising (changed by less than 5 % over the window), so a fleet that is still filling up does not count as a leak; if occupancy never settles in time, minutes 10 to 15 are used. The result and the report say which window was used.

Groups can mix OCPP versions; 2.x groups take `deviceModel` as 1.6 groups take `config`. Write groups in block form as above: the braces of the id's counter break a one-line `{ ... }` map. While it runs, `load` prints a progress line every 10 s. At the end it prints each threshold with its measured value and exits with 1 if any failed.

| Threshold | Meaning |
| --- | --- |
| `bootAcceptedWithin` | Every station's BootNotification is Accepted this long after the ramp-up |
| `recoverWithin` | Every station is back online this long after each fleet event |
| `unexpectedDisconnects` | Disconnects other than the injected ones |
| `lateWork` | How late scheduled work runs (heartbeats, meter samples, usage events, retries) |
| `csmsLatency` | CSMS answer times, per action and overall |
| `timeouts`, `callErrors`, `schemaViolations` | Timeouts, CALLERRORs and schema violations, either side |
| `eventLoopDelay` | The engine's event-loop delay |
| `memory` | The engine's RSS, and heap growth at the end over the floor after the warm-up |
| `sessions` | The share of the expected sessions that ran, at least |

| Option | Meaning |
| --- | --- |
| `--csms`, `--duration` | Override the plan's CSMS and duration |
| `--report-dir <dir>` | Write `report.json` and `report.md` |
| `--junit <file>` | A test case per threshold |
| `--port <n>` | Also serve the API, the Web UI and `/metrics`, to watch the run |
| `--log-dir <dir>` | Write every frame to `<dir>/frames.jsonl` |
| `--record-limit <n>` | Records kept per station for the Web UI (default 10) |
| `--api-token <token>` | Require it on the API served with `--port` (default: `OCPP_MIMIC_API_TOKEN`) |
| `--otlp-endpoint`, `--otlp-header` | Push metrics over OTLP |

`scenarios/load/m4-exit.yaml` (1,000 1.6 stations for an hour) and `m7-exit-21.yaml` (the same with 2.1 stations and tariffs) are the plans the project's acceptance runs use.

### Benchmark

`pnpm bench` measures the engine itself: N stations in one process against `ocpp-mimic csms` in a child process, sampled every 5 s (event-loop delay, CPU, memory, frames a second, late heartbeats and meter values).

```bash
pnpm bench --stations 1000 --duration 10m --rate 10 --out bench-results/run
```

Options: `--stations`, `--duration`, `--rate`, `--persona` (default `load-ac-1.6`), `--charging` (share of stations charging), `--csms-delay`, `--tariff`, `--sample`, `--store`, `--out`, `--heap-snapshot`.

### Metrics

`serve` and `load --port` serve Prometheus metrics at `GET /metrics`, and the same numbers as JSON at `GET /api/metrics`. Labels are `action`, `persona` and `group` (plus `direction`, `outcome`, `code` or `ocpp` where they apply), never the station, so 1,000 stations cost no more series than one.

| Metric | What it counts |
| --- | --- |
| `ocpp_mimic_stations`, `ocpp_mimic_connectors` | Stations by connection state, connectors by status |
| `ocpp_mimic_csms_response_seconds` | How long the CSMS takes to answer, per action |
| `ocpp_mimic_csms_answers_total` | Answers by outcome: result, error, timeout |
| `ocpp_mimic_calls_received_total` | Commands from the CSMS |
| `ocpp_mimic_callerrors_total`, `ocpp_mimic_schema_violations_total` | Errors, by direction and action |
| `ocpp_mimic_frames_total`, `ocpp_mimic_frame_bytes_total` | Traffic, by direction and OCPP version |
| `ocpp_mimic_connections_total`, `ocpp_mimic_disconnects_total` | Connections opened and failed; disconnects by cause |
| `ocpp_mimic_transactions_total` | Transactions started, stopped and refused |
| `ocpp_mimic_sessions_turned_away_total` | Usage-model arrivals that found no free connector, or whose remote start did not come within `remoteWait` |
| `ocpp_mimic_energy_wh_total` | Energy delivered |
| `ocpp_mimic_offline_queue_messages` | Messages waiting while offline |
| `ocpp_mimic_work_lateness_seconds`, `ocpp_mimic_eventloop_delay_seconds` | How late scheduled work runs; engine event-loop delay |

To push the same metrics to an OpenTelemetry collector, give `--otlp-endpoint <url>` (and `--otlp-header k=v`), or set the standard `OTEL_EXPORTER_OTLP_ENDPOINT` and related variables.

## 10. Logs: export, import, replay and calibration

### The log format

ocpp-mimic's log is JSON Lines: an optional header `{"format":"ocpp-mimic-log","version":1,"masked":false}`, then one frame per line:

```json
{"at":"2026-11-15T09:00:00.000Z","station":"SIM-001","ocpp":"1.6","direction":"cp-to-csms","frame":[2,"19223201","BootNotification",{"chargePointVendor":"VendorX","chargePointModel":"AC-7"}]}
```

Get one from the Web UI (**Export JSONL** in the message log or a session's log), from `GET /api/stations/<id>/messages?format=jsonl` or `GET /api/stations/<id>/sessions/<n>/frames?format=jsonl`, or with `run --log-dir` and `load --log-dir`. `scenarios/logs/` has small synthetic samples.

### Importing other logs, with masking

`ocpp-mimic import` turns logs from a CSMS or a charge point into this format. A mapping file says where the time, station, direction and frame are, for JSONL (field paths), CSV (columns) or plain log lines (a regular expression with named groups):

```bash
ocpp-mimic import csms-export.csv --map scenarios/import/csv-mapping.yaml --salt-file salt.txt -o masked.jsonl
```

Masking is on for mapped input (`--mask` / `--no-mask` change it). It replaces station ids, idTags and 2.x idTokens (with their group and additional tokens, so eMAIDs too), serial numbers, ICCID and IMSI with stable pseudonyms. The same value gets the same pseudonym under one salt, also across 1.6 and 2.x, so sessions still line up. It removes DataTransfer data, certificates and CSRs, and replaces passwords with `***`: AuthorizationKey values, BasicAuthPassword and other password variables in SetVariables and GetVariables, network profile and APN passwords and keys, and passwords in URLs. Error info and vendor error codes are kept. A log whose header says it is masked is read as it is, unless `--mask` is given. Without `--salt` / `--salt-file` / `OCPP_MIMIC_MASK_SALT`, a random salt is used, so two imports cannot be linked.

Keep real logs out of the repository: mask them and store them where your own data belongs.

### Replay

`ocpp-mimic replay <log>` sends a station's recorded frames to a CSMS again, in order, and compares the CSMS's answers with the recorded ones. Timestamps move to the present, message ids are fresh, and transaction ids, remoteStartIds and tariff ids map to the ones the CSMS assigns. A log that starts mid-session, with no BootNotification before its first other message, boots first: with the log's own BootNotification if it has one later, else the replaying persona's. A CSMS that refuses messages before a boot then answers as it did, and a boot it does not accept shows as a difference.

```bash
ocpp-mimic replay scenarios/logs/local-card-session.yaml-1.jsonl --speed 10
ocpp-mimic replay incident.jsonl --station SIM-0042 --csms ws://127.0.0.1:8081 --compare strict
```

| Option | Meaning |
| --- | --- |
| `--station <id>` | The station to replay, when the log has several |
| `--csms <url>` | The CSMS (default: the built-in one) |
| `--persona <id>` | Persona of the replaying station (default `generic-<the log's version>`) |
| `--speed <n>`, `--max-gap <d>` | Divide the recorded gaps by n; cap each wait (default 30s) |
| `--compare status \| strict \| none` | `status` (default) compares results, error codes and status fields; `strict` whole payloads except volatile fields |
| `--boot auto \| always \| never` | `auto` (default) boots first when the log starts mid-session; `always` boots first in any case; `never` sends the log as it is. A scenario's `replay` step takes `boot` too |
| `--write <file>` | Write the replay as a scenario, frames inline, to edit and run with `run` |

### Calibration

`ocpp-mimic calibrate <log>...` derives a persona from logs of stations of one model: boot fields, connectors, configuration or Device Model values, intervals, measurands, offered power, timing, faults, EV profiles and the usage model. Each value comes with its sample count; values with fewer than 3 samples are reported as not derived.

EV profiles need transactions whose meter values carry the `SoC` measurand (at least two samples a transaction), and give a better result with `Energy.Active.Import.Register`, `Power.Active.Import` and `Current.Import` as well. For each transaction `calibrate` works out the initial SoC, the capacity (the energy delivered over the SoC change), the maximum power and the phases, then groups the cars into at most four profiles named for their capacity and phases (`ev-77kwh-3p`), each with its session count, and writes their shares as the usage model's `evs` weights. SoC is reported in whole percents, so a capacity is good to a few percent, and the initial SoC is the first sample, a little above the car's real one. A log without currents gets three phases, and the report says so. `targetSoc`, `taperSoc` and `communication` are not derived.

```bash
ocpp-mimic calibrate masked.jsonl --name vendorx-ac7 -o vendorx-ac7.yaml --report calibration.md
```

Options: `--station` (repeatable), `--name`, `--extends` (default `generic-<the logs' version>`), `-o`, `--report`.

## 11. Security profiles and the test PKI

Stations take `security: { profile, ca, cert, key }` in the API, templates and scenarios:

| Profile | Connection |
| --- | --- |
| 0 | `ws://`, no authentication |
| 1 | Basic Auth with the station's password, over `ws://` or `wss://` |
| 2 | `wss://` with the server certificate checked against `ca`, plus Basic Auth |
| 3 | `wss://` with the client certificate `cert` and `key` |

A CSMS that changes the password (1.6 AuthorizationKey, 2.x BasicAuthPassword) or raises the security profile makes the station reconnect with the new settings, and fall back if that fails. A 2.x station takes a BasicAuthPassword of 16 to 40 letters, digits and `*-_=:+|@.` only, as OCPP requires, and rejects any other. Certificate management (SignCertificate, CertificateSigned, installing CA certificates) works on both versions. After a renewal on profile 3 the station reconnects with the new client certificate; while that fails, each attempt takes the old and the new one in turn, and the first that connects stays while the other is discarded (a 1.6 station reports DiscardedRenewedClientCertificate when the new one goes). With AdditionalRootCertificateCheck, the CSMS root a new one replaced stays installed as a fallback: the station connects with the new root, uses the old one only when the new one fails, and removes the old one once the new one has verified the CSMS. Moving to another network profile, it tries the new root alone there, and the old one when it falls back to the previous profile.

`packages/engine/test-pki/` holds a fixed test CA with server and client certificates, for tests only (see its README; `generate.sh` makes a new set). In scenarios, `test-pki:<file>` names one of its files. Through the API, a station's `security` files must be `test-pki:<file>` or files under a directory `serve --cert-dir <dir>` names, so an API client cannot make the engine read other files. To run the built-in CSMS with TLS:

```bash
ocpp-mimic csms --tls-cert packages/engine/test-pki/server.crt --tls-key packages/engine/test-pki/server.key \
  --tls-ca packages/engine/test-pki/ca.crt --client-certificates optional
```

With client certificates, `--cso-name <name>` makes the built-in CSMS refuse one whose subject O does not contain the CSO name, and `--station-id-in-cn` one whose CN does not contain the station id, as OCPP asks of a CSMS on profile 3. The test PKI's client certificate has O `ocpp-mimic` and CN `ocpp-mimic-test-cp`. In a scenario: `csmsOptions: { tls: { clientCertificates: required, csoName: ocpp-mimic, stationIdInCommonName: true } }`.

## 12. Engine HTTP API

`serve` listens on `http://127.0.0.1:7300` by default (`--port`, `--host`). Requests and answers are JSON. Errors answer `{ "error": "..." }` with 400 (bad input), 401 (the [API token](#listening-beyond-this-machine-the-api-token) is missing or wrong), 404 (unknown station or connector), 409 (not possible in the current state) or 405. With a token, send `Authorization: Bearer <token>` on every request but `GET /api/health`.

General:

| Request | Meaning |
| --- | --- |
| `GET /api/health` | Engine version and the subprotocols it speaks |
| `GET /api/metrics` | Metrics as JSON; `GET /metrics` in Prometheus format |
| `GET /api/personas` | Personas with their version and features |
| `GET /api/tariff`, `PUT /api/tariff` | The reference tariff |

Stations:

| Request | Meaning |
| --- | --- |
| `GET /api/stations` | All stations; filter with `?tag=`, `?group=`, `?state=`; `?view=summary` for a short form |
| `POST /api/stations` | Create one: `id`, `persona`, `csmsUrl`, and optionally `password`, `config`, `deviceModel`, `security`, `energyMultiplier`, `tags`, `group`, `usage`, `seed`, `start` (default true) |
| `POST /api/stations/bulk` | Create many from a template (see [Fleets](#9-fleets-load-tests-and-metrics)) |
| `POST /api/stations/bulk/{start,stop,offline,online}`, `DELETE /api/stations/bulk` | Act on `{ ids, tag, group }` |
| `GET`, `DELETE /api/stations/<id>` | One station's state; delete it |
| `POST /api/stations/<id>/{start,stop,online}` | Start, stop, end an outage |
| `POST /api/stations/<id>/offline` | `{ "mode": "clean" \| "half-open" }` |
| `PATCH /api/stations/<id>/behaviour` | `{ "refuseRemoteStart": true, "cableLock": false, "autocharge": true }`, and the failures `failUnlock`, `failCertificates`, `refuseLogs`, `refusePassword`, `failNetworkProfile`, `failLock` |
| `PATCH /api/stations/<id>/energy-multiplier` | `{ "energyMultiplier": 60 }` |
| `PATCH /api/stations/<id>/usage` | `{ "enabled": true }` |
| `GET`, `POST`, `DELETE /api/stations/<id>/injections` | Fault injections |
| `POST /api/stations/<id>/security-events` | `{ "type": ..., "techInfo": ... }`: report a security event |
| `GET`, `PATCH /api/stations/<id>/device-model` | 2.x: list variables; set one with `{ component, variable, value }` |
| `POST /api/stations/<id>/remote-start` | Through the built-in CSMS: `{ evseId, idToken: { idToken, type } }` |
| `POST /api/stations/<id>/auto-start` | Through the built-in CSMS: `{ idToken: { idToken, type } }` starts a session on every plug-in (valet); `{ idToken: null }` stops that |
| `POST /api/stations/<id>/web-payment` | 2.1, through the built-in CSMS: `{ url, sharedSecret, outcome, card }`, the payment page behind the station's QR code (see the CSMS's `web-payment`) |
| `PUT /api/sites/<id>` | Through the built-in CSMS of the listed stations: `{ capacityW, stations, minimumW }`, [site load management](#site-load-management) |
| `GET`, `DELETE /api/sites/<id>` | A site set through this engine: its allocation, or remove it |
| `PUT /api/sites/<id>/payments` | Through the built-in CSMS of the listed stations: [payments](#payments) for their sessions, `{ stations, holdAmount, overHold, minEnergyWh, idleGraceMinutes, tariff }` |
| `GET`, `DELETE /api/sites/<id>/payments` | Payments set through this engine: each session's payment, the events and the revenue; or stop them. Apart from the site's load management |
| `PUT /api/accounts/<idToken>` | `{ site, card, outcome, billing }`: a driver's test card, in the CSMS of the payments site `site` |
| `POST /api/stations/<id>/vat-number` | 2.1: `{ vatNumber, evseId }` |

Connectors (`<n>` is the connector, or the EVSE on 2.x):

| Request | Body |
| --- | --- |
| `POST .../connectors/<n>/plug` | `{ "ev": "compact-40kwh" }` (a name or an inline profile; optional) |
| `POST .../connectors/<n>/unplug` | |
| `POST .../connectors/<n>/id-tag` | `{ "idTag": "TAG-001", "type": "ISO14443" }` (type on 2.x) |
| `POST .../connectors/<n>/remote-stop` | Through the built-in CSMS: stops the connector's transaction, as an app would |
| `POST .../connectors/<n>/ev-suspend`, `ev-resume` | |
| `POST`, `DELETE .../connectors/<n>/fault` | `{ errorCode, info, vendorErrorCode }` |
| `POST .../connectors/<n>/ev-needs` | 2.x: `{ targetSoc, departureMinutes, minimumSoc }` |
| `POST .../connectors/<n>/priority` | 2.1: `{ "activate": true }` |
| `POST .../connectors/<n>/payment` | 2.1: `{ brand, recognition, decline, settlement, declineIncrement, ... }` |
| `POST .../connectors/<n>/payment/stop` | 2.1 |
| `GET .../connectors/<n>/payment-url` | 2.1: `?maxenergy=&maxtime=&maxcost=` |

Records and sessions:

| Request | Meaning |
| --- | --- |
| `GET /api/stations/<id>/messages` | The station's frames and log lines; `?limit=`, `?action=`, `?kind=`, `?format=jsonl` |
| `GET /api/stations/<id>/sessions` | Session summaries, newest first |
| `GET /api/stations/<id>/sessions/<n>` | One session with its estimate and reference price |
| `GET /api/stations/<id>/sessions/<n>/frames` | Its frames; `?format=jsonl` |

Live updates come over the WebSocket `/api/events`: send `{ "type": "subscribe", "stations": ["SIM-001"] }` to get those stations' records, snapshots and session summaries; every client gets fleet summaries. With a token, send it as the `Authorization` header, or, from a browser, offer the subprotocols `ocpp-mimic` and `ocpp-mimic.token.<the token in base64url>`.

A short walk through with curl:

```bash
API=http://127.0.0.1:7300/api
curl -s -X POST $API/stations -H 'content-type: application/json' \
  -d '{"id":"SIM-100","persona":"generic-2.0.1","csmsUrl":"ws://127.0.0.1:9100/ocpp"}'
curl -s -X POST $API/stations/SIM-100/connectors/1/plug -H 'content-type: application/json' -d '{"ev":"compact-40kwh"}'
curl -s -X POST $API/stations/SIM-100/connectors/1/id-tag -H 'content-type: application/json' -d '{"idTag":"TAG-001"}'
curl -s $API/stations/SIM-100/sessions
```

## 13. Command reference

| Command | Purpose |
| --- | --- |
| `ocpp-mimic serve` | The engine, its API and the Web UI |
| `ocpp-mimic run <file\|dir>...` | Run scenarios |
| `ocpp-mimic csms` | The built-in CSMS on its own |
| `ocpp-mimic load <plan>` | A load test |
| `ocpp-mimic import <file>...` | Convert and mask logs |
| `ocpp-mimic replay <log>` | Replay a log against a CSMS |
| `ocpp-mimic calibrate <log>...` | Derive a persona from logs |
| `ocpp-mimic adversarial` | Test a CSMS with stations that misbehave on purpose ([the adversarial pack](#the-adversarial-pack-stations-that-misbehave-on-purpose)); `--csms`, `--ocpp`, `--station` (two), `--password`, `--id-token`, `--case`, `--report-dir`, `--junit`, `--timeout`, `--allow-csms` |
| `ocpp-mimic precert [config]` | Rehearse CSMS certification with the pre-certification pack ([rehearsing CSMS certification](#rehearsing-csms-certification-the-precert-pack)); `--interactive`, `--case`, `--report-dir`, `--junit`, `--log-dir`, `--allow-csms` |
| `ocpp-mimic samples <dir>` | Copy the samples and templates into a directory to edit |
| `ocpp-mimic demo` | The built-in CSMS and the engine together, for the Demo page; `--port` (default 7300), `--csms-port` (default 9100), `--host` for the engine (default 127.0.0.1; the CSMS stays on loopback) and `--api-token` (default `OCPP_MIMIC_API_TOKEN`) |

Options of `serve`:

| Option | Meaning |
| --- | --- |
| `--port`, `--host` | Where to listen (default 127.0.0.1:7300) |
| `--store <file>` | SQLite file that keeps stations across restarts |
| `--record-limit <n>` | Frames and log lines kept per station for the UI and API (0 keeps none). By default the stations share 200,000: 1000 each up to 200 stations, fewer each above that, so a large fleet's memory stays bounded |
| `--sessions-per-station <n>` | Sessions kept per station, with their frames (default 20) |
| `--personas <dir>` | Extra persona directory; repeatable |
| `--allow-csms <url>` | Also allow this CSMS address: its host, and its port and path if it names them ([which addresses are allowed](#which-csms-addresses-are-allowed)); repeatable |
| `--otlp-endpoint`, `--otlp-header` | Push metrics over OTLP |
| `--api-token <token>` | Require it on the API, `/metrics` and the events the Web UI listens to; the Web UI's own files stay public and the UI asks for the token (default: `OCPP_MIMIC_API_TOKEN`) |
| `--csms-api-token <token>` | The built-in CSMS's control API token, for remote starts (default: `OCPP_MIMIC_CSMS_API_TOKEN`) |
| `--max-frame <bytes>` | The largest OCPP frame a station accepts from its CSMS (default 1048576); a larger one closes the connection |
| `--cert-dir <dir>` | A directory the API may name a station's PEM files in, besides `test-pki:<file>`; repeatable |

`ocpp-mimic --help` prints every option of every command.

## 14. Troubleshooting

| Problem | Cause and fix |
| --- | --- |
| `SyntaxError: ... does not provide an export named 'parseArgs'` or other start-up errors | Node is too old. Use Node 24 (`fnm use`) |
| `CSMS address ... is not allowed` | Add `--allow-csms <url>` for that CSMS |
| `unknown persona ...` | Pass the persona's directory with `--personas` (the samples need `--personas scenarios/personas`) |
| A station stays Connecting | The CSMS is not listening at that URL, or it refused the subprotocol or the password. The message log and the engine's output say which |
| BootNotification Pending or Rejected | The CSMS does not know the station. Register its id in the CSMS, or use the built-in CSMS |
| Cards are Invalid | The CSMS does not know the idTag. The built-in CSMS rejects only ids starting with `UNKNOWN-` |
| A station disconnects with code 1009 | Its CSMS sent a frame over 1 MiB. Raise the limit with `serve --max-frame <bytes>` ([limits](#limits-on-what-ocpp-mimic-accepts)) |
| `too large: ... for this kind of file` | The file is over its [limit](#limits-on-what-ocpp-mimic-accepts): 8 MiB for scenarios, personas and other files you write, 256 MiB for logs. Split it |
| Requests answer 403: `Host ... is not an address of this machine` or `a request from ... is refused` | The server has no API token, so it takes requests that name it by address, and none from other web pages. Use `127.0.0.1` or `localhost`, or set a [token](#listening-beyond-this-machine-the-api-token) |
| Requests answer 401 | The engine or the CSMS has an API token. Send `Authorization: Bearer <token>`; in the Web UI, enter the token when it asks |
| Remote start answers 502 with "answered 401" | The built-in CSMS has an API token and the engine does not know it. Start the engine with `--csms-api-token` or `OCPP_MIMIC_CSMS_API_TOKEN` |
| Remote start answers 409 | The station's CSMS is not the built-in one. Start the session from your CSMS |
| `EADDRINUSE` | Another process uses the port. Pick another with `--port` |
| Charging takes too long to watch | Set the station's energy multiplier, e.g. 60 |
| Scenario fails with a schema violation | A frame broke the official JSON schema. Look at the frame in the report; set `checkSchemas: false` only if the test is about invalid frames |
| A scenario takes about 15 minutes, and its line says `host asleep` | The computer slept while the scenario waited; the time is part of the duration but not of any `within`. Keep it awake for long runs: `caffeinate -i ocpp-mimic run ...` on macOS, `systemd-inhibit ocpp-mimic run ...` on Linux |
| CitrineOS scenarios cannot connect | Start it with `docker compose -f tools/citrineos/docker-compose.yml up -d` and wait until the server is healthy; see `scenarios/citrineos/README.md` |

Questions and bug reports go to the repository's GitHub issues.
