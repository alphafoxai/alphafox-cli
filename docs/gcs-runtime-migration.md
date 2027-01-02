# Runtime discovery migration

New CLI releases discover the protocol-1 runtime through the environment's Engine API and download the same nine files from GCS / Cloud CDN. SHA256 runtime verification and the existing content cache remain enabled. `--profile staging` selects staging; production selects production. A local profile requires an explicit manifest URL or local runtime build.

`ALPHAFOX_BACKTEST_WASM_MANIFEST_URL` remains an explicit override. Discovery errors are reported; no automatic switch to the old Blob URL occurs.

Historical packages keep their original Blob endpoint and frozen compatible files. The support end date is not yet defined; do not delete them based on a short period of low traffic. Upgrade with `npm install -g @alphafox/cli` after the new release has been published. A PR is not an npm release.

## Native program (2027-01-01)

The manifest of a release also lists a native program per platform (`native.programs["<process.platform>-<process.arch>"]` with `url`, `downloadBytes`, `sha256`, `bytes`). The CLI prefers it over the WASM files of the same release, because it returns the same bytes several times faster.

- [`runtime.ts`](../src/engine-backtest/runtime.ts) chooses: `ALPHAFOX_BACKTEST_PROGRAM` (its failure is an error), then WASM when `ALPHAFOX_BACKTEST_RUNTIME=wasm` or a local WASM source is set, then the program of the release, then the WASM files of the release. The last step is reported in `notes`.
- [`native-program.ts`](../src/engine-backtest/native-program.ts) downloads the packed program once into `native/<sha256>/` of the runtime cache and compares the full SHA-256 before every start. A file that differs never runs.
- [`native-client.ts`](../src/engine-backtest/native-client.ts) talks to it over standard input and output and starts it without environment variables. One program serves all parallel runs of a sweep on one copy of the candles.

## Checks and use without a connection (2027-01-02)

- **Digests.** When the manifest has `sha256` (one full SHA-256 per file), every WASM file is checked against its own digest, in the cache too. Older releases only have `hash`, which still covers all nine files together.
- **Hosts.** Files must come from `*.alphafox.app`. A manifest that names another host is refused with `runtime_host_refused`. `ALPHAFOX_BACKTEST_WASM_MANIFEST_URL` lifts this, because its user chooses the service.
- **Downloads.** [`download.ts`](../src/engine-backtest/download.ts) refuses redirects, stops after 30 seconds without data, and stops when a program is larger than the manifest says.
- **No connection.** The last manifest is kept in the runtime cache as `manifest-<id>.json`. It is used when the service does not answer within 10 seconds or returns an error, and `notes` gives its date. Without a saved manifest the command fails with `runtime_manifest_unavailable`.
- **Old versions.** After an installation the two newest releases and programs stay; older ones are removed.

## Current source reading (2026-10-13)

This section is a reading of `alphafox-cli` at `ef5086d7a`.
It does not change the GCS / CDN promises above.
Archive conversion source: [`apps/cli/docs/subsystems/engine-backtest-runtime-discovery.md`](https://github.com/alphafoxai/alphafox-monorepo/blob/b4e9454de2e196dac80a9a89f94a22bf98e03f5f/apps/cli/docs/subsystems/engine-backtest-runtime-discovery.md).
The archive’s monorepo `apps/engine` sibling preference is not current and is not restored.

Local package resolution in [`resolve-packages.ts`](../src/engine-backtest/resolve-packages.ts) is:

1. `ALPHAFOX_BACKTEST_WASM_DIR` if set; an invalid explicit directory fails.
2. `ALPHAFOX_ENGINE_ROOT` plus `npm/<package>` if set; an invalid root fails.
3. Only when `ALPHAFOX_USE_LOCAL_BACKTEST=1`, the independent-repo sibling `../alphafox-engine/npm/<package>` from the CLI root.

There is no silent fallback from a failed explicit local source to remote discovery, and no `apps/engine` path.

Without an explicit local source, [`resolveBacktestWasmManifestUrl`](../src/engine-backtest/fetch-runtime.ts) uses `ALPHAFOX_BACKTEST_WASM_MANIFEST_URL`, else staging `https://staging-api.alphafox.app/control-plane/v1/backtest/runtime-manifest`, else production `https://api.alphafox.app/control-plane/v1/backtest/runtime-manifest`.
A local profile without an override throws `runtime_manifest_unconfigured`.

Manifest and asset downloads use `fetch` with `cache: "no-cache"` and no `Authorization` header.
That path is not the product OAuth client.
Web’s runtime consumer is a different implementation; a CLI guarantee is not a Web guarantee.

Protocol must be `1`.
The fingerprint `hash` is the first 16 lowercase hex characters of SHA-256 over nine files in a fixed order.
It is not a per-file digest, a signature, or an OAuth token.

This reading did not download a manifest or execute WASM.
