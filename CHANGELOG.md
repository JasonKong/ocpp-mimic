# Changelog

Every user-visible change to ocpp-mimic is listed here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [semantic versioning](https://semver.org/) as the user guide's "Versions and compatibility" section describes.

## [Unreleased]

### Changed

- The 1.6 and 2.x firmware updates (UpdateFirmware and SignedUpdateFirmware) share one download, verify and install pipeline, and both versions share the delete rules of the certificate store. Nothing changes for a station or its CSMS; a fix to the pipeline is made once.

## [0.6.1] - 2026-12-10

### Added

- **ISO15118Ctrlr variables on 2.1 stations**: NotificationMaxDelay (default 30 s), ServiceRenegotiationSupport, SupportedProviders, MaxPriceElements and ProtocolSupported.
- **`ocpp-mimic calibrate` derives EV profiles**: from the transactions of a log with at least two `SoC` samples it works out each car's initial SoC, capacity (the energy delivered over the SoC change), maximum power and phases, groups the cars into at most four profiles (named like `ev-77kwh-3p`, each with its session count) and writes their shares as the usage model's `evs` weights. Before, the persona's `evs` were left as they were.

### Changed

- An ISO 15118-20 EV in scheduled control now waits for the CSMS's charging profile: after NotifyEVChargingNeeds is answered with Accepted or Processing, the station holds the EV back until a TxProfile for the transaction arrives, or ISO15118Ctrlr.NotificationMaxDelay has passed and it charges with the limits in force (K18.FR.03, .05, .08). The built-in CSMS sends that profile, at the EV's maximum power; a CSMS under test that answers Accepted and sends none now delays the charge by NotificationMaxDelay.
- 2.x stations of one persona share one set of Device Model definitions, and a Device Model value still at its standard default is no longer saved to `--store` (a value a persona set still is). On 1,000 stations of `load-ac-2.0.1` this lowered the heap floor from 141 MB to 109 MB and made the state database 45 % smaller. Existing saved states load as before.
- The load test's `memory.heapGrowth` threshold now compares the last 5 minutes with a window that starts once the number of charging connectors has stopped rising (less than 5 % change over the window), no earlier than minute 10, instead of always minutes 10 to 15, so a fleet still filling up no longer looks like a leak. The threshold result and the report (`engine.heapWindow`) say which window was used; if occupancy never settles in time, minutes 10 to 15 are used as before.

## [0.6.0] - 2026-11-30

Milestone M13: conformance. [docs/conformance.md](docs/conformance.md) measures how much of OCPP ocpp-mimic covers, by OCA's test cases for OCPP 2.0.1 (the five certification profiles it implements, as a station and against a CSMS), by use case for 2.1 and by operation for 1.6, and CI keeps it in step with the scenarios. New scenarios close most of the gaps, and the faults they found in the stations are fixed. `ocpp-mimic precert` rehearses OCA's CSMS test cases against any CSMS, through a driver for its API or with a person doing the CSMS's part. The security follow-ups from M12 are done: security profiles against CitrineOS, a Security panel in the Web UI, and stricter firmware and client certificate checks.

### Added

- **The CSMS pre-certification pack**: `ocpp-mimic precert [config]` rehearses OCA's `_CSMS` test cases of OCPP 2.0.1 Part 6 (Core, Local Authorization List Management, Smart Charging, Reservation) against a CSMS, with a 1.6 part by feature profile. A configuration (`precert.yaml`) names the CSMS, its security profile, the stations and idTokens it knows, and a driver that makes it send each command through its API; drivers for the built-in CSMS, CitrineOS and SteVe ship with it, and `--interactive` lets a person do the CSMS's part instead. The report groups the outcomes by certification profile and test case (`--report-dir`, `--junit`). `ocpp-mimic samples` copies the pack, and CI runs it against the built-in CSMS and CitrineOS, and its 1.6 part against SteVe.
- **The `csmsAction` scenario step**: the CSMS under test must send this CALL, through a driver or an operator. A driver is a YAML file mapping each CSMS action to HTTP requests, with templates that also take paths (`{{payload.evseId}}`, `{{list[*].idTag}}`, `{{x?}}` for an optional value). An `http` step's `expect.status` may list several statuses.
- **The built-in CSMS knows idTokens**: `idTokens` in its options gives tokens a status and a group for Authorize, StartTransaction and TransactionEvent.
- **Security profiles against CitrineOS**: the CitrineOS test stack serves security profiles 1 to 3 with the committed test PKI (`tools/citrineos/websocket-servers.json`), and `scenarios/citrineos/security-profiles.yaml` follows TC_A_01, A_03, A_04, A_07 to A_10 and A_19 for a CSMS against it. `tools/citrineos/register.sh --station <id>` adds the stations CitrineOS must know.
- **A refuse-password switch** (`refusePassword` in `setBehaviour`, the API and the Web UI's failures): a new password (1.6 AuthorizationKey, 2.x BasicAuthPassword) is Rejected.
- **A Security panel in the Web UI's station view**: the Security Profile, installed certificates, the last connection error and the latest security events, and a form to raise one. Station snapshots carry `securityProfile`.
- **Persona firmware switches**: `firmware.strictWhitepaper: true` makes a 1.6 station follow the Security Whitepaper's firmware rules to the letter (the plain UpdateFirmware gets NotSupported, and connectors not in use show Unavailable while an update waits for transactions); `firmware.unsigned: refuse` makes a 2.x station refuse an unsigned UpdateFirmware. Personas `firmware-strict-1.6` and `firmware-signed-only-2.0.1` in `scenarios/personas` use them.
- **Client certificates that belong to the CSO and the station**: `ocpp-mimic csms --cso-name <name>` and `--station-id-in-cn` (in scenarios, `csmsOptions.tls.csoName` and `stationIdInCommonName`) make the built-in CSMS refuse a client certificate whose subject O does not contain the CSO name, or whose CN does not contain the station id.
- **Conformance matrices**: [docs/conformance.md](docs/conformance.md) lists, for OCPP 2.0.1, every Part 6 test case of the five certification profiles ocpp-mimic implements, for a charging station and for a CSMS; for 2.1, whose test cases OCA has not published, the use cases of every functional block; for 1.6, the operations of every feature profile, against the built-in CSMS and against SteVe. Each entry names the scenarios that cover it or says why none does, and CI checks the matrices against the scenarios.
- **Scenarios for the rest of the matrices**: 453 of 495 OCPP 2.0.1 directions, 164 of 256 2.1 use case sides and 76 of 78 1.6 operations are covered, and every other entry says why. New scenarios cover smart charging, meter values, firmware, certificates, authorization, transactions, provisioning and reservations against the built-in CSMS; more of the CSMS side against CitrineOS (`scenarios/citrineos/coverage.yaml`); the 2.0.1 scenarios on 2.1 stations, against the built-in CSMS and through CitrineOS's 2.1 API (`ocpp21-carried.yaml`); and the SteVe scenarios now check every command at the charge point.
- **Reconnecting with RetryBackOff**: a 2.x station has OCPPCommCtrlr.RetryBackOffWaitMinimum, RetryBackOffRandomRange and RetryBackOffRepeatTimes, required by OCPP-J, and reconnects after a connection loss with them: the minimum, doubled after each failed attempt up to the repeat count, plus a random part (defaults 1 s, 1 s and 6). An engine `backoff` option still takes precedence.
- **Scenario steps** `dataTransfer` (the station sends a DataTransfer) and `csmsDisconnect` (the built-in CSMS closes the station's WebSocket).
- **LocalAuthListCtrlr.DisablePostAuthorize**: true makes a 2.x station refuse a listed idToken that is not Accepted without asking the CSMS (C14.FR.03).
- Persona `firmware-install-fails-2.0.1`, and two test certificates: `ca-renewed.crt` (the test CA re-issued) and `sub-ca.crt` (a CA the test CA signed).

### Changed

- While a 2.x firmware installation waits for transactions to end, the station reports InstallScheduled and makes its free EVSEs Unavailable, unless `ChargingStation.AllowNewSessionsPendingFirmwareUpdate`, a new variable, is true. They come back after the reboot, or as soon as the update fails.
- After a certificate renewal on Security Profile 3, a station whose reconnect fails keeps trying the old and the renewed client certificate in turn, with the transport's back-off, until one connects, and discards the other then. Before, it went back to the old one after one failure.
- With AdditionalRootCertificateCheck, the CSMS root a new one replaced stays installed as a fallback (GetInstalledCertificateIds lists it). The station connects with the new root, uses the old one only when the new one fails, and removes the old one once the new one has verified the CSMS (M05.FR.12 to .14). Moving to another network profile, it tries the new root alone there and the old one back on the previous profile (M05.FR.15, .16). 1.6 stations do the same; before, both kept the old root outside the store and trusted both at once until any connection worked.
- A 2.x station's unanswered CALL fails after OCPPCommCtrlr.MessageTimeout instead of a fixed 30 s (the variable's default).
- The regression scenario for a wrong Basic Auth password is named for `TC_A_03_CSMS`, the test case it follows (Part 6 has no `TC_A_03_CS`), and the reservation scenario no longer names `TC_H_05`, which has no Part 6 test case. The same goes for the 2.1 scenarios.

### Fixed

- An `expect` with `answer` paired a CSMS CALL with the first answer of the same message id, which a CSMS may use again on a new connection (the built-in CSMS does); it now takes the first answer after the CALL.
- The built-in CSMS answers a DataTransfer with UnknownVendorId instead of Accepted: it implements no vendor's extensions (P02.FR.06).
- A 2.x station reboots for a firmware update only once the CSMS has answered its InstallRebooting notification (or MessageTimeout has passed), so the CSMS hears it before the connection goes.
- Clock-aligned meter values of a 2.x station: an idle EVSE reports in MeterValues whenever AlignedDataCtrlr.Interval is set (J01.FR.14), and AlignedDataCtrlr.SendDuringIdle true stops clock-aligned values while any transaction runs (J01.FR.20). Before, SendDuringIdle turned the idle values on and did nothing during transactions.
- A 2.x station whose boot the CSMS Rejected answers the CSMS's calls with CALLERROR SecurityError (B03.FR.08).
- A 2.x station accepted any BasicAuthPassword up to 40 characters; it now takes only a passwordString of 16 to 40 characters (A00.FR.205).
- With StopTxOnInvalidId false, the energy stop at MaxEnergyOnInvalidId is reported with triggerReason ChargingStateChanged and SuspendedEVSE (E05.FR.02), not EnergyLimitReached.
- The CitrineOS scenario named for TC_P_02_CSMS (DataTransfer to the CSMS) had CitrineOS send the DataTransfer; the station now sends it.
- A 2.x station that accepted a new BasicAuthPassword on security profile 1 or 2 kept its connection and used the password only next time. It now disconnects and connects again with it, as OCPP's A01 describes. The built-in CSMS, like a real one, takes a BasicAuthPassword the station accepted as its new password (it already did so for 1.6 AuthorizationKey).

## [0.5.0] - 2026-11-29

Milestone M12: security and robustness. A threat model for every entry point, limits on what ocpp-mimic accepts, fuzzing, pinned CI with CodeQL, Dependabot and Scorecard, web pages kept out of servers without a token, and `ocpp-mimic adversarial`, a pack of stations that misbehave on purpose to test what a CSMS does with them. From this version each GitHub Release carries an attestation for its package.

### Added

- **An attestation for the release's package**: each GitHub Release attests `ocpp-mimic-<version>.tgz` and attaches its sigstore bundle. SECURITY.md says how to verify the npm package, the release's package and the Docker image, and links to private vulnerability reporting.
- **`ocpp-mimic adversarial`**: the adversarial pack, 19 cases of stations that misbehave on purpose (another station's id, two connections with one id, someone else's transaction, impossible readings, replays, downgrades, oversized and malformed frames, injection probes with a marker, floods and slow clients), judged pass, fail, observed or skipped, with Markdown, JSON and JUnit reports. Only for addresses `--allow-csms` admits; the load cases keep to fixed caps. Without `--csms` it tests a built-in CSMS, which CI does on every version.
- **`serve --cert-dir <dir>`**: a directory the API may name a station's PEM files in, besides `test-pki:<file>`.
- **`--max-frame <bytes>`** for `serve` and `csms`: the largest OCPP frame a station accepts from its CSMS, or the built-in CSMS from a station.
- **The Demo page's tariff**: with **Take payments**, **Edit the tariff** opens the session view's tariff form (currency, session fee, per kWh with an off-peak price, per charging minute, idle fee, one tax, minimum and maximum), and **Free under** sets the energy below which a session is not charged. The CSMS prices the site's payments with them from the next build, and the site manager shows the tariff it prices with. The setup remembers the tariff.

### Changed

- **Web pages are kept out of servers without a token**: the engine's API, `/metrics`, events and the built-in CSMS's control API refuse (403) a Host that is not an address of this machine (DNS rebinding) and requests from other origins. Tools that send no Origin are not affected; set a token to reach a server by name. The Web UI is served with a Content-Security-Policy and other headers that keep it from being framed.
- **What the API may point the engine at**: a station's PEM files are `test-pki:<file>` or files under `--cert-dir`, and a usage model's `remoteStart` url set through the API is on this machine or a host `--allow-csms` admits. The `--store` file is created readable by its owner only.
- **Limits on what ocpp-mimic accepts**: OCPP frames up to 1 MiB (it was the ws library's 100 MiB; a larger one closes the connection with 1009), frames nested up to 64 levels (a deeper CALL gets FormationViolation), files you write up to 8 MiB and logs up to 256 MiB, with a clear error. The engine's events take 64 KiB from a client.

### Fixed

- A CSMS could stall a 1.6 station with an UpdateFirmware location made of a long run of digits, which the version parser's regular expression took quadratic time over; templates with `{{` and many spaces and long runs of `/` in URLs did the same. Found by CodeQL, with a file read that could change between its size check and the read, and the API's 500 answer carrying the text of whatever was thrown.
- The built-in CSMS refuses a request that breaks its schema (a field too long or of the wrong type) and a frame nested too deep with a CALLERROR, as OCPP-J asks, instead of answering it or saying nothing; keeps one connection per station id, closing the older one; and compares Basic Auth passwords in constant time. The adversarial pack found the first two.
- The usage model sent the built-in CSMS's control token to any server on this machine that was the station's CSMS; it now checks that the server is the built-in CSMS first, as the API's remote start does.
- An invalid WebSocket frame no longer stops the built-in CSMS (from a station, with no password needed) or the engine (from an events client): it closes that connection.
- A 2.1 tariff's maxCost holds for every part of the price: a session fee (or reservation fee) above it no longer takes the total past it, and parts that add up to a cent more once each is rounded are reported at maxCost. minCost is decided on the total the report shows. This applies to the station's own cost, the reference price and the built-in CSMS's payments.
- The check of every frame against OCA's schemas no longer reports values such as a limit of 0.3 as not a multiple of 0.1.
- A malformed request no longer stops the engine or the built-in CSMS: a request target that cannot be parsed (`GET http://[`), or a path that is not valid percent-encoding (`GET /%`, `/ocpp/%ZZ`), now gets 400, and a handler that fails answers 500. Before, one such request from anyone who could reach the port ended the process, even with an API token.
- `ocpp-mimic import` masks 2.0.1 and 2.1 logs too: idTokens (with group and additional tokens, so eMAIDs) get the same pseudonyms as 1.6 idTags, and BasicAuthPassword and other password variables, network profile and APN passwords and keys become `***`. Before, they were kept as they were. An explicit `--mask` now masks a log whose header says it is already masked.
- `--allow-csms` compares the address a station connects to: the scheme and host, the port when the entry names one, and the path when it has one. Before, it compared text, so user info in front of the host (`ws://localhost:80@other.example`) passed the default list and the station connected to `other.example`; this also applied to the addresses a CSMS sends in SetNetworkProfile. An entry with user info is now refused.

## [0.4.2] - 2026-11-29

The first version on the npm registry: `npm install --global ocpp-mimic`. The simulator is the same as 0.4.0.

### Fixed

- The release workflow's npm job, which failed before publishing 0.4.1: it set up Node.js with a pnpm cache but no pnpm. CI now checks the workflows for that.

## [0.4.1] - 2026-11-29

Meant to be the first version on the npm registry, but its npm job failed before publishing, so 0.4.1 is on its GitHub Release only (0.4.2 is the first on npm). The simulator is the same as 0.4.0.

### Changed

- **On npm**: the release workflow publishes the npm package to the [npm registry](https://www.npmjs.com/package/ocpp-mimic) with provenance, which links it to the workflow run that built it. Versions up to 0.4.1 stay on their GitHub Releases.

## [0.4.0] - 2026-11-28

Milestone M11: hardening. One clock for an EV's departure, one price for 2.1 tariffs, station payments that survive going offline and restarts, replays that boot first, a tag filter and bulk actions in the Web UI, remote starts in load plans, a record budget for `serve`, and station failures for CSMS tests. The [design](https://github.com/JasonKong/ocpp-mimic/blob/main/docs/design.md#m11-hardening) describes them.

### Added

- **Station failures for CSMS tests**: behaviour switches `failUnlock`, `failCertificates`, `refuseLogs`, `failNetworkProfile` and `failLock` (a cable that cannot be locked, G05), and the persona's `firmware.installVerification: fail`; in scenarios, the API and the Web UI. The CitrineOS suite gains TC_B_44, TC_G_20, TC_L_08, TC_M_05, TC_M_21 and TC_N_34.
- **Remote starts in the usage model**: `remoteShare` drivers plug in and wait for a remote start from the built-in CSMS or your system under test (`remoteStart`), and leave after `remoteWait`, counted as turned away.
- **Web UI**: a tag filter in the station list, and Start, Stop, Offline, Online and Delete for the stations in view (Delete asks first, naming how many).
- **RoamingEvseId** (2.1): each EVSE's `WebPaymentsCtrlr` has one, filled into a payment URL's `{roamingevseid}` (C25.FR.53).
- **Every 2.1 tariff condition in the reference tariff**: several prices on every part, with time of day, weekday, dates, EVSE kind, energy, current, power and duration conditions (payment brand and recognition on the fixed fee), and `taxRates` on minCost and maxCost.

### Changed

- **A record budget for `serve`**: without `--record-limit`, the stations share 200,000 frames and log lines (1000 each up to 200 stations), so a large fleet keeps fewer per station instead of growing without bound.
- **Replays boot first** when a log starts mid-session: `ocpp-mimic replay` and the `replay` step send the log's own BootNotification, else the persona's, before the first other message (`--boot` / `boot`: `auto` by default, `always` or `never` for the old behaviour).
- **One price for 2.1 tariffs**: the reference price replays a session through the cost meter a 2.1 station prices with, so the two agree to the cent. As on a station, minCost applies once the session has ended and is taxed by its own rates, and maxCost keeps the taxes accrued before it is reached. Energy between two readings counts only while the EV charges, and an energy item names every reading it came from. The built-in CSMS's payments and running costs use the same price. The Web UI's tariff form is offered only for tariffs it can show.
- Under an energy multiplier, an EV's `departureMinutes` counts simulated minutes, like the rest of the EV model: the departure time in NotifyEVChargingNeeds comes that many times sooner on the wall clock, and the session's estimate compares it with the ETA on the wall clock. Before, the panel could show an ETA well before the departure and still say the target would not be reached.

### Fixed

- A 2.1 station's NotifySettlement queues while offline and across a restart instead of being lost; a terminal with its own cost settles at once, queued after the transaction's end.
- A 2.1 transaction resumed after a restart keeps its cost and settles the whole session, not only the part before the restart.

## [0.3.0] - 2026-11-28

Milestone M10: payments in the built-in CSMS, a simulated payment provider that holds on the driver's test card, prices each session with its idle fee and captures the price, also on the Demo page. The [design](https://github.com/JasonKong/ocpp-mimic/blob/main/docs/design.md#m10-payments) describes it.

### Added

- **Payments** in the built-in CSMS: a simulated payment provider for a site's stations. It holds an amount on the driver's test card before a session starts, where a payment CSMS would (when answering Authorize, before an app's remote start, when the QR code's page is paid), so a declined card does not start; it prices the session as it runs (with an idle grace period), and captures, releases or fails the payment at the end. When the price outgrows the hold it re-charges the whole price (`recharge`, the default), raises the hold (`increment`) or stops the session at the hold (`stop`). Free vend and valet sessions (the station's auto-start token, or a site-billed account) are not charged, and the 2.1 payment terminal's hold and settlement are shown as the station's. `PUT`, `GET` and `DELETE /api/sites/<id>/payments` and `PUT /api/accounts/<idToken>` on its control API and on the engine. With the same tariff, each captured amount equals the engine's reference price.
- **Demo page payments**: **Take payments** in the setup (hold, what happens past the hold, idle grace); each bay shows its payment, price against the hold and idle fee, with a menu for the driver's test card outcome; the site manager shows revenue, the money held, the payments and the payment events.

### Fixed

- A 1.6 status sent just before StartTransaction (such as Charging) now counts for the session when only the frames are seen, as by a CSMS, instead of the time being counted as idle.

## [0.2.0] - 2026-11-28

Milestone M9: a demo of a charging site, more ways to start a session, chargers that share a supply, and site load management in the built-in CSMS. The [design](https://github.com/JasonKong/ocpp-mimic/blob/main/docs/design.md#m9-demo) describes them.

### Added

- **Demo page** in the Web UI (`#/demo`): set up a charging site (its OCPP version, how sessions start and its single and dual charge points), then plug cars in and out, start them together and watch them fill up while the OCPP messages fly between the stations and the CSMS. A site manager panel adds up power, energy and the cars charging or full; with a site capacity it shows the limit (changeable live), power over time against it, each connector's limit and the limits the CSMS sent.
- **`ocpp-mimic demo`** starts the built-in CSMS and the engine for the Demo page in one process; `--host` and `--api-token` run it in a container. The image and package smoke tests run it.
- **Ways to start a session**: free vending on 1.6 with ocpp-mimic's vendor keys `FreeVendEnabled` and `FreeVendIdTag` (plugging in starts, without a card); the built-in CSMS's auto start for valet stations (a session on every plug-in) and remote stop, as `auto-start` and `remote-stop` in its control API and `POST /api/stations/<id>/auto-start` and `POST .../connectors/<n>/remote-stop` on the engine. On the Demo page: free vend, RFID card, app, valet, the bank card at the charge point and the QR code (2.1), and Autocharge.
- **Autocharge**: an EV profile's `evccid` (its MAC address) and the station switch `autocharge`, which identifies the EV by it on plug-in (idTag on 1.6, MacAddress on 2.0.1, EVCCID on 2.1).
- **Web payments through the engine**: `POST /api/stations/<id>/web-payment` relays the payment page behind a 2.1 station's QR code to the built-in CSMS.
- **Site load management** in the built-in CSMS: a site's capacity is shared between its sessions with smart charging (equal shares, what a car does not take passed on, at least 6 A each; full cars, then the latest, wait at 0 when that does not fit), as TxProfiles in W. `PUT`, `GET` and `DELETE /api/sites/<id>` on its control API and on the engine.
- **Shared supply**: a persona's `power.stationW` is one supply the connectors share, as on a dual charger: equal shares, and what a car does not take goes to the others.
- **Personas**: `generic-dual-1.6`, `generic-dual-2.0.1` and `generic-dual-2.1`, the generic personas with two 7.36 kW ports sharing 11.04 kW; `generic-2.1` (and so `generic-dual-2.1`) has the payment terminal and the dynamic QR code (`Payment`, `WebPayments`).
- **API**: `GET /api/personas` reports each persona's `power`.

### Changed

- A 2.x station with `AuthCtrlr.Enabled` false starts a transaction when an EV is plugged in, with an empty `NoAuthorization` token, instead of waiting for a card.
- A 1.6 transaction whose charging limit is 0 shows SuspendedEVSE until the limit rises, as 2.x already did; on 2.x a station-wide limit of 0 does too.
- A ChargePointMaxProfile (1.6) or ChargingStationMaxProfile (2.x) is shared between the charging connectors by demand instead of split equally, so a full or tapering car's share goes to the others; a limit in amperes is taken as three-phase at 230 V.

## [0.1.0] - 2026-11-17

The first release, 0.1.0. It collects milestones M1 to M8 of the [design](https://github.com/JasonKong/ocpp-mimic/blob/main/docs/design.md).

### Added

- **OCPP 1.6J charge points** (M1, M3): every feature profile (Core, Firmware Management, Local Auth List Management, Reservation, Smart Charging, Remote Trigger) and the Security Whitepaper (security profiles 1 to 3, certificates, signed firmware, security events and logs). Multiple connectors, an offline queue, reconnects and spec-compliant CALLERRORs.
- **Personas**: YAML descriptions of a charge point model (boot fields, connectors, power, features, configuration, timing, EV profiles, faults) with `extends`; `generic-1.6`, `generic-2.0.1` and `generic-2.1` built in, and samples in `scenarios/personas/`.
- **EV model**: battery capacity, SoC, charging curve with taper, phases, and an energy multiplier to charge faster than real time.
- **Web UI and engine HTTP API** (M1, M6): create and drive stations, inject faults, browse the Device Model, read the message log, follow charging sessions with their start timeline, energy, vehicle data, costs and a reference price.
- **Scenarios** (M2): YAML tests with station actions, expectations, built-in CSMS steps and HTTP calls, run by `ocpp-mimic run` with a JUnit report.
- **Built-in test CSMS** (M2, M4, M6, M7): in scenarios, or on its own with `ocpp-mimic csms`, with TLS, Basic Auth, answer delays, a reference tariff and a control API.
- **Fault injection** (M3): network, protocol, device and power faults from the Web UI, the API and scenarios.
- **Scale** (M4): bulk station templates, a usage model for stations that charge on their own, `ocpp-mimic load` with thresholds and reports, Prometheus and OpenTelemetry metrics, and `pnpm bench`. 1,000 stations run for an hour on a 2-vCPU machine.
- **Logs** (M4): a JSONL log format, `ocpp-mimic import` with masking, `ocpp-mimic replay` and `ocpp-mimic calibrate`.
- **OCPP 2.0.1** (M5): the Device Model, TransactionEvent, Core, Advanced Security, Local Authorization List, Smart Charging and Reservation, checked against CitrineOS.
- **Charging sessions** (M6): sessions with their start source, timeline, estimates against the EV's truth, vehicle data by OCPP version, and a reference price.
- **OCPP 2.1** (M7): tariffs and the station's own cost, payment terminals and web payments, transaction limits and resuming, priority and dynamic charging, ISO 15118-20 vehicle data and a virtual display.
- **User guide** in English and Chinese (`docs/guide.md`, `docs/guide.zh-CN.md`).
- **License**: the Business Source License 1.1, with third-party notices, `CONTRIBUTING.md` and `SECURITY.md`.
- **API token** (`--api-token`, `OCPP_MIMIC_API_TOKEN`) for the engine's API, `/metrics`, the events WebSocket and the Web UI, and for the built-in CSMS's control API (`csms --api-token`; `serve --csms-api-token` for remote starts through it). A server that listens beyond loopback without a token warns at start.
- **npm package** `ocpp-mimic`: one install with the CLI, the Web UI, the built-in personas, the OCA schemas, the test PKI and the samples; `ocpp-mimic samples <dir>` copies the samples to edit; the command names the Node.js version it needs on an older one.
- **Docker image** `ghcr.io/jasonkong/ocpp-mimic` for linux/amd64 and linux/arm64, running `serve` by default with its store in `/data`, and `docs/examples/docker-compose.yml` with the engine and the built-in CSMS.
- **User guide checks**: every YAML and JSON example in both guides is validated, and every option they name must exist for its command. The install section starts from a release.
- **Versions**: version 0.1.0 in `--version`, both `/api/health` answers and OTLP's `service.version`; this changelog.

### Fixed

- Scenario waits (`within`, timeouts) count only the time the computer is awake, and a scenario reports how long the host slept (`host asleep`), instead of failing after a laptop sleep or taking an unexplained 15 minutes (#264).
