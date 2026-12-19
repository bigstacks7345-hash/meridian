// Meteora DLMM pool discovery. One list request per poll. No GMGN call.
// Candidates still pass the owner entry screens before a shadow proposal.

const SOL_MINT = "So11111111111111111111111111111111111111112";

function num(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function discoveryUrl(rules = {}) {
  const base = rules.meteoraPoolsUrl || "https://dlmm.datapi.meteora.ag/pools";
  const pageSize = Math.max(1, Number(rules.poolDiscoveryPageSize) || 30);
  return `${base}?${new URLSearchParams({ page_size: String(pageSize), sort_by: "tvl:desc" })}`;
}

export function parseDiscoveryPools(body, rules = {}) {
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
  const sol = rules.quoteMint || SOL_MINT;
  const minStep = Number(rules.binStepMin) || 80;
  const maxStep = Number(rules.binStepMax) || 200;
  const minLiq = Number(rules.liquidityMinUsd) || 10_000;
  const maxLiq = Number(rules.liquidityMaxUsd) || 150_000;
  const found = [];
  for (const row of rows) {
    const mint = row?.token_x?.address || row?.mint_x;
    const quote = row?.token_y?.address || row?.mint_y;
    const pool = row?.pool_address || row?.address;
    const binStep = num(row?.dlmm_params?.bin_step ?? row?.bin_step);
    const liquidityUsd = num(row?.tvl ?? row?.liquidity);
    if (!mint || !pool || quote !== sol) continue;
    if (binStep == null || binStep < minStep || binStep > maxStep) continue;
    if (liquidityUsd == null || liquidityUsd < minLiq || liquidityUsd > maxLiq) continue;
    found.push({
      source: "discovery",
      mint,
      pool,
      binStep,
      liquidityUsd,
      volume5mUsd: num(row?.volume),
    });
  }
  return found;
}

export async function fetchDiscoveryPools({ rules, fetchImpl = globalThis.fetch } = {}) {
  const response = await fetchImpl(discoveryUrl(rules), { headers: { accept: "application/json" } });
  if (!response?.ok) throw new Error(`discovery status ${response?.status ?? "unknown"}`);
  const body = typeof response.json === "function" ? await response.json() : null;
  return parseDiscoveryPools(body, rules);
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
      const pools = await fetchDiscoveryPools({ rules, fetchImpl });
      onPools(pools);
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
