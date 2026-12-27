const STATS_TIMEOUT_MS = 30_000;

/**
 * Reads the number of stored actions from the public stats endpoint. That
 * endpoint serves a cached aggregate, where listing every action is a full
 * table scan that runs into the gateway timeout.
 *
 * @param {string} apiUrl - The function app root, without the /api prefix
 * @returns {Promise<number>} - The number of stored actions
 */
async function getActionsCount(apiUrl) {
  const url = apiUrl.replace(/\/+$/, '') + '/api/actions/stats';
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(STATS_TIMEOUT_MS)
  });
  if (!response.ok) {
    throw new Error('GET /api/actions/stats returned HTTP ' + response.status);
  }

  const total = (await response.json())?.total;
  if (!Number.isInteger(total) || total < 0) {
    throw new Error('GET /api/actions/stats returned no usable total');
  }
  return total;
}

async function main() {
  const apiUrl = process.argv[2];
  if (!apiUrl) {
    throw new Error('API URL is required');
  }

  console.log('Getting actions count from API...');
  const count = await getActionsCount(apiUrl);

  // Output count for PowerShell to parse
  console.log('__COUNT_START__');
  console.log(count);
  console.log('__COUNT_END__');
}

if (require.main === module) {
  main().catch(error => {
    console.error('Failed to get actions count: ' + error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  getActionsCount
};
