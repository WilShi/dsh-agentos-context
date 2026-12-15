# Cross-platform build and evidence harness

This directory is additive: it does not replace the repository builder, final ReleaseSigner, or CI.

## Targets and isolation

Canonical targets are `darwin-arm64`, `darwin-x64`, `win32-x64`, and `win32-arm64`. Each writes only to `<out>/<target>/`. The pinned toolchains are Node 22.22.3 / ABI 127 and Electron 37.2.0 / ABI 136. Native dependencies must be installed or rebuilt in the target's own directory. A non-native target returns **Pending** and has no `artifacts/` directory; the host payload is never copied to it.

`sqlite-vec` uses its upstream optional platform package where one exists. Its `win32-arm64` capability is disabled because sqlite-vec 0.1.9 publishes no such package. `onnxruntime-node` is optional and requires a target load probe before inclusion. `@melandlabs/opencontext` remains an excluded optional peer.

## Commands

```sh
# Current host only; LocalRelease cannot sync and is checked by the packaged smoke probe.
node scripts/cross-platform/build.mjs --target darwin-arm64 --device-id synthetic-darwin-arm64 --device-generation 1

# Explicit matrix report: non-native targets produce Pending evidence, never artifacts.
node scripts/cross-platform/build.mjs --target all --release-kind DevelopmentRelease

# Validate an archive/directory and aggregate all four evidence files.
node scripts/cross-platform/verify.mjs --target darwin-arm64 --archive artifacts/cross-platform/darwin-arm64/artifacts/agentos-context-darwin-arm64.zip
node scripts/cross-platform/release-cli.mjs artifacts/cross-platform

# Real transactional install/upgrade/recovery against a validated archive.
node scripts/cross-platform/lifecycle-cli.mjs self-test --target darwin-arm64 --install-root /tmp/agentos-lifecycle --archive /path/to/artifact.zip
```

The output contains lockfile/environment/source digests, a pre-sign payload inventory and SHA-256, final ZIP SHA-256, native command evidence, install/upgrade/recovery evidence, and `release-manifest-input.json`. ZIP entries have sorted names, normalized modes, and fixed timestamps. Set `SOURCE_DATE_EPOCH` to the source revision timestamp in CI; local default is 0. Absolute build paths and credentials are not ReleaseManifest inputs.

## Vendor boundary

`vendor.mjs` implements configurable vendor execution, not simulated signatures:

- macOS: `codesign` + strict verify, `xcrun notarytool submit --wait`, `xcrun stapler staple` + validate. Requires `AGENTOS_MACOS_SIGN_IDENTITY` and `AGENTOS_NOTARY_KEYCHAIN_PROFILE`.
- Windows: `signtool sign` and `verify` for every PE .exe/.dll. Requires `AGENTOS_WINDOWS_SIGNTOOL` and `AGENTOS_WINDOWS_CERT_SHA1`; PFX mode additionally uses `AGENTOS_WINDOWS_CERT_FILE` and `AGENTOS_WINDOWS_CERT_PASSWORD`. Password arguments are redacted from evidence.

Distribution requests with missing credentials fail with `VENDOR_CREDENTIALS_MISSING` before packaging. They also require a genuine native application bundle. This repository currently has no Electron application shell or OS installer, so its build command produces only a portable Node host probe and cannot be promoted to DistributionRelease.

## Release and CI integration

`LocalRelease` is bound to `device_id`, `device_generation`, `os`, and `arch`; its sync flags are always false and the packaged probe rejects a different binding. `DistributionRelease` requires all four targets to have schema-valid, matching-host evidence with isolated provenance, a genuine Electron application bundle, Passed build, artifact validation, native + Electron execution, vendor steps, install, upgrade, recovery, and final-hash reverification. Missing evidence produces only `release-decision.json` with kind `DevelopmentRelease`.

CI must run each target on a genuine matching runner, collect its directory without renaming it as another target, and invoke the existing/final **ReleaseSigner** only after `release-decision.json` says `ReadyForFinalReleaseSigner`. ReleaseSigner must verify canonical `release-manifest-input.json`, both payload/final hashes, vendor evidence, and its own final signature. Private signing keys stay in the vendor/ReleaseSigner secret boundary, never in this harness or its artifacts.
