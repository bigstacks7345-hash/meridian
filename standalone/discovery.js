// Meteora DLMM pool discovery. One list request per poll. No GMGN call.
// The list is filtered to the owner TVL band and sorted by 1h fee/TVL so the
// page is small, active pools rather than the largest books on the venue.
// Candidates still pass the owner entry screens before a shadow proposal.

const SOL_MINT = "So11111111111111111111111111111111111111112";

function num(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function rowsOf(body) {
  return Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
}

function poolVolumeUsd(row) {
  const volume = row?.volume;
  if (volume && typeof volume === "object") return num(volume["5m"] ?? volume["1h"] ?? volume["24h"]);
  return num(volume);
}

function poolBinStep(row) {
  return num(row?.pool_config?.bin_step ?? row?.dlmm_params?.bin_step ?? row?.bin_step);
}

export function discoveryUrl(rules = {}) {
  const base = rules.meteoraPoolsUrl || "https://dlmm.datapi.meteora.ag/pools";
  const pageSize = Math.max(1, Number(rules.poolDiscoveryPageSize) || 30);
  const minLiq = Number(rules.liquidityMinUsd) || 10_000;
  const maxLiq = Number(rules.liquidityMaxUsd) || 150_000;
  const sol = rules.quoteMint || SOL_MINT;
  const sortBy = rules.poolDiscoverySort || "fee_tvl_ratio_1h:desc";
  return `${base}?${new URLSearchParams({
    page_size: String(pageSize),
    sort_by: sortBy,
    filter_by: `tvl>=${minLiq} && tvl<=${maxLiq} && token_y=${sol} && is_blacklisted=false`,
  })}`;
}

export function parseDiscoveryPools(body, rules = {}) {
  return screenDiscoveryPools(body, rules).pools;
}

export function screenDiscoveryPools(body, rules = {}) {
  const rows = rowsOf(body);
  const sol = rules.quoteMint || SOL_MINT;
  const minStep = Number(rules.binStepMin) || 80;
  const maxStep = Number(rules.binStepMax) || 200;
  const minLiq = Number(rules.liquidityMinUsd) || 10_000;
  const maxLiq = Number(rules.liquidityMaxUsd) || 150_000;
  const pools = [];
  let passedTvl = 0;
  for (const row of rows) {
    const liquidityUsd = num(row?.tvl ?? row?.liquidity);
    if (liquidityUsd != null && liquidityUsd >= minLiq && liquidityUsd <= maxLiq) passedTvl += 1;
    const mint = row?.token_x?.address || row?.mint_x;
    const quote = row?.token_y?.address || row?.mint_y;
    const pool = row?.pool_address || row?.address;
    const binStep = poolBinStep(row);
    if (!mint || !pool || quote !== sol) continue;
    if (row?.is_blacklisted === true) continue;
    if (binStep == null || binStep < minStep || binStep > maxStep) continue;
    if (liquidityUsd == null || liquidityUsd < minLiq || liquidityUsd > maxLiq) continue;
    pools.push({
      source: "discovery",
      mint,
      pool,
      binStep,
      liquidityUsd,
      volume5mUsd: poolVolumeUsd(row),
    });
  }
  return { fetched: rows.length, passedTvl, pools };
}

export async function fetchDiscoveryPools({ rules, fetchImpl = globalThis.fetch } = {}) {
  const response = await fetchImpl(discoveryUrl(rules), { headers: { accept: "application/json" } });
  if (!response?.ok) throw new Error(`discovery status ${response?.status ?? "unknown"}`);
  const body = typeof response.json === "function" ? await response.json() : null;
  return screenDiscoveryPools(body, rules);
}

export function createDiscoveryPoller({
  rules,
  pollSec = 60,
  fetchImpl = globalThis.fetch,
  onPools = () => {},
  log = () => {},
  schedule = (fn, ms) => setTimeout(fn, ms),
  clear = id => clearTimeout(id),
} = {}) {
  let stopped = false;
  let timer = null;
  const delay = Math.max(15, Number(pollSec) || 60) * 1000;
  async function tick() {
    if (stopped) return;
    try {
      const screened = await fetchDiscoveryPools({ rules, fetchImpl });
      const forwardedResult = onPools(screened.pools);
      const forwarded = Array.isArray(forwardedResult) ? forwardedResult.length : Number(forwardedResult) || 0;
      log(`poll fetched=${screened.fetched} passed=${screened.passedTvl} forwarded=${forwarded}`);
    } catch (error) {
      log(`poll failed: ${error.message}`);
    }
    if (!stopped) timer = schedule(() => tick(), delay);
  }
  return {
    start() { return tick(); },
    stop() { stopped = true; if (timer != null) clear(timer); timer = null; },
  };
}
