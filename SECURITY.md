# Security

## Reporting a vulnerability

Please do not report security problems in public issues. Use GitHub's private vulnerability reporting instead: [report a vulnerability](https://github.com/JasonKong/ocpp-mimic/security/advisories/new), or choose **Report a vulnerability** on the repository's **Security** tab. You will get an answer within a week.

Please include the version (`ocpp-mimic --version`), how to reproduce the problem, and what an attacker could do with it.

## What to expect from ocpp-mimic

ocpp-mimic is a test tool. Keep these defaults in mind when you run it:

- The engine (`serve`) and the built-in CSMS (`csms`) listen on 127.0.0.1 unless `--host` says otherwise. Their HTTP APIs control every station and accept no credentials unless an API token is set. Do not expose them on a network you do not trust.
- Stations connect only to CSMS addresses on this machine unless `--allow-csms` allows others. Only test a CSMS you operate or have permission to test.
- The test PKI in `packages/engine/test-pki/` is public and for tests only. Never use its keys or certificates for anything else.
- Logs can contain identifiers from the stations and CSMSs they come from. `ocpp-mimic import` masks them by default for mapped input (`--mask` for others); keep unmasked logs out of shared places.
- A `--store` file, log directories and session exports hold what went over the wire and what the stations need after a restart, including the passwords and keys a CSMS sent. Treat them as secrets.

[docs/threat-model.md](docs/threat-model.md) goes through every entry point, what could go wrong there, and what stops it.

## Verifying a release

Every release is built by [`release.yml`](.github/workflows/release.yml) from its tag, and each of its forms can be checked against that build:

- **npm**: each version carries npm provenance, shown on [npmjs.com](https://www.npmjs.com/package/ocpp-mimic). In a project that installs ocpp-mimic, `npm audit signatures` checks it.
- **The GitHub Release's package** (from 0.5.0): `gh attestation verify ocpp-mimic-0.5.0.tgz --repo JasonKong/ocpp-mimic`. The attestation's sigstore bundle, `ocpp-mimic-0.5.0.tgz.sigstore.json`, is attached next to it, for `--bundle` when you verify offline.
- **The Docker image**: `gh attestation verify oci://ghcr.io/jasonkong/ocpp-mimic:0.5.0 --repo JasonKong/ocpp-mimic`. The image also carries its build provenance and an SBOM.

## Supported versions

Security fixes go into the latest release.
