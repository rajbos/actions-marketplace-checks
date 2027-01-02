# Workflow caller inventory and cutover gaps

This is an opt-in launcher, not a PowerShell command-line compatibility layer.
Build with `pnpm build`, then run `node dist/src/workflow/launcher.js <command>
<arguments>`. Arguments are passed unchanged to the named TypeScript CLI;
its validation, confirmations, environment variables, and nonzero exits still
apply. No command silently supplies a confirmation or lock. For a local
offline integration check, use `smoke <new-output-directory>`. The directory
must not already exist. Only synthetic data and injected dependencies are used.
The manual `typescript-migration.yml` runs only this fixture and uploads its
artifacts; it does not switch existing jobs or demonstrate production parity.

| Existing workflow / application entrypoint | Launcher command(s) | Concrete remaining integration gap |
|---|---|---|
| `repoInfo.yml`: `repoInfo.ps1`, mirror creation | `collector collect`, `creation run` or `shared-mirrors create` | Existing job still obtains snapshots, uploads state/failures and invokes API upsert separately. Collector and creation are separate operations; existing PowerShell flags are not translated. |
| `analyze.yml`: `repoInfo-chunk.ps1`, fork creation and inline merge | `collector prepare`, `export`, `chunk`, `import`, `consolidate`; `creation` | Existing job matrix/artifact names and failure merge are not wired to these CLI artifact protocols. Each worker needs its own input export and validated import; creation's distributed budget/state protocol must be coordinated separately. |
| `update-mirrors.yml`: `update-mirrors-chunk.ps1` | `mirror prepare`, `chunk`, `consolidate`; `shared-mirrors update` | Local chunk artifacts and queue are not the existing workflow's blob artifacts. Prefer shared state for cross-run coordination; local locks do not coordinate runners. |
| `retry-mirrors.yml`: `update-mirrors-retry.ps1` | `mirror-retry`; `shared-mirrors retry` | Legacy queue publication is not wired to the new shared state. Successful retry removes a queue entry but does not independently refresh status metadata. |
| `description-backfill.yml`: `description-backfill.ps1` | `backfill` with `--kind description-backfill`, or `description` | Existing blob preparation, merge and API upload steps remain PowerShell. Direct command requires an explicit exclusive-lock assertion. |
| `ai-description-generation.yml`: `ai-description-generation.ps1` | `backfill` with `--kind ai-description`, or `ai-description` | Prompt, local model service, time budgets and writer coordination must be provided explicitly; existing job is not routed here. |
| `releaseInfo-refresh.yml`: `releaseInfo-refresh.ps1` | `backfill` with `--kind version-refresh`, or `release-refresh` | Existing blob and API publish stages are not replaced by mapping the refresh command. |
| `dependabot-updates.yml`: `dependabot-updates.ps1` | `dependabot` | TypeScript prepare/execute/consolidate and explicit organization/limit are not yet wired into the live job. |
| `ossf-scan.yml`: `ossf-scan.ps1` | `scorecard` | Scorecard executable and live scan lifecycle remain external; the offline fixture does not install or run it. |
| `cleanup-invalid-repos.yml`: `cleanup-invalid-repos.ps1` | `cleanup-invalid` | Explicit plan, hash, confirmations and writer quiescence differ from the live workflow's dry-run switch; not a drop-in invocation. |
| `remove-all-repos.yml`: `cleanup-all-repos.ps1` | `cleanup-all`, `cleanup-reconcile` | Plan, reviewed hash, deletion journal and explicit reconciliation are required; do not infer deletion authorization from the old invocation. |
| `report.yml`: `report.ps1` | `report` | Alert input requires an explicit fixture or fetch, and publication needs explicit writer confirmation; live workflow's blob/API steps remain unchanged. |
| `environment-state.yml`: `environment-state.ps1` | `environment` | Requires explicit status and marketplace paths; no live workflow adapter is installed. |
| `semver-check.yml`: `semver-check.ps1` | `semver` | Explicit live-check and numeric limits are required. The PowerShell bridge invokes the external GitHubActionVersioning module, which must already be installed with `pwsh`; unlike the legacy script it does not install it. Module version, real responses, and the module's own API/rate-limit handling remain unverified. The fixture runs no live semver check. |
| `validate-status-schema.yml`: `validate-status-schema.ps1` | `status-schema` | The live job runs this command when the repository variable `SCHEMA_CHECK_VERSION` is `typescript`; PowerShell is the default. The download of `status.json` and the workflow information in the summary stay in PowerShell. |
| `scan-organizations.yml` inline organization scan | `organizations` | Record/consolidate inputs must be supplied by a caller; matrix discovery and scanner execution are not launched by this command. |
| `validate-node-versions.yml` inline manifest check | `node-versions` | Manifest fetch requires explicit opt-in; the existing job is not replaced. |
| `validate-blob-token.yml` inline blob checks | `blob-validate` | Explicit read confirmation is required; the manual fixture does not exercise credentials or storage. |
| `api-upsert.yml`: `api-upsert.ps1` | `api-upsert` | Requires an actual pre-update baseline, current status, output path, write limit, `--confirm-api-write`, `--legacy-writers-stopped` and conditional API origin/key. Conditional writes/conflicts differ from legacy unconditional upserts; the existing job is not switched. |
| `upstream-recheck.yml`: `upstream-recheck.ps1` | `upstream-recheck` | Works on a local status file or, through the shared wrapper, on the combined state. Changes nothing without `--apply`. The live job runs this command when the repository variable `UPSTREAM_RECHECK_VERSION` is `typescript`; PowerShell is the default. `status-changes` does the blob download and the save. |
| `request-missing-mirrors.yml`: `request-missing-mirrors.ps1` | `request-mirrors` | Same as above. `mirror` picks the requested mirrors up. |
| `data-freshness.yml`: `data-freshness.ps1` | None | Not ported. It watches the age of the published data and keeps one GitHub issue up to date. It does not depend on the collector, so it can stay in PowerShell. |
| `validate-npm-install.yml`, `pester-tests.yml`, `typescript-collector-tests.yml`, `validate-workflow-pwsh.yml` | No application launcher | These are validation/infrastructure jobs, not TypeScript application entrypoints. |

`library.ps1`, `functions*.ps1`, `dependents.ps1`, token-manager scripts and
`cleanup-stale-container-scans.ps1` are helpers or non-workflow standalone
scripts, not separately scheduled entrypoints in the workflow inventory.
Their behavior is not established by this launcher.

The shared-mirror path is opt-in: initialize from explicit status, failures and
retry queue snapshots with `shared-mirrors init`, then use `update`, `retry` or
`create`. Its CLI requires the named state blob, SAS environment variable,
explicit blob read/write confirmations and work directory; execution also
requires organization, injection, limit and `--legacy-writers-stopped`.
`recover-lock` requires the lock owner and `--all-writers-stopped`;
`recover-state` requires `--run` pointing to retained artifacts and
`--all-writers-stopped`. Both also require the state blob, SAS environment
variable, and read/write confirmations. These
assertions cannot stop unrelated old writers; operators must actually quiesce
them and reconcile retained recovery artifacts before recovery. This mechanism
does not migrate the existing status/queue objects automatically.

For other consumers, the launcher can execute directly against the same
combined state under its mutex. Put wrapper arguments before `--`, and the
underlying command and its own arguments after it. Use `--status @shared` in
the underlying arguments; it is replaced only inside the locked callback.
For example:

```
node dist/src/workflow/launcher.js status-schema --shared-state STATE_BLOB --work RECOVERY_DIR --confirm-blob-read --confirm-blob-write --legacy-writers-stopped -- --status @shared
node dist/src/workflow/launcher.js collector --shared-state STATE_BLOB --work RECOVERY_DIR --confirm-blob-read --confirm-blob-write --legacy-writers-stopped -- collect --status @shared --work COLLECTOR_WORK --marketplace MARKETPLACE --organization ORG --limit 1 --mode direct --chunks 1
```

In this mode `collector` accepts only `collect`; `dependabot execute` and
`scorecard scan` use the corresponding direct status CLIs. `backfill execute
--kind description-backfill|ai-description|version-refresh` selects the
corresponding direct CLI. `description`, `ai-description`, `release-refresh`,
`report`, `status-schema`, `environment`, `semver`, `api-upsert`,
`dependabot-direct`, `scorecard-direct`, `cleanup-reconcile`,
`upstream-recheck`, `request-mirrors`, and local `cleanup-invalid prepare|execute` also accept shared mode. All remaining arguments
are passed to the direct CLI unchanged; in particular description commands
still need their own `--exclusive-lock-held` after the separator. Collector's
own `--work` and any conditional-API confirmations must also appear after the
separator. Cleanup still requires its reviewed plan/hash and explicit deletion
or reconciliation confirmations. Phased blob prepare/consolidate commands
cannot be used with the shared wrapper. Nonzero exits and exceptions are propagated after the shared
task attempts to persist the combined state. Read-only report/schema/environment/semver commands
also take the mutex and conditionally republish the state. API upsert still
requires an independently supplied, correct pre-update baseline; the lock
does not manufacture one or establish conditional endpoint availability. Do not mix this
protocol with legacy or standalone status writers.

## Deliberate differences from the PowerShell scripts

- Merging: both keep the fields of one measurement together, and keep the release
  observations of both sides. When both sides changed the same field, PowerShell
  picks one and TypeScript reports a conflict and publishes nothing.
- `cleanup-invalid prepare` looks every upstream up again and only plans mirrors
  that are confirmed gone. It writes no status: `upstream-recheck` stores the
  misses and restores records.
- `mirror chunk` stops starting mirrors after `--max-runtime-minutes` (22). That
  is a complete chunk, and the rest is picked up by the next run.
- An existing mirror without commits is initialized again by `creation`.

## How far this can be tested

| Level | State |
|---|---|
| Unit tests, and comparisons with the PowerShell functions | In CI, with a minimum coverage |
| All stages connected with synthetic data (`smoke`) | Locally and in the manual `typescript-migration.yml` |
| Read-only run on a copy of real data, compared with the PowerShell output | In the manual `compare-versions.yml`, for the status schema check and the upstream recheck. Not available yet for the other commands |
| Real GitHub App and blob access, read-only | In the manual `compare-versions.yml` |
| Blob writes, and real git, Trivy, Scorecard and version module access | Never run. Needs a test container and a test organization |
| Conditional API writes | Blocked until the backend has the authoritative read and conditional write routes |
| Production jobs calling the launcher | No job does. Needs the matrix and artifact wiring, and the combined state initialized while the old writers are stopped |

The fixture intentionally tests a missing mirror and an incomplete mirror
chunk, followed by a successful delayed retry and a separate creation. It
tests neither live GitHub authentication/rate limits nor scanner, git, API or
blob behavior, and does not prove equivalence of real output or scheduling.
The report is generated before the simulated mirror/creation steps.
Report output is not byte-for-byte identical: whitespace, Mermaid IDs, tie
ordering, and escaped untrusted text may differ. Verified publisher counts no
longer double-count actions/github; maximum high alerts now uses the actual
maximum. Environment freshness counts real mirrors and correctly labels its
tracked denominator. Schema offset parity can differ on Windows when `TZ`
differs from the operating-system timezone.

Package scripts `workflow` and `api:upsert` invoke the launcher and conditional
API CLI respectively. `collector-direct`, `dependabot-direct` and
`scorecard-direct` expose the underlying local CLIs; their local state files
are not coordinated across hosts. Use the shared workflow variants for
distributed state.
