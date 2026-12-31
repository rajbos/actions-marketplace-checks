const test = require('node:test');
const assert = require('node:assert');

const {
  uploadActions,
  trimTagInfoToLatest,
  trimReleaseInfoToLatest,
  compareTagStringsDesc,
  parseSemverLike,
  needsUpdate,
  immutableReleaseObservationsChanged,
  immutableReleaseObservationsCheckedAtChanged,
  immutableReleaseCoverageChanged,
  immutableReleasePolicyChanged,
  activityFieldsChanged,
  canUploadWithoutDependentLoss,
  canUploadWithoutActivityLoss,
  buildActionData,
  listExistingActions
} = require('../src/upload-to-api');

test('dependent observations trigger uploads without a repository update, but unknown values do not', () => {
  const existing = { owner: 'o', name: 'n', repoInfo: { updated_at: '2025-01-01T00:00:00Z' } };
  const observed = { ...existing, dependents: { dependents: '0', dependentsLastUpdated: '2025-01-02T00:00:00Z' } };
  assert.strictEqual(needsUpdate(existing, observed), true);
  assert.deepStrictEqual(buildActionData(observed).dependents, observed.dependents);
  assert.strictEqual(needsUpdate(observed, observed), false);
  assert.strictEqual(needsUpdate(observed, { ...existing, dependents: { dependents: '', dependentsLastUpdated: '2025-01-03T00:00:00Z' } }), false);
  assert.strictEqual(needsUpdate(observed, existing), false);
  const refreshed = { ...observed, dependents: { ...observed.dependents, dependentsLastUpdated: '2025-01-03T00:00:00Z' } };
  assert.strictEqual(needsUpdate(observed, refreshed), true);
  assert.deepStrictEqual(buildActionData(existing, observed).dependents, observed.dependents);
  assert.deepStrictEqual(buildActionData({ ...existing, dependents: { dependents: '' } }, observed).dependents, observed.dependents);
  assert.strictEqual('dependents' in buildActionData({ ...existing, dependents: { dependents: '' } }), false);
  assert.deepStrictEqual(buildActionData(refreshed, observed).dependents, refreshed.dependents);
  assert.strictEqual(canUploadWithoutDependentLoss(existing, false), false);
  assert.strictEqual(canUploadWithoutDependentLoss(existing, true), true);
  assert.strictEqual(canUploadWithoutDependentLoss(observed, false), true);
});

test('parseSemverLike parses basic v-prefixed tags', () => {
  const parsed = parseSemverLike('v3.2.1');
  assert.deepStrictEqual(parsed, { major: 3, minor: 2, patch: 1, prerelease: '' });
});

test('compareTagStringsDesc orders semver tags newest first', () => {
  const tags = ['v1.0.0', 'v1.2.0', 'v1.1.5'];
  const sorted = tags.slice().sort(compareTagStringsDesc);
  assert.deepStrictEqual(sorted, ['v1.2.0', 'v1.1.5', 'v1.0.0']);
});

test('trimTagInfoToLatest keeps latest 10 object tags by semver', () => {
  const actionData = {
    tagInfo: [
      { tag: 'v1.0.0' },
      { tag: 'v1.1.0' },
      { tag: 'v1.2.0' },
      { tag: 'v1.3.0' },
      { tag: 'v1.4.0' },
      { tag: 'v1.5.0' },
      { tag: 'v1.6.0' },
      { tag: 'v1.7.0' },
      { tag: 'v1.8.0' },
      { tag: 'v1.9.0' },
      { tag: 'v2.0.0' },
      { tag: 'v2.1.0' }
    ]
  };

  trimTagInfoToLatest(actionData, 10);

  assert.strictEqual(actionData.tagInfo.length, 10);
  assert.deepStrictEqual(
    actionData.tagInfo.map(t => t.tag),
    ['v2.1.0', 'v2.0.0', 'v1.9.0', 'v1.8.0', 'v1.7.0', 'v1.6.0', 'v1.5.0', 'v1.4.0', 'v1.3.0', 'v1.2.0']
  );
});

test('trimTagInfoToLatest keeps latest 10 string tags by semver or alphabet', () => {
  const actionData = {
    tagInfo: ['v0', 'v0.0.1', 'v0.0.2', 'v0.0.3', 'v0.0.4', 'v0.0.5', 'v0.0.6', 'v0.0.7', 'v0.0.8', 'v1', 'v1.0.0', 'v1.0.1', 'v1.0.2', 'v1.0.3', 'v1.0.4', 'v1.0.5']
  };

  trimTagInfoToLatest(actionData, 10);

  assert.strictEqual(actionData.tagInfo.length, 10);
  // Should prefer the higher semver tags (v1.x) and drop the oldest (v0)
  assert.ok(actionData.tagInfo.includes('v1.0.5'));
  assert.ok(!actionData.tagInfo.includes('v0'));
});

test('trimTagInfoToLatest filters out +run* tags and prefers SemVer', () => {
  const actionData = {
    tagInfo: [
      '+run2368-attempt1',
      '+run2367-attempt1',
      '+run2366-attempt1',
      'v1.0.0',
      'v1.0.1',
      'v1.1.0',
      '+run1000-attempt2'
    ]
  };

  trimTagInfoToLatest(actionData, 3);

  // Should keep only SemVer tags, dropping the +run* noise
  actionData.tagInfo.forEach(t => {
    if (typeof t === 'string') {
      if (t.startsWith('+run')) throw new Error('Noise tag should have been filtered');
    } else if (t && typeof t === 'object' && t.tag) {
      if (String(t.tag).startsWith('+run')) throw new Error('Noise tag should have been filtered');
    }
  });

  // And prefer the highest SemVer tags
  const names = actionData.tagInfo.map(x => (typeof x === 'string' ? x : x.tag));
  // Expect top 3 semver tags by desc
  if (names.length !== 3) throw new Error('Expected 3 tags after trimming');
  if (names[0] !== 'v1.1.0') throw new Error('Expected v1.1.0 to be first');
  if (names[1] !== 'v1.0.1') throw new Error('Expected v1.0.1 to be second');
  if (names[2] !== 'v1.0.0') throw new Error('Expected v1.0.0 to be third');
});

test('trimReleaseInfoToLatest filters out +run* releases and prefers SemVer', () => {
  const actionData = {
    releaseInfo: [
      { tag_name: '+run2368-attempt1', name: 'Run 2368' },
      { tag_name: '+run2367-attempt1', name: 'Run 2367' },
      { tag_name: 'v1.0.0', name: 'Release 1.0.0' },
      { tag_name: 'v1.0.1', name: 'Release 1.0.1' },
      { tag_name: 'v1.1.0', name: 'Release 1.1.0' },
      { tag_name: '+run1000-attempt2', name: 'Run 1000' }
    ]
  };

  trimReleaseInfoToLatest(actionData, 3);

  // Should remove all +run* noise releases
  actionData.releaseInfo.forEach(r => {
    const tagName = r.tag_name || r.name || '';
    if (tagName.startsWith('+run')) throw new Error('Noise release should have been filtered');
  });

  // Should keep top 3 SemVer releases in desc order
  if (actionData.releaseInfo.length !== 3) throw new Error('Expected 3 releases after trimming');
  if (actionData.releaseInfo[0].tag_name !== 'v1.1.0') throw new Error('Expected v1.1.0 first');
  if (actionData.releaseInfo[1].tag_name !== 'v1.0.1') throw new Error('Expected v1.0.1 second');
  if (actionData.releaseInfo[2].tag_name !== 'v1.0.0') throw new Error('Expected v1.0.0 third');
});

test('immutableReleaseObservationsChanged is false when both histories are empty/absent', () => {
  const existing = { repoInfo: { updated_at: '2024-01-01T00:00:00Z' } };
  const candidate = { repoInfo: { updated_at: '2024-01-01T00:00:00Z' } };
  assert.strictEqual(immutableReleaseObservationsChanged(existing, candidate), false);
});

test('example implementation evidence is uploaded even when repoInfo is unchanged', () => {
  const existing = { repoInfo: { updated_at: '2024-01-01T00:00:00Z' }, actionType: { actionType: 'Node' } };
  const inspection = { version: 1, status: 'match', sourceCommit: 'abc' };
  const candidate = { ...existing, actionType: { ...existing.actionType, exampleImplementation: inspection } };
  assert.strictEqual(needsUpdate(existing, candidate), true);
  assert.deepStrictEqual(buildActionData(candidate).actionType.exampleImplementation, inspection);
  assert.strictEqual(needsUpdate(candidate, JSON.parse(JSON.stringify(candidate))), false);
});

test('immutableReleaseObservationsChanged is true when the candidate has appended a new observation', () => {
  const existing = {
    immutableReleaseObservations: [
      { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'unknown', status: 'present', observedAt: '2024-01-01T00:00:00Z' }
    ]
  };
  const candidate = {
    immutableReleaseObservations: [
      { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'unknown', status: 'present', observedAt: '2024-01-01T00:00:00Z' },
      { releaseId: 2, tagName: 'v2.0.0', immutabilityState: 'unknown', status: 'present', observedAt: '2024-02-01T00:00:00Z' }
    ]
  };
  assert.strictEqual(immutableReleaseObservationsChanged(existing, candidate), true);
});

test('immutableReleaseObservationsChanged is false when the history is identical', () => {
  const observations = [
    { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'immutable', status: 'present', observedAt: '2024-01-01T00:00:00Z' }
  ];
  const existing = { immutableReleaseObservations: observations };
  const candidate = { immutableReleaseObservations: JSON.parse(JSON.stringify(observations)) };
  assert.strictEqual(immutableReleaseObservationsChanged(existing, candidate), false);
});

test('immutableReleaseObservationsChanged is true when a release is newly marked deleted', () => {
  const existing = {
    immutableReleaseObservations: [
      { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'immutable', status: 'present', observedAt: '2024-01-01T00:00:00Z' }
    ]
  };
  const candidate = {
    immutableReleaseObservations: [
      { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'immutable', status: 'present', observedAt: '2024-01-01T00:00:00Z' },
      { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'immutable', status: 'deleted', observedAt: '2024-03-01T00:00:00Z' }
    ]
  };
  assert.strictEqual(immutableReleaseObservationsChanged(existing, candidate), true);
});

test('immutableReleaseObservationsChanged is true on a timestamp-only refresh (identical releases, newer checked-at)', () => {
  // A successful 30-day scan that finds the exact same releases and coverage
  // must still be treated as a change - otherwise the API's last-checked
  // timestamp would go stale forever once the content itself stops changing.
  const observations = [
    { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'immutable', status: 'present', observedAt: '2024-01-01T00:00:00Z' }
  ];
  const existing = { immutableReleaseObservations: observations, immutableReleaseObservationsCheckedAt: '2024-01-01T00:00:00Z' };
  const candidate = { immutableReleaseObservations: JSON.parse(JSON.stringify(observations)), immutableReleaseObservationsCheckedAt: '2024-02-01T00:00:00Z' };
  assert.strictEqual(immutableReleaseObservationsChanged(existing, candidate), true);
});

test('immutableReleaseObservationsCheckedAtChanged is false when both sides are absent', () => {
  assert.strictEqual(immutableReleaseObservationsCheckedAtChanged({}, {}), false);
});

test('immutableReleaseObservationsCheckedAtChanged is false when the timestamp is identical', () => {
  const existing = { immutableReleaseObservationsCheckedAt: '2024-01-01T00:00:00Z' };
  const candidate = { immutableReleaseObservationsCheckedAt: '2024-01-01T00:00:00Z' };
  assert.strictEqual(immutableReleaseObservationsCheckedAtChanged(existing, candidate), false);
});

test('immutableReleaseObservationsCheckedAtChanged is true when the timestamp advances', () => {
  const existing = { immutableReleaseObservationsCheckedAt: '2024-01-01T00:00:00Z' };
  const candidate = { immutableReleaseObservationsCheckedAt: '2024-02-01T00:00:00Z' };
  assert.strictEqual(immutableReleaseObservationsCheckedAtChanged(existing, candidate), true);
});

test('immutableReleaseObservationsCheckedAtChanged is true when it goes from absent to present', () => {
  const existing = {};
  const candidate = { immutableReleaseObservationsCheckedAt: '2024-02-01T00:00:00Z' };
  assert.strictEqual(immutableReleaseObservationsCheckedAtChanged(existing, candidate), true);
});

test('needsUpdate returns true when repoInfo.updated_at is unchanged but immutableReleaseObservations grew', () => {
  const existing = {
    repoInfo: { updated_at: '2024-01-01T00:00:00Z' },
    immutableReleaseObservations: [
      { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'unknown', status: 'present', observedAt: '2024-01-01T00:00:00Z' }
    ]
  };
  const candidate = {
    repoInfo: { updated_at: '2024-01-01T00:00:00Z' },
    immutableReleaseObservations: [
      { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'unknown', status: 'present', observedAt: '2024-01-01T00:00:00Z' },
      { releaseId: 2, tagName: 'v2.0.0', immutabilityState: 'unknown', status: 'present', observedAt: '2024-02-01T00:00:00Z' }
    ]
  };
  assert.strictEqual(needsUpdate(existing, candidate), true);
});

test('needsUpdate returns false when repoInfo.updated_at and immutableReleaseObservations are both unchanged', () => {
  const observations = [
    { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'unknown', status: 'present', observedAt: '2024-01-01T00:00:00Z' }
  ];
  const existing = { repoInfo: { updated_at: '2024-01-01T00:00:00Z' }, immutableReleaseObservations: observations };
  const candidate = { repoInfo: { updated_at: '2024-01-01T00:00:00Z' }, immutableReleaseObservations: JSON.parse(JSON.stringify(observations)) };
  assert.strictEqual(needsUpdate(existing, candidate), false);
});

test('needsUpdate still returns true on a repoInfo.updated_at change regardless of observations', () => {
  const existing = { repoInfo: { updated_at: '2024-01-01T00:00:00Z' } };
  const candidate = { repoInfo: { updated_at: '2024-06-01T00:00:00Z' } };
  assert.strictEqual(needsUpdate(existing, candidate), true);
});

test('needsUpdate returns true on a timestamp-only 30-day release scan (identical releases, same repoInfo.updated_at)', () => {
  const observations = [
    { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'immutable', status: 'present', observedAt: '2024-01-01T00:00:00Z' }
  ];
  const existing = {
    repoInfo: { updated_at: '2024-01-01T00:00:00Z' },
    immutableReleaseObservations: observations,
    immutableReleaseObservationsCheckedAt: '2024-01-01T00:00:00Z'
  };
  const candidate = {
    repoInfo: { updated_at: '2024-01-01T00:00:00Z' },
    immutableReleaseObservations: JSON.parse(JSON.stringify(observations)),
    immutableReleaseObservationsCheckedAt: '2024-02-01T00:00:00Z'
  };
  assert.strictEqual(needsUpdate(existing, candidate), true);
});

test('immutableReleaseCoverageChanged is false when both sides lack coverage', () => {
  assert.strictEqual(immutableReleaseCoverageChanged({}, {}), false);
});

test('immutableReleaseCoverageChanged is true when coverage goes from absent to present', () => {
  const existing = {};
  const candidate = { immutableReleaseCoverage: { releasesConsidered: 1, immutableCount: 1, knownCount: 1, unknownCount: 0, latestReleaseImmutable: 'immutable', summary: '1 of 1 known releases immutable (last 1; 0 unknown)' } };
  assert.strictEqual(immutableReleaseCoverageChanged(existing, candidate), true);
});

test('immutableReleaseCoverageChanged is false when coverage is identical', () => {
  const coverage = { releasesConsidered: 1, immutableCount: 1, knownCount: 1, unknownCount: 0, latestReleaseImmutable: 'immutable', summary: '1 of 1 known releases immutable (last 1; 0 unknown)' };
  const existing = { immutableReleaseCoverage: coverage };
  const candidate = { immutableReleaseCoverage: JSON.parse(JSON.stringify(coverage)) };
  assert.strictEqual(immutableReleaseCoverageChanged(existing, candidate), false);
});

test('needsUpdate returns true when an existing API record with identical observation history is missing coverage that the candidate now has (issue #266 rollout)', () => {
  const observations = [
    { releaseId: 1, tagName: 'v1.0.0', immutabilityState: 'immutable', status: 'present', observedAt: '2024-01-01T00:00:00Z' }
  ];
  const existing = { repoInfo: { updated_at: '2024-01-01T00:00:00Z' }, immutableReleaseObservations: observations };
  const candidate = {
    repoInfo: { updated_at: '2024-01-01T00:00:00Z' },
    immutableReleaseObservations: JSON.parse(JSON.stringify(observations)),
    immutableReleaseCoverage: { releasesConsidered: 1, immutableCount: 1, knownCount: 1, unknownCount: 0, latestReleaseImmutable: 'immutable', summary: '1 of 1 known releases immutable (last 1; 0 unknown)' }
  };
  assert.strictEqual(needsUpdate(existing, candidate), true);
});

// buildActionData - issue #267: surfacing immutable-release policy/coverage/summary
// fields (and the release-integrity context added to observations) through the
// marketplace API payload.

test('buildActionData passes through the "enabled" immutable-release policy with its provenance', () => {
  const action = {
    owner: 'test-owner',
    name: 'test-repo',
    immutableReleasePolicy: 'enabled',
    immutableReleasePolicyCheckedAt: '2025-01-10T16:00:00.000Z',
    immutableReleasePolicySource: 'GET /repos/{owner}/{repo}',
    immutableReleasePolicyChangedAt: '2024-06-01T00:00:00.000Z'
  };

  const actionData = buildActionData(action);

  assert.strictEqual(actionData.immutableReleasePolicy, 'enabled');
  assert.strictEqual(actionData.immutableReleasePolicyCheckedAt, '2025-01-10T16:00:00.000Z');
  assert.strictEqual(actionData.immutableReleasePolicySource, 'GET /repos/{owner}/{repo}');
  assert.strictEqual(actionData.immutableReleasePolicyChangedAt, '2024-06-01T00:00:00.000Z');
  // No reason expected when the policy is known, not unknown
  assert.strictEqual(actionData.immutableReleasePolicyReason, undefined);
});

test('buildActionData passes through the "disabled" immutable-release policy', () => {
  const action = {
    owner: 'test-owner',
    name: 'test-repo',
    immutableReleasePolicy: 'disabled',
    immutableReleasePolicyCheckedAt: '2025-01-10T16:00:00.000Z'
  };

  const actionData = buildActionData(action);

  assert.strictEqual(actionData.immutableReleasePolicy, 'disabled');
});

test('buildActionData passes through the "unknown" immutable-release policy together with its reason', () => {
  const action = {
    owner: 'test-owner',
    name: 'test-repo',
    immutableReleasePolicy: 'unknown',
    immutableReleasePolicyCheckedAt: '2025-01-10T16:00:00.000Z',
    immutableReleasePolicyReason: 'field_not_present_in_api_response'
  };

  const actionData = buildActionData(action);

  assert.strictEqual(actionData.immutableReleasePolicy, 'unknown');
  assert.strictEqual(actionData.immutableReleasePolicyReason, 'field_not_present_in_api_response');
});

test('buildActionData omits immutable-release policy fields entirely when never checked', () => {
  const action = { owner: 'test-owner', name: 'test-repo' };

  const actionData = buildActionData(action);

  assert.strictEqual('immutableReleasePolicy' in actionData, false);
  assert.strictEqual('immutableReleasePolicyCheckedAt' in actionData, false);
  assert.strictEqual('immutableReleasePolicyReason' in actionData, false);
  assert.strictEqual('immutableReleasePolicySource' in actionData, false);
  assert.strictEqual('immutableReleasePolicyChangedAt' in actionData, false);
});

test('buildActionData passes through immutableReleaseCoverage with mixed known/unknown counts', () => {
  const action = {
    owner: 'test-owner',
    name: 'test-repo',
    immutableReleaseCoverage: {
      releasesConsidered: 10,
      immutableCount: 7,
      notImmutableCount: 1,
      unknownCount: 2,
      knownCount: 8,
      latestReleaseImmutable: 'immutable',
      summary: '7 of 8 known releases immutable (last 10; 2 unknown)'
    }
  };

  const actionData = buildActionData(action);

  assert.deepStrictEqual(actionData.immutableReleaseCoverage, action.immutableReleaseCoverage);
});

test('buildActionData passes through the composed immutableReleaseSummary string', () => {
  const action = {
    owner: 'test-owner',
    name: 'test-repo',
    immutableReleaseSummary: 'Enabled; 7 of 8 known releases immutable (last 10; 2 unknown)'
  };

  const actionData = buildActionData(action);

  assert.strictEqual(actionData.immutableReleaseSummary, 'Enabled; 7 of 8 known releases immutable (last 10; 2 unknown)');
});

test('buildActionData passes through release-integrity fields on observations without trimming the history', () => {
  const observations = [
    {
      releaseId: 1,
      tagName: 'v1.0.0',
      publishedAt: '2024-01-01T00:00:00Z',
      immutabilityState: 'unknown',
      status: 'present',
      observedAt: '2024-01-10T00:00:00Z',
      source: 'GET /repos/{owner}/{repo}/releases',
      releaseTargetCommitish: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
      resolvedCommitSha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
      tagReleaseMismatch: false
    }
  ];
  const action = { owner: 'test-owner', name: 'test-repo', immutableReleaseObservations: observations };

  const actionData = buildActionData(action);

  assert.deepStrictEqual(actionData.immutableReleaseObservations, observations);
});

test('buildActionData never collapses the three policy states into a boolean', () => {
  const policies = ['enabled', 'disabled', 'unknown'];
  for (const policy of policies) {
    const actionData = buildActionData({ owner: 'o', name: 'n', immutableReleasePolicy: policy });
    assert.strictEqual(actionData.immutableReleasePolicy, policy);
    assert.notStrictEqual(typeof actionData.immutableReleasePolicy, 'boolean');
  }
});

test('immutableReleasePolicyChanged is false when all policy/summary fields are identical', () => {
  const existing = {
    immutableReleasePolicy: 'enabled',
    immutableReleasePolicyCheckedAt: '2025-01-10T00:00:00Z',
    immutableReleaseSummary: 'Enabled; 7 of 8 known releases immutable (last 10; 2 unknown)'
  };
  const candidate = { ...existing };
  assert.strictEqual(immutableReleasePolicyChanged(existing, candidate), false);
});

test('immutableReleasePolicyChanged is true when the policy flips from unknown to enabled', () => {
  const existing = { immutableReleasePolicy: 'unknown', immutableReleasePolicyCheckedAt: '2025-01-01T00:00:00Z' };
  const candidate = { immutableReleasePolicy: 'enabled', immutableReleasePolicyCheckedAt: '2025-02-01T00:00:00Z' };
  assert.strictEqual(immutableReleasePolicyChanged(existing, candidate), true);
});

test('immutableReleasePolicyChanged is true when immutableReleaseSummary is recomputed', () => {
  const existing = { immutableReleaseSummary: 'Enabled; 5 of 5 known releases immutable (last 5; 0 unknown)' };
  const candidate = { immutableReleaseSummary: 'Enabled; 6 of 6 known releases immutable (last 6; 0 unknown)' };
  assert.strictEqual(immutableReleasePolicyChanged(existing, candidate), true);
});

test('needsUpdate returns true on a policy-only refresh even when repoInfo.updated_at and observations are unchanged', () => {
  // A policy/summary refresh (issue #264/#267) runs on its own 30-day cadence and
  // does not touch repoInfo.updated_at, which only reflects the upstream repo
  // being pushed to - so needsUpdate must not rely on that signal alone here.
  const existing = {
    repoInfo: { updated_at: '2024-01-01T00:00:00Z' },
    immutableReleasePolicy: 'unknown',
    immutableReleasePolicyCheckedAt: '2024-01-01T00:00:00Z',
    immutableReleaseSummary: 'Unknown; no recent-release coverage available'
  };
  const candidate = {
    repoInfo: { updated_at: '2024-01-01T00:00:00Z' },
    immutableReleasePolicy: 'enabled',
    immutableReleasePolicyCheckedAt: '2024-02-01T00:00:00Z',
    immutableReleaseSummary: 'Enabled; no recent-release coverage available'
  };
  assert.strictEqual(needsUpdate(existing, candidate), true);
});

const activity = {
  updated_at: '2026-11-25T00:00:00Z',
  last_commit_at: '2026-12-23T10:00:00Z',
  latest_tag_name: 'v1.2.0',
  latest_tag_at: '2026-12-23T11:00:00Z'
};
const withRepoInfo = repoInfo => ({ owner: 'o', name: 'n', repoInfo });

test('needsUpdate uploads new or changed activity fields when updated_at is unchanged', () => {
  const candidate = withRepoInfo(activity);
  assert.strictEqual(needsUpdate(withRepoInfo({ updated_at: activity.updated_at }), candidate), true);
  for (const [field, old] of [
    ['last_commit_at', '2026-01-01T00:00:00Z'],
    ['latest_tag_name', 'v1.1.0'],
    ['latest_tag_at', '2026-01-01T00:00:00Z'],
    ['latest_tag_at', null]
  ]) {
    assert.strictEqual(needsUpdate(withRepoInfo({ ...activity, [field]: old }), candidate), true, field);
  }
});

test('activity fields do not cause repeated uploads once stored', () => {
  for (const repoInfo of [
    activity,
    { ...activity, latest_tag_name: null, latest_tag_at: null },
    { ...activity, last_commit_at: 'not-a-date' },
    { updated_at: activity.updated_at }
  ]) {
    const stored = JSON.parse(JSON.stringify(buildActionData(withRepoInfo(repoInfo))));
    assert.strictEqual(needsUpdate(stored, buildActionData(withRepoInfo(repoInfo), stored)), false);
  }
  const sameInstant = { ...activity, last_commit_at: '2026-12-23T12:00:00.0000000+02:00' };
  assert.strictEqual(needsUpdate(withRepoInfo(activity), withRepoInfo(sameInstant)), false);
});

test('missing or null candidate activity values are not a change', () => {
  const existing = withRepoInfo(activity);
  assert.strictEqual(needsUpdate(existing, withRepoInfo({ updated_at: activity.updated_at })), false);
  assert.strictEqual(needsUpdate(existing, withRepoInfo({ ...activity, latest_tag_name: null, latest_tag_at: null })), false);
  assert.strictEqual(activityFieldsChanged(null, { owner: 'o', name: 'n' }), false);
});

test('buildActionData keeps stored activity values that the candidate has not collected', () => {
  const candidate = withRepoInfo({ updated_at: '2026-12-26T00:00:00Z', latest_tag_name: null, latest_tag_at: null });
  const result = buildActionData(candidate, withRepoInfo(activity)).repoInfo;
  assert.strictEqual(result.updated_at, '2026-12-26T00:00:00Z');
  assert.strictEqual(result.last_commit_at, activity.last_commit_at);
  assert.strictEqual(result.latest_tag_name, null);
  assert.strictEqual(result.latest_tag_at, null);
  assert.strictEqual('last_commit_at' in candidate.repoInfo, false);
  assert.strictEqual('last_commit_at' in buildActionData(candidate, null).repoInfo, false);
});

test('buildActionData keeps the whole stored repoInfo when the candidate has none', () => {
  const stored = withRepoInfo({ ...activity, archived: true, disabled: false, latest_release_published_at: '2026-12-01T00:00:00Z' });
  const result = buildActionData({ owner: 'o', name: 'n' }, stored);
  assert.deepStrictEqual(result.repoInfo, stored.repoInfo);
  assert.strictEqual(needsUpdate(stored, result), false);
  assert.strictEqual('repoInfo' in buildActionData({ owner: 'o', name: 'n' }), false);
});

test('without the API list only candidates with all activity fields can be uploaded', () => {
  const nullTags = withRepoInfo({ ...activity, latest_tag_name: null, latest_tag_at: null });
  const uncollected = withRepoInfo({ updated_at: activity.updated_at });
  assert.strictEqual(canUploadWithoutActivityLoss(withRepoInfo(activity), false), true);
  assert.strictEqual(canUploadWithoutActivityLoss(nullTags, false), true);
  assert.strictEqual(canUploadWithoutActivityLoss(uncollected, false), false);
  assert.strictEqual(canUploadWithoutActivityLoss({ owner: 'o', name: 'n' }, false), false);
  assert.strictEqual(canUploadWithoutActivityLoss(uncollected, true), true);
});

test('the reconciliation summary agrees with the upload decision', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const Module = require('node:module');

  const stored = withRepoInfo(activity);
  const uploads = [];
  const load = Module._load;
  // The client package is private and not installed for tests
  t.mock.method(Module, '_load', function (request, ...rest) {
    if (request !== '@devops-actions/actions-marketplace-client') return load.call(this, request, ...rest);
    return {
      ActionsMarketplaceClient: class {
        async upsertAction(action) { uploads.push(action); return { updated: true }; }
      }
    };
  });

  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [stored], nextCursor: null }));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-test-'));
  const file = path.join(dir, 'actions.json');
  fs.writeFileSync(file, JSON.stringify([{ owner: 'o', name: 'n' }]));
  const argv = process.argv;
  process.argv = ['node', 'upload-to-api.js', 'https://example.invalid', 'key', file];
  const lines = [];
  const log = t.mock.method(console, 'log', line => lines.push(String(line)));
  try {
    await uploadActions();
  } finally {
    log.mock.restore();
    process.argv = argv;
    fs.rmSync(dir, { recursive: true });
  }

  const delta = JSON.parse(lines[lines.indexOf('__DELTA_STATS_START__') + 1]);
  assert.strictEqual(uploads.length, 0);
  assert.strictEqual(delta.actionsNeedingUpdates, 0);
  assert.strictEqual(delta.actionsUpToDate, 1);
});

test('listExistingActions follows the cursor until the last page', async t => {
  const urls = [];
  const pages = [
    { items: [{ owner: 'a', name: '1' }], nextCursor: 'x+/=' },
    { items: [{ owner: 'b', name: '2' }], nextCursor: null }
  ];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    return Response.json(pages[urls.length - 1]);
  });

  const actions = await listExistingActions('https://example.invalid/');

  assert.deepStrictEqual(actions.map(a => a.name), ['1', '2']);
  assert.deepStrictEqual(urls, [
    'https://example.invalid/api/actions/list?limit=1000',
    'https://example.invalid/api/actions/list?limit=1000&cursor=x%2B%2F%3D'
  ]);
});

test('listExistingActions never returns a partial list', async t => {
  const first = () => Response.json({ items: [{ owner: 'a', name: '1' }], nextCursor: 'next' });
  const cases = [
    [() => new Response('', { status: 502 }), /HTTP 502 after \[1\]/],
    [() => Response.json({ error: 'x' }), /unexpected response/],
    [first, /same cursor twice/]
  ];
  for (const [second, expected] of cases) {
    let calls = 0;
    const mock = t.mock.method(globalThis, 'fetch', async () => (calls++ === 0 ? first() : second()));
    await assert.rejects(listExistingActions('https://example.invalid'), expected);
    mock.mock.restore();
  }
});

test('getActionsCount reads the total from the stats endpoint', async t => {
  const { getActionsCount } = require('../src/get-actions-count.js');
  const replies = [
    Response.json({ total: 40157 }),
    Response.json({}),
    new Response('', { status: 500 })
  ];
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => replies.shift());

  assert.strictEqual(await getActionsCount('https://example.invalid/'), 40157);
  assert.strictEqual(fetchMock.mock.calls[0].arguments[0], 'https://example.invalid/api/actions/stats');
  await assert.rejects(getActionsCount('https://example.invalid'), /no usable total/);
  await assert.rejects(getActionsCount('https://example.invalid'), /HTTP 500/);
});

// The API returns stored records with their keys sorted
function asStoredByApi(value) {
  if (Array.isArray(value)) return value.map(asStoredByApi);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, asStoredByApi(value[key])]));
  }
  return value;
}

function scannedAction() {
  return {
    owner: 'o',
    name: 'n',
    repoInfo: { updated_at: '2026-12-01T00:00:00Z', archived: false },
    actionType: { actionType: 'Node', exampleImplementation: { version: 1, status: 'unknown', evidence: [{ path: 'action.yml', gitBlobSha: 'abc' }] } },
    immutableReleaseObservations: [{ releaseId: 1, tagName: 'v1', immutabilityState: 'unknown' }],
    immutableReleaseObservationsCheckedAt: '2026-12-01T00:00:00Z',
    immutableReleaseCoverage: { releasesConsidered: 1, immutableCount: 0, unknownCount: 1 }
  };
}

test('needsUpdate ignores the key order of stored records', () => {
  const candidate = scannedAction();
  const stored = asStoredByApi(candidate);
  assert.notStrictEqual(JSON.stringify(stored), JSON.stringify(candidate));
  assert.strictEqual(needsUpdate(stored, candidate), false);
});

test('needsUpdate still sees a changed value or array order in records with another key order', () => {
  const stored = asStoredByApi(scannedAction());

  const observed = scannedAction();
  observed.immutableReleaseObservations[0].immutabilityState = 'immutable';
  assert.strictEqual(needsUpdate(stored, observed), true);

  const covered = scannedAction();
  covered.immutableReleaseCoverage.immutableCount = 1;
  assert.strictEqual(needsUpdate(stored, covered), true);

  const inspected = scannedAction();
  inspected.actionType.exampleImplementation.evidence[0].gitBlobSha = 'def';
  assert.strictEqual(needsUpdate(stored, inspected), true);

  const twoReleases = scannedAction();
  twoReleases.immutableReleaseObservations.push({ releaseId: 2, tagName: 'v2', immutabilityState: 'unknown' });
  const reordered = { ...twoReleases, immutableReleaseObservations: [...twoReleases.immutableReleaseObservations].reverse() };
  assert.strictEqual(needsUpdate(asStoredByApi(twoReleases), reordered), true);
});

test('needsUpdate compares the sent fields when updated_at is missing', () => {
  const candidate = scannedAction();
  delete candidate.repoInfo;
  // The list endpoint adds fields of its own, which are not part of the upload
  const stored = { ...asStoredByApi(candidate), etag: 'x', lastSyncedUtc: '2026-12-02T00:00:00Z' };
  assert.strictEqual(needsUpdate(stored, candidate), false);
  assert.strictEqual(needsUpdate(stored, { ...candidate, description: 'new' }), true);
  assert.strictEqual(needsUpdate(stored, { ...candidate, repoInfo: { updated_at: '2026-12-01T00:00:00Z' } }), true);
});
