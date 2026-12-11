# Example implementation inspection

`actionType.exampleImplementation` is optional, versioned inspection evidence,
not a boolean indicator that an action used a template. An absent field means
not yet inspected. Version 1 compares executable Git blobs at the upstream
repository's default-branch commit, not the marketplace's published release.
No code is executed. It checks Node 24 `runs.main` against the pinned bundled
entrypoints in `actions/typescript-action` and `actions/javascript-action`;
for `actions/hello-world-docker-action`, it checks both its root Dockerfile and
the `entrypoint.sh` copied and made executable by that Dockerfile. Only exact blob
matches qualify. Metadata, inputs, and repository names may differ, so a match
means the inspected implementation is identical, not that the whole repository
or action definition is identical. Hook-bearing definitions are unknown.

The object contains:

| Property | Meaning |
| --- | --- |
| `version` | Inspection algorithm/reference set version, currently `1`. |
| `status` | `match`, `inspected_nonmatch`, or `unknown`. |
| `reason` | Machine-readable explanation; `entrypoint_differs` is relative to the supported reference set. |
| `checkedAt` | UTC inspection time. |
| `sourceCommit` | Resolved upstream default-branch commit SHA, or null on failure. |
| `mirrorCommit` | Mirror synchronization marker at inspection time, if available. |
| `definitionPath`, `entrypointPath` | Paths inspected, when resolved. |
| `evidence` | Array of `{path, gitBlobSha}` for successfully inspected blobs. |
| `reference` | For matches, `{repository, commit, path}` identifying the pinned official reference. |

`inspected_nonmatch` only rules out exact matches against the applicable pinned
reference(s), not other revisions, other examples, modified copies, or hello
world implementations. Unsupported runtimes, nested action locations, missing
or unsafe paths, unavailable files, and API errors remain `unknown`. Each
reference is pinned in the implementation; expand or change that set only with
a version bump so results remain interpretable.

Inspection runs as part of ordinary selected repo-info work, and is refreshed
after a changed mirror commit or 30 days when that record is next selected.
It does not enqueue a dedicated backfill; unselected records remain uninspected,
and results can be stale. The upstream commit and mirror marker are separate:
the mirror need not represent the inspected default branch. The uploader
propagates changes inside `actionType` even when `repoInfo.updated_at` is
unchanged. No aggregate counts are created here.

Consumers must preserve the nested object in API storage and expose it in their
read model. Count only version-1 `match` records as exact matches to this narrow
reference set, report `inspected_nonmatch`, `unknown`, and absent/uninspected
separately, and show coverage and checked-at/source-commit context. Do not
extrapolate these values into a marketplace-wide total of all example actions.
