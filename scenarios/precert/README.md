# Pre-certification pack

A rehearsal for OCA certification of a CSMS: ocpp-mimic plays the charging stations and follows the `_CSMS` test cases of OCPP 2.0.1 Part 6, for the certification profiles it implements, with its own scenarios. It is not certification, and OCA's own test tool decides that; it shows early where a CSMS would fail.

```bash
ocpp-mimic precert                      # the 2.0.1 part against the built-in CSMS
ocpp-mimic precert my-precert.yaml      # against your CSMS
ocpp-mimic precert my-precert.yaml --interactive --case TC_B_20
```

## What is here

| Path                               | What                                                                                                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `2.0.1/`                           | The test cases, one file per certification profile: `core.yaml`, `local-auth-list.yaml`, `smart-charging.yaml`, `reservation.yaml`. A scenario's name starts with the test case ids it follows. |
| `1.6/`                             | The 1.6 part, by feature profile. OCA's 1.6 test cases are not public, so these follow the operations of each profile.                                                                          |
| `drivers/`                         | How ocpp-mimic makes a CSMS send a command: `builtin.yaml`, `citrineos.yaml` and `steve.yaml`.                                                                                                  |
| `personas/`                        | The stations the pack uses.                                                                                                                                                                     |
| `builtin.yaml`, `builtin-1.6.yaml` | Configurations for the built-in CSMS. Start your own from one of them.                                                                                                                          |
| `citrineos.yaml`, `steve.yaml`     | The configurations the project's CI uses against CitrineOS and SteVe.                                                                                                                           |

## The configuration

`precert.yaml` says which CSMS, which part (`ocpp: 2.0.1` or `1.6`), how to reach it, and what it knows:

- `csms`: `builtin`, or the CSMS's `ws://` or `wss://` address. Only a CSMS you run or may test.
- `driver`: `builtin`, `citrineos`, `steve` or a driver file of your own. Leave it out and pass `--interactive` to do the CSMS's part yourself.
- `vars`: values the driver uses, such as the address of the CSMS's API.
- `stations`: two charging station ids the CSMS knows. `stationsPerScenario: true` gives each scenario its own, `<id>-<n>`, for a CSMS that takes any station id; then none finds what an earlier scenario left in the CSMS.
- `security`: the security profile (0 to 3) with `password` (1 and 2), `ca` (2 and 3), and `cert` and `key` (3).
- `idTokens`: tokens the CSMS accepts (`valid`; each scenario takes the next ones), one it has `blocked`, one `expired`, one it does not know (`unknown`), a `group` (its idToken, two members and a blocked one) and a Master Pass group with a token in it. The 1.6 part needs only `valid` ones.

## Drivers

A scenario says what the CSMS must do with a `csmsAction` step, such as `csmsAction: { action: Reset, payload: { type: Immediate } }`, and then expects the CALL at the station. A driver turns that into HTTP requests on the CSMS's API, written like the scenario `http` step:

```yaml
driver: My CSMS
vars: { api: http://localhost:9000 }
login: # optional, once per scenario; its `save` values are variables afterwards
  - { method: POST, url: '{{api}}/login', json: { user: test }, save: { token: $.json.token } }
headers: { authorization: 'Bearer {{token}}' }
actions:
  Reset:
    method: POST
    url: '{{api}}/stations/{{station}}/reset'
    json: { type: '{{payload.type}}' }
  '*': # any other action
    method: POST
    url: '{{api}}/stations/{{station}}/commands/{{action}}'
    json: '{{payload}}'
```

Templates take `station`, `action`, `ocpp`, `payload` and the configuration's `vars`, with paths into them: `{{payload.evseId}}`, `{{payload.list[*].idTag}}` for a field of every item, and a trailing `?` for a value that may be missing (the key is then left out).

## Interactive

With `--interactive` no driver is needed: for each command, ocpp-mimic prints what to make the CSMS do ("Make the CSMS send Reset to CS-1: {"type":"Immediate"}") and waits up to five minutes for the CALL.

## The report

Each run prints a line per scenario and a summary per certification profile. `--report-dir` writes `precert.md` (per profile, each test case with its outcome, and what failed) and `precert.json`; `--junit` writes a JUnit report with a suite per profile.
