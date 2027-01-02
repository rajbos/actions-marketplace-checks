# GitHub Actions Marketplace information

Goal: Run checks on actions in the marketplace: I have a private datasource of all actions found in the public marketplace that is created and used by my [GitHub Actions Marketplace news](https://devops-actions.github.io/github-actions-marketplace-news/) website, that blogs out updated and new actions (RSS feed available).

## Collector TypeScript migration

The connected TypeScript application lives in `src/collector/`, with a common
workflow launcher in `src/workflow/`. It includes direct and staged collection,
artifact import/export and always-run consolidation, mirror creation/update/retry,
reports, maintenance, conditional API publication, and shared state coordination.
The root pnpm workspace provides one dependency installation and lockfile.

**Local review first:** existing scheduled production workflows still use
PowerShell. The manual `typescript-migration.yml` workflow exercises offline
fixtures only and always attempts to upload its output artifacts. It does not
read production datasets, mutate mirrors, publish API data, or deploy anything.
The retained Pester/workflow validators and external semantic-version checker
bridge are not replacements for TypeScript application code.

**Compare with production data:** the manual `compare-versions.yml` workflow
runs the PowerShell and TypeScript versions of the status schema check and the
upstream recheck on copies of the same `status.json`, including the merge of the
results into the file that would be uploaded. It shows the differences in the job summary and fails when there are any. It reads blob
storage and the GitHub API, and saves nothing.

Use Node.js 22.13 or later, pnpm 11.5.0 (the version pinned in
`package.json`), and PowerShell 7 (`pwsh`) for the offline parity test:

```powershell
pnpm install --frozen-lockfile
pnpm test
pnpm workflow smoke workflow-fixture-output
```

The smoke output directory must not already exist. The smoke path runs with
injected API/scanner/mirror dependencies and small fixtures, producing reviewable
collector, report, retry, and creation artifacts without credentials. `pnpm test`
builds first; run `pnpm build` before invoking the launcher independently.

`pnpm workflow <command> ...` routes to the typed application entrypoint.
[The caller inventory](src/workflow/INVENTORY.md) lists command arguments,
shared-state routing, retained infrastructure, and deliberate differences.
Non-smoke commands can perform privileged operations; use explicit fixture
paths for local testing, not repository production datasets.

### Tests and coverage in CI

| Status check | Runs | Minimum coverage |
|---|---|---|
| `typescript-tests` | `pnpm test:coverage` | 90% lines, 80% branches, 85% functions (in `package.json`) |
| `pester-tests` | `./tests/Invoke-PesterWithCoverage.ps1` | 32% of all commands in `.github/workflows/*.ps1` (in that script) |

Both checks report on every pull request to `main`, so a ruleset can require
them. `pester-tests` passes without running when no `.ps1` file changed. The
minimums are just below the current coverage: raise them when it goes up. The
result is in the job summary, and the full report is an artifact.

Offline coverage includes connected entrypoints and selected PowerShell-source
parity comparisons for dependent pages, immutable releases, priority, rate limits,
action definitions, mirror comparisons, refresh decisions, report dates, schema
timestamps, and environment reporting. Live GitHub/Azure authentication, deployed
conditional API routes and intermediary headers, scanner binaries, and the
external semver module require separate integration validation. This PR does
not authorize that validation or production cutover.

### PowerShell caller inventory

Existing workflow callers retain PowerShell during local review. Their
TypeScript application paths are exposed through the common launcher; live
validation and production trigger migration remain separate rollout gates.

| Workflow / shared consumer | TypeScript status |
|---|---|
| `repoInfo.yml` / `repoInfo.ps1` | Direct collector; shared-state publication and conditional API client. |
| `analyze.yml` / `repoInfo-chunk.ps1` | Staged collector, artifact import/export and recoverable consolidation. |
| `update-mirrors.yml` / `update-mirrors*.ps1`, `functions.ps1` | Local staged updates or cross-run shared-state updates/creation. |
| `retry-mirrors.yml` / `update-mirrors-retry.ps1`, `functions.ps1` | Local retry runner or cross-run shared-state retry queue. |
| `releaseInfo-refresh.yml` / `releaseInfo-refresh.ps1` | Refresh runner, staged conditional blob publication or shared state. |
| `description-backfill.yml` / `description-backfill.ps1` | Backfill runner, staged conditional blob publication or shared state. |
| `ai-description-generation.yml` / `ai-description-generation.ps1` | Model runner, staged conditional blob publication or shared state. |
| `api-upsert.yml` / `api-upsert.ps1` and Node uploader | Conditional standalone API caller with explicit captured baseline; legacy unconditional writes are not enabled. |
| `dependabot-updates.yml` / `dependabot-updates.ps1` | Dependabot runner, staged conditional blob publication or shared state. |
| `ossf-scan.yml` / `ossf-scan.ps1` | Scorecard runner, staged conditional blob publication or shared state. |
| `environment-state.yml` / `environment-state.ps1` | Streaming environment report and opt-in rate-limit display. |
| `report.yml` / `report.ps1` | Report and alert artifacts with report/date parity fixtures. |
| `semver-check.yml` / `semver-check.ps1` | Typed selection, summary and external checker-module bridge. |
| `cleanup-invalid-repos.yml` / `cleanup-invalid-repos.ps1` | Staged cleanup and confirmed-deletion reconciliation. |
| `remove-all-repos.yml` / `cleanup-all-repos.ps1` | Explicit plan, journal and execute/recovery path. |
| `scan-organizations.yml` | Local matrix, scan recording and consolidation CLI; external scanner and production workflow integration remain unchanged. |
| `upstream-recheck.yml` / `upstream-recheck.ps1` | Dry run by default. The live workflow runs it when the repository variable `UPSTREAM_RECHECK_VERSION` is `typescript`, including the save to blob storage. |
| `request-missing-mirrors.yml` / `request-missing-mirrors.ps1` | Dry run by default, on a local status file or shared state. |
| `data-freshness.yml` / `data-freshness.ps1` | Not ported: standalone monitoring that can stay in PowerShell. |
| `validate-blob-token.yml` | Explicit opt-in blob-access validator. |
| `validate-node-versions.yml` | Local report with fixture manifest or explicitly requested manifest fetch. |
| `validate-status-schema.yml` / `validate-status-schema.ps1` | Streaming validator with timestamp parity fixtures. The live workflow runs it when the repository variable `SCHEMA_CHECK_VERSION` is `typescript`. |
| `validate-workflow-pwsh.yml` / `validate-workflow-pwsh.ps1`; `pester-tests.yml` | PowerShell validation and test infrastructure retained. |
| Shared `library.ps1`, `dependents.ps1`, `example-implementation.ps1`, App token scripts | Typed helpers integrated into collector, storage and mirror runners. |
| `functions-chunk.ps1`, `cleanup-stale-container-scans.ps1` | Staged creation and collector stale-scan cleanup; no direct workflow invocation. |

`validate-npm-install.yml` and `typescript-collector-tests.yml` do not invoke a
PowerShell entrypoint. This inventory does not imply live integration parity.

### Shared state and cross-run coordination

`pnpm mirrors:shared init` initializes a **new**, opt-in combined blob from
explicit `--status`, `--failures`, and `--queue` snapshots. It stores status,
creation failures, mirror retries, and creation-event receipts atomically.
It requires `--state-blob`, `--work`, `BLOB_SAS_TOKEN`, `--confirm-blob-read`,
and `--confirm-blob-write`. It never overwrites an existing combined blob or
implicitly supplies a missing retry snapshot.

`pnpm mirrors:shared update|retry|create` reads and publishes that same contract,
with `--organization`, `--injection`, `--limit`, `--legacy-writers-stopped`,
and `--marketplace` for creation. The common launcher can route other status
consumers through shared state as documented in the inventory. Existing
separate production blobs are not silently republished or treated as atomic.
Migration initialization requires an authoritative snapshot captured while
all old writers are stopped; hashes alone cannot establish that provenance.

Participating processes acquire one conditional-blob mutex per combined
resource, including independent creation chunks and consolidation. Contention
fails explicitly rather than waiting or proceeding unlocked. The lock does
not expire: an automatic timeout cannot fence a still-running GitHub mutation.
An interrupted or unpublished operation retains the owner and durable
reconciliation artifacts under `--work`. After stopping all writers,
`pnpm mirrors:shared recover-state --run <artifacts> --all-writers-stopped`
conditionally publishes the saved proposal, recognizes an already-published
proposal, and releases its owner; changed external state fails closed.
`recover-lock --owner <id> --all-writers-stopped` releases an explicitly
inspected owner only after manual reconciliation. Both recovery commands also
require the state blob, SAS environment, and blob confirmations. These
stoppage flags are operator assertions, not a way to stop other processes.
Thrown mirror operations retain their lock even when captured state was
published: before recovery, inspect the real external outcome and supply
`--outcomes-reconciled` explicitly. This does not perform that inspection.

Conditional API publication uses separate authoritative-read and conditional
write routes, not the legacy cached listing or unconditional endpoint.
`pnpm api:upsert` requires the exact captured `--baseline`, proposed `--status`,
`--output`, `--limit`, `--confirm-api-write`, and `--legacy-writers-stopped`,
with `COLLECTOR_CONDITIONAL_API_ORIGIN` and `COLLECTOR_CONDITIONAL_API_KEY`.
It preserves concurrent unrelated data and reports conflicts/limits nonzero.
The backend routes must be deployed and header/auth behavior verified before
enabling any real publication.

The experimental `pnpm blob:validate --confirm-read` checks the three existing
blob paths using `BLOB_SAS_TOKEN`, streams downloads to temporary files, and
requires JSON arrays. It fails on missing blobs instead of treating a missing
status or retry queue as a successful empty download. It keeps the legacy
1 MiB minimum for status; only fixture transports are exercised by tests.
The command reads real storage when explicitly invoked and is not run by tests.

The experimental `pnpm report:workflow --status <fixture> --output-directory
<new-directory> --alerts-fixture <fixture>` streams local status records and
produces a Markdown report, vulnerability lists, and a secret-scanning artifact.
Use `--fetch-alerts` instead of `--alerts-fixture` only when explicitly
authorized to query GitHub. `--upload-alerts` additionally requires
`--legacy-writers-stopped` and `BLOB_SAS_TOKEN`; it conditionally writes using
the blob version read before fetching alerts, and aborts on conflicts. The
flag asserts rather than enforces that legacy unconditional writers stopped.
Fixture alerts cannot be uploaded. Failed runs can leave a partial output
directory, which must be inspected before retrying. Unlike the legacy
always-run upload, alert retrieval or report failures never publish stale
artifacts. Formatting and malformed-input behavior are not fully equivalent;
the production workflow remains on PowerShell.

The experimental `pnpm semver:workflow --status <path> --output-directory
<new-directory> --check-live` selects repositories and invokes an installed
`GitHubActionVersioning` PowerShell module with fresh GitHub App tokens.
It checkpoints results as it goes. The token is sent to the checker process
over standard input, not in command-line arguments. The command performs real
GitHub reads and must not be run without explicit authorization; tests use
stubbed operations and a local fake module only. App tokens without a usable
expiry and critically low GraphQL limits with an unavailable or distant reset
stop the run rather than proceeding. Errors produce a nonzero result, and
interrupted runs may leave a partial output directory. The production workflow
still uses PowerShell; module-version, deployed authentication and complete
output parity have not been verified.

The experimental `cleanup:all` command separates planning from deletion.
`plan` requires an owner, limit, new plan path and either a local fixture or
explicit `--fetch`; fixture plans cannot be executed. `execute` requires
`--execute`, the exact plan SHA-256, exact owner confirmation,
`--all-writers-stopped`, and a new durable journal path. It verifies repository
IDs before deletion, stops on uncertain outcomes, and never modifies status.
An inaccessible target stops execution; deletes do not wait and retry on rate
limits after the identity check.
Inspect an interrupted journal before recovery. The hash detects changed plan
bytes, not forged provenance; the writer-stoppage flag is an operator
assertion, not a distributed lock. GitHub's name-based DELETE is not atomic
with the identity check, so a concurrent rename/recreation can still race it.
Do not run either live mode or switch the production workflow without explicit
authorization and coordination; tests use fixture inputs and mocked clients.

For local recovery, `cleanup:reconcile` accepts the plan, journal, a
pre-deletion status baseline and the current status file, with SHA-256 values
for the first three, `--apply` and `--all-writers-stopped`. It removes only
confirmed journal entries that still exactly match the baseline, preserves
other changes, and exits nonzero for an incomplete journal. Conflicts prevent
all status writes. Hashes detect changed bytes, not forged journals or proof
that a baseline predates deletion; the caller must establish that provenance
and coordinate writers. Its local file locks are not distributed.

The experimental `cleanup:invalid` workflow snapshots a local status baseline,
selects only explicit missing/unavailable upstreams, validates mirror IDs,
and journals deletions before reconciling confirmed results locally, even on a
partial failure. Preparation requires `--status`, `--work`, `--owner`,
`--limit`, and either `--fixture` or explicit `--fetch`; execution additionally
requires the run path, displayed plan SHA-256, owner confirmation, `--execute`,
and `--all-writers-stopped`. Fixture plans cannot execute. Unlike the legacy
script, it does not repair malformed entries or write during preparation, and
its limit caps planned targets rather than continuing after failed deletions.
An inaccessible target remains untouched and makes the run incomplete. Status
hashes do not prove provenance, local locks do not coordinate other hosts, and
deletion still has the name-based identity race described above. No automatic
production workflow integration is enabled. Its separate `prepare-blob` and
`execute-blob` operations require explicit blob-read confirmation; execution
also requires `--upload` and `--legacy-writers-stopped`. They snapshot and
conditionally reconcile the blob, including confirmed results after a partial
failure. A conflicting target change aborts the write; operator recovery may
still be necessary after a deletion. Writer-stoppage flags are assertions, not
distributed locks, and an unconditional legacy writer can overwrite results.

The local collector workflow CLI supports direct and chunked runs, separate
`prepare`, `chunk`, and recovery `consolidate` commands. It snapshots inputs and checks per-chunk hashes
and run identifiers before merging; incomplete chunks remain visible. An
injected conditional API client receives only this run's collected changes,
and is skipped if artifacts are incomplete. Conditional API uploads are
opt-in with `--api-max-writes` and `--legacy-writers-stopped`, plus
`COLLECTOR_CONDITIONAL_API_ORIGIN` and `COLLECTOR_CONDITIONAL_API_KEY`.
The flag is an operator assertion, not a mechanism that stops legacy writers.
Marketplace preparation is captured and hashed before selection; consolidation
includes its additions and unselected changes as well as chunk updates.
For independent workers, `export --run <run-directory> --artifact
<new-directory>` copies only verified prepared inputs and a credential-free
run manifest; send that directory to each worker and return each chunk's
`partial`, `failures`, and `manifest` files. The `import
--run <run-directory> --chunk <id> --artifact <directory>` command validates
the assignment and hashes before adding those files; existing artifacts are
never replaced. This enables offline artifact handoff, not GitHub Actions
artifact transfer or distributed locking. Hashes detect corruption and mixing
of runs, not malicious fabrication by a worker. Interrupted exports or imports
can leave incomplete files that require inspection before retrying.
Passing `--github-output` to `prepare` or `prepare-blob` writes
`matrix-repoinfo`, `has-repoinfo-work`, and `run-directory` to `GITHUB_OUTPUT`.
The matrix is always an array, including when there are no chunks.
Chunked selection uses the pre-preparation baseline, while direct selection
uses the prepared status, matching their respective PowerShell callers.
The combined command runs chunks sequentially. Independent chunks can run
concurrently, but duplicate chunks and consolidation while any chunk is active
fail immediately; callers must retry lock contention. Locks are exclusive files
on the same filesystem, not distributed locks: other writers
must use the same lock, and a lock left by a terminated process requires manual
inspection. The collection command can make real GitHub calls and run scanners;
use only fixture inputs and mocked dependencies until cutover is approved.
The experimental `prepare-blob` and `consolidate-blob` commands use
`COLLECTOR_BLOB_SAS_URL` and `--blob-file`; the latter also requires
`--attempts`. The former records the ETag and a credential-free resource
identity with the run's baseline. Consolidation verifies run artifacts and
re-reads and merges on conditional-write conflicts. These commands access real
storage when given real credentials and are not enabled in production workflows.

The experimental mirror update logic clears a cached SHA when a mirror is
reported missing and retains the actual creation or retry error; the current
PowerShell path can retain the stale SHA and overwrite those error details.
The experimental sync orchestration stops on an inconclusive API comparison
instead of attempting Git operations. The sync and creation Git workspace
adapters are tested only with mocked commands and are not wired into production.
Transient non-force sync pushes are retried; force pushes use an explicit
lease against the observed mirror branch and are not retried. Creation pushes
are not retried. Creation relies on API rate-limit responses rather than
the PowerShell script's unconditional post-create delay. The experimental
file-backed retry queue rejects malformed input rather than overwriting it and requires
an external lock across its read/modify/write cycle unless the local coordinated
runner is used.
The experimental `mirror:workflow` command exposes `prepare`, `chunk`, and
`consolidate` stages. It checks chunk and summary provenance, keeps verified
partial status after failures, and returns incomplete for failed chunks.
Chunks sharing a retry queue serialize on the same-filesystem queue lock and
fail immediately on contention. These stages can push or create mirrors with
real credentials; they are not enabled in the production workflow.
An isolated conditional blob adapter and status consolidator can re-read and
merge after stale ETags, or create only if absent. The experimental staged
collector verifies artifact provenance and records the baseline from the same
blob read. No production workflow uses it, and it cannot prevent a later
unconditional writer from overwriting the result.
Experimental marketplace chunk selection and mirror creation orchestration
reject ambiguous or duplicate action keys instead of using the last matching
entry. The local creation runner requires externally held status and failure locks;
its coordinated wrapper acquires same-filesystem locks, but its two state files
are not updated transactionally. These components
are not wired into the production mirror-creation workflow.
The `creation:workflow run` command selects missing mirrors from the marketplace
snapshot and processes them sequentially until the success budget is reached,
using local status and failure-queue locks. It can create real mirrors. It does
not coordinate with other machines or production writers, and its status and
queue checkpoints are not atomic together. The experimental creation chunk runner writes only newly created records to
its partial status file and marks its summary incomplete before processing and
until all artifacts are written successfully. Consumers must reject incomplete
or stale summaries; its external failure-queue lock assertion does not acquire a lock.
The experimental `creation:workflow` command adds separate `prepare`, `chunk`
and `consolidate` stages for an explicitly supplied names file, with
same-filesystem failure-queue locking and verified partial/summary artifacts.
`prepare-auto` selects missing mirrors from the captured marketplace and status
snapshots; it fails on invalid URLs or ambiguous mirror names. These stages do
not provide distributed queue locking. Running a chunk with real credentials
creates mirrors.
The experimental `budget-init` and `budget-chunk` creation stages bind a run
to a conditional blob ledger and reserve a global slot before each attempt.
The cap applies to workers sharing that one run and ledger, not separate runs.
Initialization snapshots an explicit local failure-queue baseline. The stages
require explicit blob-read and blob-write confirmations. Both successful
creations and unresolved attempts consume slots; an error or interrupted
process leaves its reservation pending for operator investigation rather than
assuming no mirror was created. Budgeted chunks cannot be rerun automatically
and cannot use the unbudgeted chunk entrypoint. This conservative budget can
underutilize the legacy success limit. Returned creation failures are recorded
idempotently in the same conditional ledger, and `budget-failures` exports a
point-in-time event snapshot with stable IDs. It is not a legacy failure queue
and may omit in-flight attempts. `budget-state` materializes status and queue
together from one ledger read and the captured baselines, reporting unresolved
and unattempted targets. `budget-run` processes local chunks and attempts the
same state export even after a chunk fails. It is a point-in-time artifact, not
a merge with external writers; a failed export requires recovery from the
ledger. Atomic publication to the existing separate status and queue
blobs remains unresolved. Local run locks do not coordinate different hosts.
No production workflow uses these stages.
The experimental `state-init` and `state-apply` stages use a **new** combined
blob contract containing status, failure queue, and applied-event receipts.
Conditional writes atomically merge creation events into that one blob and
deduplicate retries; a conflicting status or queue update aborts the write.
`prepare-combined` captures both baselines from one read of that blob and
binds later event application to the same resource and queue snapshot.
`combined-run` checks that the bound combined state exists and is valid before
executing budgeted local chunks, then attempts both a local state
export and conditional application of observed events after an attempt, even
when a chunk or export fails. Errors remain visible; incomplete or in-flight
work may require a later `state-apply` and operator recovery. The preflight
cannot stop nonparticipating writers. `combined-run` and `combined-chunk`
require `--legacy-writers-stopped` and use the same cross-run mutex as shared
mirror/status consumers; `state-apply` also acquires that mutex. Independent
chunks publish their events before release and must be scheduled serially for
one state resource (contention fails rather than retrying creation).
Unknown, unrecorded creation outcomes retain the owner. After stopping all
writers and inspecting the actual mirror, `combined-resolve` takes the run,
organization, target `--name`, `--reservation-token`, explicit
`--resolution created|failed`, `--lock-owner`, `--all-writers-stopped`, state
blob and confirmations.
It reconciles only that reservation, applies idempotent events, and releases
the owner only when no unknown reservations remain. `budget-state` includes
reservation tokens for this operator recovery; it never releases budget slots
or silently reruns creation.
These stages do not update the existing legacy blobs, and no existing
production consumer reads the combined contract. Initial state must be supplied
from an authoritative, coordinated snapshot; initialization does not establish
that provenance. They require explicit blob-read and blob-write confirmations.
The experimental mirror update runner writes chunk status and summaries, but
its summary's `incomplete` and `stopped` fields must be checked before
consolidation. Missing requested mirrors and failed artifact writes leave the
summary incomplete; it also requires external locking for shared status and queue files.
The opt-in mirror update and retry CLIs can create repositories and push
changes. Their `--exclusive-lock-held` flag is an assertion by the caller, not
a lock; `--local-locks` acquires local status and queue locks instead. Neither
provides distributed coordination; do not use them against production inputs
before migration and integration are verified.
The experimental `ossf:scan` command uses the scorecard API and a local
status lock. Unlike the PowerShell scanner, it fails on unexpected HTTP errors
instead of recording a successful check. `ossf:workflow` adds separate
`prepare`, `scan`, and `consolidate` stages for conditional blob storage using
`COLLECTOR_BLOB_SAS_URL`. It stores the baseline and proposal with hashes,
re-reads and merges on write conflicts, and reports a partial scan as a failure
even when its completed observations are saved. A terminated process may leave
unverified artifacts that must not be consolidated. Other unconditional
writers can still overwrite results; no production workflow uses these stages.
The experimental `dependabot:run` command can enable alerts on real mirrors and
uses the local status lock. It retains the PowerShell alert check's first-100
limit and its `TimeSpan.Hours` freshness behavior (valid prior statuses are
skipped indefinitely); GraphQL and API errors fail instead of recording zeros.
`dependabot:workflow` adds conditional blob `prepare`, `execute`, and
`consolidate` stages with the same artifact and partial-failure safeguards as
the scorecard workflow. Other unconditional writers can still overwrite results;
no production workflow uses these stages.
The experimental `environment:report` command produces the environment
summary from local status and marketplace fixtures without live API requests.
Pass `--rate-limit` to explicitly request a console-only rate-limit display using
the configured GitHub App credentials. It omits the legacy console-only sample
output; edge-case reporting parity remains under review.
The experimental `node:versions` command reports the local Node.js tools cache
and setup-node manifest. Use `--manifest <fixture>` for offline runs or explicitly
pass `--fetch-manifest` for a live public manifest request; its workflow remains
on PowerShell.
The experimental `organization:scan` CLI prepares organization matrices,
records outputs from the external scanner and consolidates scan files.
`--upload` explicitly enables blob writes; incomplete consolidations are saved
locally but not uploaded. Unexpected files are ignored and invalid or duplicate
organization/action data is rejected instead of silently publishing it. The
external scanner and production workflow remain unchanged.
The experimental `status:validate` command validates a local JSON fixture and
streams array records. It samples warnings from the first 100 records and
renders a grouped Markdown summary. PowerShell's automatic timestamp coercion
can produce different warnings and grouping details;
do not use it as the production schema gate before parity is verified.
`backfill:workflow` uses the same staged conditional-blob mechanism for
`version-refresh`, `description-backfill`, and `ai-description`; execution
acquires a local lock on the isolated proposal file. Their existing runtime,
authentication and model requirements still apply, and these stages are not
wired into production workflows.
The experimental GitHub client honors a valid `Retry-After` on rate-limit
responses, bounded by the 20-minute and remaining-job limits; this is stricter
than the current PowerShell backoff in those cases.
The experimental API-upsert module is not a production replacement: it refuses
missing or ambiguous API listings, omitted top-level stored fields, older
repository data, and non-append-only immutable history. The backend's
[list endpoint](https://github.com/devops-actions/alternative-github-actions-marketplace/blob/main/src/backend/ActionsList/index.js)
can return cached data and adds `_metadata` and `openssf_score` to records;
the prototype's field guard therefore rejects those normal existing records.
The [upsert endpoint](https://github.com/devops-actions/alternative-github-actions-marketplace/blob/main/src/backend/ActionsUpsert/index.js)
replaces the payload and retries a conflicting write without re-merging it.
These checks do not establish nested-field preservation or concurrent-writer
safety. No client, lock, or workflow integration is provided; do not use it
against production data.
The separate experimental conditional API client and three-way merge target
backend routes that are not yet deployed or verified end-to-end. Their baseline
must be the exact source payload from which the proposed update was derived:
either an authoritative API payload or the projected status snapshot captured
before that same collection. Supplying an unrelated baseline invalidates the
merge. A projected status baseline uploads only changes since that snapshot;
it does not backfill older differences with the API.
The experimental collector's optional `--baseline` path captures the status
before marketplace merging and collection. Use it only with output from the
same completed run. The local workflow verifies its own run artifacts before
passing their projected changes to an injected conditional batch client.
The standalone batch helper does not verify run provenance or acquire locks.
Conflicting changes, removed fields, null replacements of known values, and
unrecognized array changes are refused. Tag and release list replacements are
allowed only for unique entries containing exactly their known fields; concurrent
list changes still conflict. Immutable history remains append-only. No production
workflow uses this path. Legacy-key writers must be stopped before conditional uploads:
absence across legacy and canonical keys cannot be checked atomically.
The experimental client requires an uncached response and a matching
create/replace acknowledgement; a malformed success response is an error,
not proof that no write occurred.

Information being loaded (see the [report workflow](.github/workflows/report.yml)) for all actions in that dataset:

|Information|Description|
|---|---|
|Type of Action|Docker, Node or Composite action|
|Node versions|Node version used (e.g., node12, node16, node20) for Node-based actions|
|Declaration of the Action|action.yml, action.yaml, Dockerfile|
|Docker image setup|Dockerfile in repo or remote image url (e.g. Docker hub, GitHub Container Registry, etc.|
|Security alerts|Fork the Action and enabling Dependabot (works only for Node actions), then read back the security alerts|
|Container vulnerabilities|Trivy scan results for Docker-based actions with Dockerfiles, showing Critical and High severity vulnerabilities|
|Funding information|Checks for FUNDING.yml file in .github folder, parses it to count funding platforms|
|Dependents|Approximate number of dependent repositories shown by GitHub's dependency graph|

Dependent counts are collected from the upstream repository's public dependents page.
The optional `dependents` object contains the count as a string (including `"0"`
when GitHub reports zero) and `dependentsLastUpdated` for the last successful
observation. Missing data or a failed lookup is unknown, not zero; failures leave
any previous observation unchanged. GitHub's counts are approximate, may not
cover all uses, and can refer to a selected package on repositories with multiple
packages. GitHub page access is separate from the REST API rate limit; lookups
stop for the current process on HTTP 403 or 429 and resume on a later run.
Successful dependent observations also trigger API uploads when repository
metadata has not otherwise changed; unknown observations do not trigger uploads
or replace an existing observation during an unrelated upload. If the API's
existing-action list is unavailable, uploads with unknown counts fail safely
instead of risking replacement of a prior observation. Older zero values
may include defaults from other sources and cannot be verified retrospectively
without a fresh observation.

Action-definition download failures preserve existing action type and description.
There are at most three attempts for the same repository change date, at least
24 hours apart; a newer repository change resets that budget. Retry state remains
in the processing status, and historical `Error downloading file` results are
eligible for the same bounded retry.

## Upstream Activity Dates

`repoInfo.updated_at` and GitHub's `pushed_at` do not follow code changes on the default branch, so `repoInfo` also holds these optional fields, read from the upstream repo:

- **last_commit_at**: committed date of the default branch head (merged PRs show up here)
- **latest_tag_name** / **latest_tag_at**: the most recently dated tag, as a pair. The date is the tagger date for annotated tags and the commit date for lightweight tags. A moving tag such as `v4` or `latest` is ignored when it sits on the same commit as the version it stands for
- **latest_release_published_at**: publish date of the latest GitHub release

Dates are ISO 8601 in UTC. For the commit and tag fields, an absent field means it has not been collected yet, and `null` means the upstream repo has none (an empty repo, or no tags). They are only refreshed through the GraphQL batch; a failed call or the REST fallback keeps the stored values. The upload to the marketplace API also keeps stored values that an entry has not collected yet.

## Container Security Scanning

For Docker-based actions that use a Dockerfile (not remote images), the system automatically runs [Trivy](https://trivy.dev/) security scans to detect vulnerabilities. The scan results are stored in the `actionType.containerScan` field in status.json with the following information:

- **critical**: Count of critical severity vulnerabilities
- **high**: Count of high severity vulnerabilities  
- **lastScanned**: Timestamp of when the scan was performed
- **scanError**: Error message if the scan failed (null on success)

Scans are performed:
- When a Docker action is first processed
- When the last scan is older than 7 days
- Only for actions with Dockerfiles (not remote Docker images)

If an action later stops being a Dockerfile-based Docker action (it switches to a remote image, becomes a Node/Composite action, or its action definition can no longer be found), the now-stale `actionType.containerScan` record is removed automatically on the next `repoInfo.yml` run. The field is optional, so its removal is backward compatible; a fresh scan is added again if the action ever returns to using a Dockerfile. A one-off bulk cleanup can be run with `.github/workflows/cleanup-stale-container-scans.ps1` (dry-run by default).

The scanning uses Trivy's config/filesystem mode to analyze the Dockerfile without building the image, making it lightweight and efficient for processing thousands of actions.

## Cleanup of Invalid Repos

The repository includes a cleanup workflow that automatically identifies and removes forked repos that are no longer valid. This helps keep the `actions-marketplace-validations` organization clean.

### Cleanup Criteria

Repos are marked for cleanup if they meet any of the following criteria:

1. **Original repo no longer exists**: The `forkFound` field is `false`, indicating the original repository has been deleted or is no longer accessible.

2. **Invalid action type**: The action type is marked as "No file found", "No owner found", or "No repo found", indicating the repo doesn't contain a valid action definition.

3. **Empty repo with no content**: The repo has zero size (or null size) AND has no tags/releases AND meets one of the above criteria.

### Running the Cleanup

The cleanup can be run manually via the GitHub Actions workflow:

1. Go to the Actions tab in the repository
2. Select "Cleanup Invalid Repos" workflow
3. Click "Run workflow"
4. Configure the options:
   - **numberOfReposToDo**: Number of repos to process (default: 10)
   - **dryRun**: Set to `true` to preview what would be deleted without actually deleting (default: `true`)

The cleanup also runs automatically on a weekly schedule (Sundays at 2 AM UTC) in dry-run mode.

### Testing

Tests for the cleanup functionality are located in `tests/cleanup.Tests.ps1` and can be run using Pester:

```powershell
Invoke-Pester -Path ./tests/cleanup.Tests.ps1
```
## DB State Overviews

These two daily workflows generate a step summary you can view directly to see the current state of the database:

| Workflow | What it shows | Latest runs |
|----------|--------------|-------------|
| **Environment State Documentation** | Coverage %, freshness, delta marketplace vs tracked, mirror & sync health | [📊 View runs](https://github.com/rajbos/actions-marketplace-checks/actions/workflows/environment-state.yml) |
| **Generate Report** | Action type breakdown, vulnerability counts, Node/Docker versions | [📊 View runs](https://github.com/rajbos/actions-marketplace-checks/actions/workflows/report.yml) |

> Click a "View runs" link → open the most recent run → scroll to the **Summary** tab to see the latest stats.

## Workflows

This repository includes several automated workflows:

- **[Analyze](.github/workflows/analyze.yml)**: Forks new action repositories and collects repo data (runs hourly)
- **[Enable Dependabot](.github/workflows/dependabot-updates.yml)**: Automatically enables Dependabot on mirrored repositories to detect security vulnerabilities
- **[Update Mirrors](.github/workflows/update-forks.yml)**: Automatically syncs all mirrored repositories with their upstream sources (runs every 15 minutes)
- **[Generate Report](.github/workflows/report.yml)**: Generates reports on action types, versions, and security status (runs daily)
- **[Environment State Documentation](.github/workflows/environment-state.yml)**: Documents the current state of the environment including coverage, freshness, and health metrics (runs daily at 10 AM UTC)
- **[Validate Status JSON Schema](.github/workflows/validate-status-schema.yml)**: Validates the schema of status.json to detect changes in data structure (runs every Friday at 9 AM UTC). Set the repository variable `SCHEMA_CHECK_VERSION` to `typescript` to run the TypeScript version, or to `powershell` (the default) to go back
- **[Semver Check](.github/workflows/semver-check.yml)**: Validates semantic versioning compliance for top GitHub Actions using the GitHubActionVersioning module (runs weekly on Mondays at 9 AM UTC)

### Status JSON Schema Validation

The Validate Status JSON Schema workflow ensures the structure of `status.json` remains consistent and alerts maintainers when schema changes are detected. This workflow:

1. **Downloads status.json** from Azure Blob Storage
2. **Validates each object** against the expected schema defined in the validation script
3. **Reports warnings** for minor inconsistencies (e.g., missing optional fields)
4. **Fails the workflow** if critical schema violations are detected (e.g., wrong data types)

The workflow runs automatically every Friday and can also be triggered manually for testing. If the workflow fails, it indicates that the data structure has changed and dependent scripts may need to be updated.

#### Running the Validation

To run the validation manually:

1. Go to the Actions tab in the repository
2. Select "Validate Status JSON Schema" workflow
3. Click "Run workflow"

Tests for the validation functionality are located in `tests/validateStatusSchema.Tests.ps1` and can be run using Pester:

```powershell
Invoke-Pester -Path ./tests/validateStatusSchema.Tests.ps1
```

### Semver Check

The Semver Check workflow validates semantic versioning compliance for the top GitHub Actions in the marketplace using the [GitHubActionVersioning module](https://github.com/jessehouwing/actions-semver-checker). This workflow:

1. **Selects Top Actions**: Identifies the top 5 most recently updated actions, prioritizing verified organizations (actions, github, microsoft, azure, docker)
2. **Installs GitHubActionVersioning**: Downloads and installs the PowerShell module for semver validation
3. **Runs Validation**: Executes `Test-GitHubActionVersioning` for each selected action
4. **Generates Report**: Creates a detailed summary showing:
   - Actions without issues (all checks passed)
   - Actions with issues (semver violations, warnings)
   - Actions with errors (validation failures)
5. **Uploads Results**: Saves validation results as a JSON artifact for further analysis

The workflow runs automatically every Monday at 9 AM UTC and can also be triggered manually.

#### Running the Semver Check

To run the semver check manually:

1. Go to the Actions tab in the repository
2. Select "Semver Check" workflow
3. Click "Run workflow"
4. Optionally, specify the number of actions to check (default: 5)

The workflow will generate a summary report in the GitHub Actions step summary showing which actions passed validation and which have issues that need attention.

### Mirror Sync Behavior

The Update Mirrors workflow maintains synchronized copies of upstream GitHub Actions repositories. When syncing:

1. **Normal Sync**: If changes can be merged cleanly, the mirror is updated via a standard merge
2. **Merge Conflicts**: When a merge conflict is detected, the mirror is **force updated** to match the upstream repository exactly
   - The upstream repository is always considered the source of truth
   - Conflicts are resolved by resetting the mirror to the upstream state using `git reset --hard`
   - A force push is used to update the mirror repository
   - This ensures mirrors never become out of sync due to conflicts

This force update behavior ensures that mirrors remain accurate copies of their upstream sources, even when there are conflicting changes.

### Environment State Documentation

The Environment State Documentation workflow provides a comprehensive overview of the system's current state:

- **Delta Analysis**: Shows the difference between actions in the marketplace (actions.json) and tracked actions (status.json)
- **Mirror Status**: Reports on repos with valid mirrors, forks, and sync status
- **Sync Activity**: Tracks repos synced in the last 7 days and 30 days, identifying repos needing updates
- **Repo Info Status**: Monitors collection of tags, releases, repo info, and action types
- **Action Type Breakdown**: Categorizes actions by type (Node, Docker, Composite, etc.)
- **Health Metrics**: Provides coverage, freshness, and completion percentages with status indicators
- **Summary**: Quick overview of key statistics and pending work

The workflow runs daily and generates a detailed report in the GitHub Actions step summary.

The dataset is scraped in this repo: [rajbos/github-azure-devops-marketplace-extension-news](https://github.com/rajbos/github-azure-devops-marketplace-extension-news)
