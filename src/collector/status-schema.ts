type RecordValue = Record<string, unknown>;

export interface SchemaFinding {
  severity: 'warning' | 'error';
  message: string;
}

function object(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : null;
}

function property(value: unknown, name: string): unknown {
  const record = object(value);
  if (!record) return undefined;
  const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : record[key];
}

function present(value: unknown): boolean { return value !== null && value !== undefined; }
function blank(value: unknown): boolean { return !present(value) || String(value).trim().length === 0; }
function typeName(value: unknown): string {
  if (typeof value === 'string') return 'String';
  if (typeof value === 'boolean') return 'Boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'Int64' : 'Double';
  if (Array.isArray(value)) return 'Object[]';
  return 'PSCustomObject';
}
function text(value: unknown): string {
  if (!present(value)) return '';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (Array.isArray(value)) return value.map(text).join(' ');
  if (object(value)) return '@{' + Object.entries(value as RecordValue).map(([key, item]) => `${key}=${text(item)}`).join('; ') + '}';
  return String(value);
}
function contains(values: readonly string[], value: unknown): boolean {
  return typeof value === 'string' && values.some((item) => item.toLowerCase() === value.toLowerCase());
}

function validDateString(value: string): boolean {
  const time = /^\s*(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d{1,7})?)?\s*(AM|PM)?\s*$/i.exec(value);
  if (time) {
    const hour = Number(time[1]), minute = Number(time[2]), second = Number(time[3] ?? 0);
    return minute < 60 && second < 60 && (time[4] ? hour >= 1 && hour <= 12 : hour < 24);
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ].*)?$/.exec(value);
  if (iso) {
    const year = Number(iso[1]), month = Number(iso[2]), day = Number(iso[3]);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (!year || month < 1 || month > 12 || day < 1 || day > days[month - 1]!) return false;
  }
  return Number.isFinite(Date.parse(value));
}

function powershellJsonDate(value: unknown): string | null {
  // ConvertFrom-Json materializes ISO timestamps as DateTime before the legacy format check.
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?(?:Z|([+-])(\d{2}):(\d{2}))?$/i.exec(value);
  if (!match) return null;
  const yearValue = Number(match[1]);
  const monthValue = Number(match[2]);
  const dayValue = Number(match[3]);
  const hourValue = Number(match[4]);
  const minuteValue = Number(match[5]);
  const secondValue = Number(match[6]);
  const leap = yearValue % 4 === 0 && (yearValue % 100 !== 0 || yearValue % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (!yearValue || monthValue < 1 || monthValue > 12 || dayValue < 1 || dayValue > days[monthValue - 1]! ||
      hourValue > 24 || minuteValue > 59 || secondValue > 59 ||
      (hourValue === 24 && (minuteValue !== 0 || secondValue !== 0 || Number(match[7] ?? 0) !== 0)) ||
      Number(match[9] ?? 0) > 14 || Number(match[10] ?? 0) > 59 ||
      (Number(match[9] ?? 0) === 14 && Number(match[10] ?? 0) !== 0)) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  const utc = /Z$/i.test(value);
  const pad = (number: number) => String(number).padStart(2, '0');
  const year = utc ? parsed.getUTCFullYear() : parsed.getFullYear();
  const month = (utc ? parsed.getUTCMonth() : parsed.getMonth()) + 1;
  const day = utc ? parsed.getUTCDate() : parsed.getDate();
  const hour = utc ? parsed.getUTCHours() : parsed.getHours();
  const minute = utc ? parsed.getUTCMinutes() : parsed.getMinutes();
  const second = utc ? parsed.getUTCSeconds() : parsed.getSeconds();
  return `${pad(month)}/${pad(day)}/${String(year).padStart(4, '0')} ${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

export function validateStatusAction(value: unknown, index: number): SchemaFinding[] {
  const action = object(value);
  if (!action) throw new Error(`Object ${index} is not a JSON object`);
  const findings: SchemaFinding[] = [];
  const name = text(property(action, 'name'));
  const prefix = `Object ${index} (${name}): `;
  const warn = (message: string) => findings.push({ severity: 'warning', message: prefix + message });
  const error = (message: string) => findings.push({ severity: 'error', message: prefix + message });
  const get = (field: string) => property(action, field);
  for (const field of ['owner', 'name']) {
    if (!get(field)) findings.push({ severity: 'warning', message: `Object ${index}: Missing '${field}' field` });
  }
  const actionType = get('actionType');
  if (present(actionType)) {
    if (object(actionType)) {
      const scan = property(actionType, 'containerScan');
      if (present(scan)) {
        if (object(scan)) {
          for (const field of ['critical', 'high', 'lastScanned']) {
            if (!present(property(scan, field))) warn(`actionType.containerScan missing '${field}' field`);
          }
        } else error(`actionType.containerScan should be object, found: ${typeName(scan)}`);
      }
    } else if (typeof actionType !== 'string') warn(`actionType should be object or string, found: ${typeName(actionType)}`);
  }
  const repoInfo = get('repoInfo');
  if (present(repoInfo)) {
    if (object(repoInfo)) {
      const updated = property(repoInfo, 'updated_at');
      const convertedDate = powershellJsonDate(updated);
      if (convertedDate !== null || present(updated) && !/^\d{4}-\d{2}-\d{2}/.test(text(updated))) {
        warn(`repoInfo.updated_at has unexpected format: ${convertedDate ?? text(updated)}`);
      }
      // The upstream activity dates are optional: absent and null are both valid.
      for (const field of ['last_commit_at', 'latest_tag_at']) {
        const date = property(repoInfo, field);
        if (present(date) && !/^\d{4}-\d{2}-\d{2}/.test(text(date))) warn(`repoInfo.${field} has unexpected format: ${text(date)}`);
      }
      const tagName = property(repoInfo, 'latest_tag_name');
      if (present(tagName) && typeof tagName !== 'string') warn(`repoInfo.latest_tag_name should be string, found: ${typeName(tagName)}`);
    } else warn(`repoInfo should be object, found: ${typeName(repoInfo)}`);
  }
  const immutable = get('immutableReleases');
  if (present(immutable)) {
    if (object(immutable)) {
      if (!present(property(immutable, 'enabled'))) warn("immutableReleases missing 'enabled' field");
    } else warn(`immutableReleases should be object, found: ${typeName(immutable)}`);
  }
  for (const [field, required] of [
    ['vulnerabilityStatus', ['critical', 'high', 'lastUpdated']],
    ['dependents', ['dependentsLastUpdated', 'dependents']],
  ] as const) {
    const item = get(field);
    if (!present(item)) continue;
    if (!object(item)) error(`${field} should be object, found: ${typeName(item)}`);
    else for (const key of required) if (!present(property(item, key))) warn(`${field} missing '${key}' field`);
  }
  const dateField = (field: string, required: boolean, missing: string) => {
    const date = get(field);
    if (!present(date)) { if (required) warn(missing); }
    else if (typeof date !== 'string') warn(`${field} should be a date/string, found: ${typeName(date)}`);
    else if (!validDateString(date)) warn(`${field} has unexpected format: ${date}`);
  };
  const policy = get('immutableReleasePolicy');
  if (present(policy)) {
    if (!contains(['enabled', 'disabled', 'unknown'], policy)) {
      error(`immutableReleasePolicy should be one of 'enabled', 'disabled', 'unknown', found: ${text(policy)}`);
    } else if (typeof policy === 'string' && policy.toLowerCase() === 'unknown' && blank(get('immutableReleasePolicyReason'))) {
      warn("immutableReleasePolicy is 'unknown' but missing 'immutableReleasePolicyReason'");
    }
    dateField('immutableReleasePolicyCheckedAt', true, "immutableReleasePolicy missing 'immutableReleasePolicyCheckedAt' field");
  }
  dateField('immutableReleasePolicyChangedAt', false, '');
  const observations = get('immutableReleaseObservations');
  if (present(observations)) {
    if (!Array.isArray(observations) && typeof observations !== 'string') {
      error(`immutableReleaseObservations should be an array, found: ${typeName(observations)}`);
    } else (Array.isArray(observations) ? observations : [observations]).forEach((observation, i) => {
      const label = `immutableReleaseObservations[${i}]`;
      if (!present(observation)) { warn(`${label} is null`); return; }
      if (!present(property(observation, 'releaseId'))) warn(`${label} missing 'releaseId' field`);
      if (blank(property(observation, 'tagName'))) warn(`${label} missing 'tagName' field`);
      const state = property(observation, 'immutabilityState');
      if (!contains(['immutable', 'notImmutable', 'unknown'], state)) {
        error(`${label}.immutabilityState should be one of 'immutable', 'notImmutable', 'unknown', found: ${text(state)}`);
      }
      const status = property(observation, 'status');
      if (!contains(['present', 'deleted'], status)) error(`${label}.status should be one of 'present', 'deleted', found: ${text(status)}`);
      const observed = property(observation, 'observedAt');
      if (!present(observed)) warn(`${label} missing 'observedAt' field`);
      else if (typeof observed === 'string' && !validDateString(observed)) warn(`${label}.observedAt has unexpected format: ${observed}`);
      const target = property(observation, 'releaseTargetCommitish');
      if (present(target) && typeof target !== 'string') warn(`${label}.releaseTargetCommitish should be a string or null, found: ${typeName(target)}`);
      const mismatch = property(observation, 'tagReleaseMismatch');
      if (present(mismatch) && typeof mismatch !== 'boolean') warn(`${label}.tagReleaseMismatch should be a boolean or null, found: ${typeName(mismatch)}`);
      const sha = property(observation, 'resolvedCommitSha');
      if (typeof mismatch === 'boolean' && blank(sha)) warn(`${label}.tagReleaseMismatch is set without a 'resolvedCommitSha'`);
      if (!blank(sha) && !/^[0-9a-f]{40}$/i.test(text(sha))) warn(`${label}.resolvedCommitSha has unexpected format: ${text(sha)}`);
    });
    dateField('immutableReleaseObservationsCheckedAt', true, "immutableReleaseObservations missing 'immutableReleaseObservationsCheckedAt' field");
  }
  const coverage = get('immutableReleaseCoverage');
  if (present(coverage)) {
    if (!object(coverage)) error(`immutableReleaseCoverage should be an object, found: ${typeName(coverage)}`);
    else {
      const latest = property(coverage, 'latestReleaseImmutable');
      if (!contains(['immutable', 'notImmutable', 'unknown'], latest)) {
        error(`immutableReleaseCoverage.latestReleaseImmutable should be one of 'immutable', 'notImmutable', 'unknown', found: ${text(latest)}`);
      }
      const fields = ['releasesConsidered', 'immutableCount', 'notImmutableCount', 'unknownCount', 'knownCount'] as const;
      const counters = fields.map((field) => property(coverage, field));
      fields.forEach((field, i) => {
        const counter = counters[i];
        if (!present(counter)) error(`immutableReleaseCoverage missing '${field}' field`);
        else if (typeof counter !== 'number') error(`immutableReleaseCoverage.${field} should be a non-negative integer, found: ${typeName(counter)}`);
        else if (!Number.isInteger(counter) || counter < 0) error(`immutableReleaseCoverage.${field} should be a non-negative integer, found: ${counter}`);
      });
      if (counters.every((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0)) {
        const [considered, immutableCount, notImmutableCount, unknownCount, known] = counters;
        if (considered! > 10) error(`immutableReleaseCoverage.releasesConsidered should never exceed 10, found: ${considered}`);
        if (immutableCount! + notImmutableCount! !== known) {
          error(`immutableReleaseCoverage.knownCount should equal immutableCount + notImmutableCount, found: ${known} vs ${immutableCount! + notImmutableCount!}`);
        }
        if (immutableCount! + notImmutableCount! + unknownCount! !== considered) {
          error(`immutableReleaseCoverage.releasesConsidered should equal immutableCount + notImmutableCount + unknownCount, found: ${considered} vs ${immutableCount! + notImmutableCount! + unknownCount!}`);
        }
      }
      const summary = property(coverage, 'summary');
      if (present(summary) && typeof summary !== 'string') error(`immutableReleaseCoverage.summary should be a string, found: ${typeName(summary)}`);
      else if (blank(summary)) warn("immutableReleaseCoverage missing 'summary' field");
    }
  }
  const summary = get('immutableReleaseSummary');
  if (present(summary)) {
    if (typeof summary !== 'string') error(`immutableReleaseSummary should be a string, found: ${typeName(summary)}`);
    else if (!['Enabled;', 'Disabled;', 'Unknown;'].some((prefix) => summary.startsWith(prefix))) {
      warn(`immutableReleaseSummary does not start with a recognized policy label ('Enabled;'/'Disabled;'/'Unknown;'), found: ${summary}`);
    }
  }
  for (const field of ['forkFound', 'secretScanningEnabled', 'dependabotEnabled', 'verified', 'ossf']) {
    const item = get(field);
    if (present(item) && typeof item !== 'boolean' && item !== 0 && item !== 1 &&
        !(typeof item === 'string' && ['true', 'false'].includes(item.toLowerCase()))) {
      warn(`${field} should be boolean or null, found: ${text(item)} (type: ${typeName(item)})`);
    }
  }
  const score = get('ossfScore');
  if (present(score) && typeof score !== 'number') warn(`ossfScore should be numeric, found: ${text(score)} (type: ${typeName(score)})`);
  return findings;
}
