# Releasing Ralph

Repository owners may run the release workflow after its evidence gate passes. Consumer commands never publish, push or deploy.

## Evidence and package identity

CI builds one archive on Linux/Node 24, then installs those exact bytes on Windows/macOS/Linux with Node 22/24. Tests, coverage, operational interruption, browser and catalog reports retain source identities. CI artifacts and the final Release preserve the archive, reports, manifest and checksums.

Run npm run check:core locally and npm run check:release with the complete evidence directory. Never replace missing reports with booleans or reduce thresholds. A changed runtime, dependency or live harness invalidates related live evidence. A different final tree requires fresh CI.

## Bounded real verification

A patch that changes the offered model, the CLI version or the release environment invalidates the stored provider certificate, because evidence never transfers to a different model id, CLI version or platform by analogy. Regenerate it before the end-to-end run:

```bash
npm run provider:evidence -- --live --provider codex --model gpt-6-sol --output docs/project/evidence/live-provider.json
```

That command runs the documented four-check conformance smoke (`scripts/provider-conformance.mjs`) through the recorded CLI connection, converts the raw result into a VerificationReportV2 provider report for the current source, and refuses to run on a dirty tree or to overwrite an existing certificate. Archive the previous `live-provider.json` under `docs/project/evidence/history/` with its file hash as the name; the historical record is never rewritten.

Then use npm run test:live:release -- --dry-run before npm run test:live:release -- --live --model gpt-6-sol. Only Codex's existing subscription CLI is used. The generated-graph normal path is estimated at eight calls: three planning, two worker/review pairs, and final review. This estimate is not a quota or a completion guarantee. The owner removed the cumulative call-count cap; the shared 1,800,000-active-millisecond ceiling and no additional paid API connection remain. All calls, failures and cancellations continue to be recorded in .release/live-budget.json. At the policy change, its V2 migration archived the exact V1 bytes and preserved the then-consumed 17 attempts and 515,096 active milliseconds; later calls continue in the same ledger. Do not delete or reset this file to retry a release. A pending interrupted call blocks more spending until process inspection. The separate functional campaign also refuses implicit reruns of a retained outcome.

Passing conformance reports are reused only after exact request, adapter dependency, lockfile and environment checks. EvidenceReuseV2 separates release accounting from the provider protocol; accounting changes require deterministic count, time, cancellation and ownership tests. Old V1 certificates retain their original dependency scope and are never reinterpreted as V2. The original live report and date are preserved. The end-to-end harness digest still includes accounting code, so this change cannot reuse an old complete functional run.

The required live test supplies a natural-language request without an injected contract or graph. It approves only the generated plan with the exact two-file write scope and frozen behavioral verifiers. Each worker modifies one module in its own worktree; the independent external oracle runs after final delivery. The same provider reviews in fresh sessions, so independent assessment does not imply a different provider. The metered generic-process bridge uses the actual Codex adapter and keeps connection concurrency at one. Historical baseline comparisons remain references under the V2 manifest, not a performance claim. Provider metadata and README tables are generated with npm run support:sync -- docs/project/evidence/live-provider-current.json after its reuse proof verifies.

## Catalog signing

The public catalog version starts with Ralph's major version. Ralph `2.0.2` can use catalog `v2`, followed by `v2.1`, `v2.2`, and so on as the catalog changes. The Ralph `0.4.x` line uses catalog `v0.1` as of `0.4.1`. Put the public version without the `v` prefix in the signed `catalogVersion` field. Increment the signed integer `version` on every update across all major series so existing clients can still check for rollbacks. The `schemaVersion` and the filenames are separate from the public version.

The Ed25519 private key is in the GitHub Actions environment secret `RALPH_CATALOG_ED25519_PRIVATE_KEY`. Only the protected `main` branch can use the `catalog-signing` environment. The repository contains the public key and its fingerprint.

For a catalog update, commit the new `assets/catalog-v2.json` on a branch and run **Sign model catalog** from `main` with the full SHA of that commit. The workflow reads the JSON from the chosen commit, validates it, and returns the JSON and verified signature as the `signed-catalog` artifact. Commit that signature with the catalog before running release CI. A separately encrypted backup can restore the individual key if the environment secret is lost. Verify the recovered public-key fingerprint against `src/catalog-key.ts`.

Ralph 0.4.0 establishes a new v2 catalog trust key. Clients with the 0.3.x trust key must install the 0.4.0 package to accept catalogs signed by the new key.

Schema v2 uses keyId and checkedAt, a separate cache/channel, and null/unrated values where measured quality is absent. Original catalog.json and catalog.sig remain byte-preserved release assets for older clients. Their original expiry is not extended without their original key. Run npm run catalog:audit before release.

## GitHub and npm configuration

Increment the patch number for routine updates, for example from `0.4.0` to `0.4.1`. Before changing the major or minor number, state the proposed version and why it is needed, then obtain the maintainer's explicit approval for that version. Approval to implement or deploy changes is separate from approval to change the major or minor version.

Configure the npm package's Trusted Publisher with repository worldclasscitizen/Ralph, workflow filename release.yml and environment npm-release. Enable direct publishing for that publisher; a staging-only publisher cannot complete this automated release. Node 24 and npm ≥11.5.1 are required. Only the publish job receives id-token: write. The environment admits main only and concurrent releases are serialized.

Initial npm account authentication or two-factor setup may require the owner. No long-lived npm token is stored in this repository. [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)

Require PRs and the six CI checks on main, without another person's review approval. Merge with a merge commit to retain logical commits. After successful main CI, dispatch release.yml with the exact source_sha and ci_run_id.

The workflow verifies that CI belongs to main and the selected commit. It reads the version from package.json, creates the matching tag and draft Release, attaches the reports, then publishes the validated tarball with public access and the explicit latest tag. It installs both the exact version and the default registry version, checks downloaded integrity, runs a mock graph and verifies the UI. The GitHub Release becomes public and Latest after those checks pass. Enable immutable releases so published assets stay fixed. [Immutable Releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)

## Recovery of a publication

If npm returns an unclear response, query version and integrity before retrying. The publish step itself already rechecks the registry with a bounded backoff, so a slow read-after-write response completes on its own; the workflow only stops when that window closes or when the registry holds the same version with different bytes. An identical existing archive continues verification; a different existing archive blocks the workflow. Never overwrite or unpublish a published version to repair code. Use a subsequent patch release. After npm succeeds, a failed GitHub step resumes from the draft; already public immutable assets are not replaced. [npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish/)

## One release per pull request

Start a feature branch from the latest main. The required package check compares the PR with its exact base. Include the next patch version in package.json and both root lockfile fields, update the guides, and add `docs/releases/<version>.md`. For a minor or major version, obtain explicit approval before editing the version. The owner records that exact version in the repository variable `APPROVED_RALPH_VERSION` for CI and clears it after the merge. A stale value cannot authorize a later version.

Keep strict up-to-date checks and PR protection enabled for administrators. Use a merge commit after all required checks pass. For an authorized release, dispatch the workflow with that merge commit and its successful main CI run ID, then verify both registries before starting the next branch.
