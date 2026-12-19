import fs from "fs";
import path from "path";
import { REPO_ROOT, repoPath } from "./repo-root.js";
import { OWNER_STRATEGY } from "./strategy/defaults.js";
import { shapePreset, variantIsEnabled } from "./strategy/shape-presets.js";

export { REPO_ROOT, repoPath };

function loadUserConfig() {
  const override = process.env.MERIDIAN_USER_CONFIG;
  if (override === "none") return {};
  const file = override ? path.resolve(override) : repoPath("user-config.json");
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const u = loadUserConfig();
export const MIN_SAFE_BINS_BELOW = 35;

function screeningDeadlineSec(value) {
  if (value === undefined) return 120;
  if (value === null || value === 0 || value === "0") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function fabriqConfig(raw = {}) {
  const channel = nonEmptyString(raw.channel) || "fabriqalert";
  const pollSec = Number(raw.pollSec);
  const staleAfterSec = Number(raw.staleAfterSec);
  const maxActive = Number(raw.maxActive);
  return {
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    pollSec: Number.isFinite(pollSec) && pollSec > 0 ? pollSec : 20,
    staleAfterSec: Number.isFinite(staleAfterSec) && staleAfterSec > 0 ? staleAfterSec : 1800,
    maxActive: Number.isFinite(maxActive) && maxActive > 0 ? Math.round(maxActive) : 3,
    channel,
    url: nonEmptyString(raw.url) || `https://t.me/s/${channel}`,
    userAgent: "MeridianShadow/1.0 (public Telegram preview)",
  };
}

// GMGN trending watch (ported from the PC script gmgn-alerts/lp_alert.ps1).
// Defaults match that script: 5m vol >= $150k, mcap >= $750k, bundled < 50%, 60s poll.
function gmgnTrendingConfig(raw = {}) {
  const pick = (value, fallback, min = 0) => {
    const n = Number(value);
    return Number.isFinite(n) && n > min ? n : fallback;
  };
  const bundler = Number(raw.maxBundlerRate);
  return {
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    pollSec: Math.max(30, pick(raw.pollSec, 60)),
    minVolume5mUsd: pick(raw.minVolume5mUsd, 150_000),
    minMarketCapUsd: pick(raw.minMarketCapUsd, 750_000),
    maxBundlerRate: Number.isFinite(bundler) && bundler > 0 && bundler <= 1 ? bundler : 0.5,
    limit: Math.min(100, Math.round(pick(raw.limit, 50))),
    staleAfterSec: pick(raw.staleAfterSec, 1800),
    refreshMin: pick(raw.refreshMin, 5),
    rateLimitPauseSec: pick(raw.rateLimitPauseSec, 300),
    interval: nonEmptyString(raw.interval) || "5m",
    chain: "sol",
    baseUrl: "https://openapi.gmgn.ai",
    path: "/v1/market/rank",
  };
}

// Daily Meteora DLMM sea state (LiquidFleet-style Sea Index). Read-only.
// DefiLlama under-counted DLMM volume before 2026-11-04; the calibration scales
// that history so the reading lines up with LiquidFleet's (-67% vs their -66%
// on 2026-11-26).
function seaStateConfig(raw = {}) {
  const pick = (value, fallback, min = 0) => {
    const n = Number(value);
    return Number.isFinite(n) && n > min ? n : fallback;
  };
  const runAtUtc = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(raw.runAtUtc ?? "")) ? raw.runAtUtc : "01:30";
  const calibration = Array.isArray(raw.calibration) && raw.calibration.length
    ? raw.calibration
    : [{ until: "2026-11-04", factor: 1.42 }, { factor: 1.01 }];
  return {
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    notify: raw.notify === undefined ? true : Boolean(raw.notify),
    runAtUtc,
    lookbackDays: Math.round(pick(raw.lookbackDays, 400)),
    minHistoryDays: 30,
    retryMin: pick(raw.retryMin, 30),
    maxRetries: Math.round(pick(raw.maxRetries, 6, -1)),
    calibration,
    volumeUrl: "https://api.llama.fi/summary/dexs/meteora-dlmm?excludeTotalDataChartBreakdown=true",
    fearGreedUrl: "https://api.alternative.me/fng/?limit=1",
  };
}

// Fleet census: hourly read of tracked LP wallets' positions from Meteora's
// datapi for the dashboard's LP Pulse. Read-only.
function fleetCensusConfig(raw = {}) {
  const pick = (value, fallback, min = 0) => {
    const n = Number(value);
    return Number.isFinite(n) && n > min ? n : fallback;
  };
  return {
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    everyMin: Math.max(15, pick(raw.everyMin, 60)),
    lookbackHours: pick(raw.lookbackHours, 48),
    backfillHours: pick(raw.backfillHours, 144),
    maxPoolsPerWallet: Math.round(pick(raw.maxPoolsPerWallet, 20)),
    requestGapMs: Math.max(200, pick(raw.requestGapMs, 400)),
  };
}

// Read-only web dashboard. Binds to loopback unless a host is set; any other
// host requires DASHBOARD_TOKEN, passed as ?token= on the URL.
function dashboardConfig(raw = {}) {
  const port = Number(raw.port);
  return {
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    host: nonEmptyString(raw.host) || "127.0.0.1",
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 8787,
    token: process.env.DASHBOARD_TOKEN || "",
  };
}

// Weekly coin-cycle report: how far triggered coins run and how deep they dump
// before an exit bounce. GeckoTerminal candles (free, 30 req/min). Read-only.
function coinCyclesConfig(raw = {}) {
  const pick = (value, fallback, min = 0) => {
    const n = Number(value);
    return Number.isFinite(n) && n > min ? n : fallback;
  };
  const runAtUtc = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(raw.runAtUtc ?? "")) ? raw.runAtUtc : "02:00";
  return {
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    notify: raw.notify === undefined ? true : Boolean(raw.notify),
    runAtUtc, // Mondays
    windowHours: pick(raw.windowHours, 72),
    bouncePct: pick(raw.bouncePct, 20),
    mcBuckets: [1e6, 5e6, 20e6],
    binSteps: [80, 100, 125, 250],
    minBins: MIN_SAFE_BINS_BELOW,
    maxSingleTxBins: 69,
    requestGapMs: Math.max(2100, pick(raw.requestGapMs, 2500)),
    maxCoins: Math.round(pick(raw.maxCoins, 400)),
  };
}

function numericConfig(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const legacyBinsBelow = numericConfig(u.binsBelow);
const configuredMinBinsBelow = numericConfig(u.minBinsBelow) ?? MIN_SAFE_BINS_BELOW;
const configuredMaxBinsBelow = numericConfig(u.maxBinsBelow)
  ?? (legacyBinsBelow != null ? Math.max(legacyBinsBelow, configuredMinBinsBelow) : 69);
const configuredDefaultBinsBelow = numericConfig(u.defaultBinsBelow) ?? legacyBinsBelow ?? configuredMaxBinsBelow;
const strategyMinBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(configuredMinBinsBelow));
const strategyMaxBinsBelow = Math.max(strategyMinBinsBelow, Math.round(configuredMaxBinsBelow));
const strategyDefaultBinsBelow = Math.max(
  strategyMinBinsBelow,
  Math.min(strategyMaxBinsBelow, Math.round(configuredDefaultBinsBelow)),
);

// Apply wallet/RPC from user-config if not already in env
if (u.rpcUrl) process.env.RPC_URL ||= u.rpcUrl;
if (u.dryRun !== undefined) process.env.DRY_RUN ||= String(u.dryRun);
if (u.telegramChatId) process.env.TELEGRAM_CHAT_ID ||= String(u.telegramChatId);

function mergeOwnerStrategy(overrides) {
  const source = overrides && typeof overrides === "object" ? overrides : {};
  const preset = shapePreset(source.shapePreset || OWNER_STRATEGY.shapePreset);
  const merged = { ...OWNER_STRATEGY, ...source, ...preset };
  if (!Array.isArray(source.wallets) || source.wallets.length === 0) merged.wallets = OWNER_STRATEGY.wallets;
  for (const key of ["crashGuard", "poolDepth", "autoCompound", "reshapeLiquidity", "rebalanceLiquidity"]) {
    const override = source[key];
    merged[key] = { ...OWNER_STRATEGY[key], ...(preset[key] || {}), ...(override && typeof override === "object" ? override : {}) };
    if (key !== "crashGuard" && key !== "poolDepth") merged[key].execute = false;
  }
  const compoundOverride = source.autoCompound && typeof source.autoCompound === "object" ? source.autoCompound : {};
  merged.autoCompound.curveProfitTake = {
    ...OWNER_STRATEGY.autoCompound.curveProfitTake,
    ...(preset.autoCompound?.curveProfitTake || {}),
    ...(compoundOverride.curveProfitTake && typeof compoundOverride.curveProfitTake === "object" ? compoundOverride.curveProfitTake : {}),
  };
  merged.autoCompound.fallbackBand = {
    ...OWNER_STRATEGY.autoCompound.fallbackBand,
    ...(preset.autoCompound?.fallbackBand || {}),
    ...(compoundOverride.fallbackBand && typeof compoundOverride.fallbackBand === "object" ? compoundOverride.fallbackBand : {}),
  };
  if (!Array.isArray(compoundOverride.bands) || compoundOverride.bands.length === 0) {
    merged.autoCompound.bands = preset.autoCompound?.bands || OWNER_STRATEGY.autoCompound.bands;
  }
  merged.autoCompound.execute = false;
  merged.shadowVariants = mergeShadowVariants(source.shadowVariants);
  return merged;
}

function mergeShadowVariants(source) {
  const defaults = OWNER_STRATEGY.shadowVariants;
  const incoming = source && typeof source === "object" ? source : {};
  const read = (id, alias) => {
    const raw = incoming[id] !== undefined ? incoming[id] : (alias ? incoming[alias] : undefined);
    if (raw === undefined) return variantIsEnabled(defaults[id]);
    return variantIsEnabled(raw);
  };
  return {
    og_flip: read("og_flip"),
    hybrid_50_50: read("hybrid_50_50", "hybrid_5050"),
  };
}
const ownerStrategy = mergeOwnerStrategy(u.ownerStrategy);

function nonEmptyString(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export const config = {
  // The standalone wallet-triggered bot IS the app — there is no mode toggle.
  // The LLM/server-driven flow lives on the `legacy` branch.
  // Shadow mode never submits transactions.
  standalone: {
    shadow: true,
    monitorRpcUrl: nonEmptyString(process.env.MONITOR_RPC_URL, u.monitorRpcUrl, process.env.RPC_URL),
    monitorWsUrl: nonEmptyString(process.env.MONITOR_WS_URL, u.monitorWsUrl),
    balanceRpcUrl: nonEmptyString(process.env.BALANCE_RPC_URL, u.balanceRpcUrl, process.env.RPC_URL),
    fallbackRpcUrl: nonEmptyString(process.env.FALLBACK_RPC_URL, u.fallbackRpcUrl),
    walletAddress: nonEmptyString(process.env.WALLET_ADDRESS, u.walletAddress),
    walletThreshold: ownerStrategy.walletThreshold,
    windowSec: ownerStrategy.windowSec,
    screeningDeadlineSec: screeningDeadlineSec(u.screeningDeadlineSec),
    retrySec: u.screeningRetrySec ?? 15,
    slowRetrySec: u.slowRetrySec ?? 60,
    slowRetryAfterSec: u.slowRetryAfterSec ?? 300,
    maxActiveSignals: u.maxActiveSignals ?? 5,
    reconcileSec: u.walletReconcileSec ?? 30,
    minDepositSol: u.minSmartWalletDepositSol ?? 0.1,
    maxPriceMovePct: u.maxEntryPriceMovePct ?? 5,
    cooldownSec: ownerStrategy.signalCooldownSec,
    maxPendingTransactions: u.maxPendingWalletTransactions ?? 1000,
    walletGroups: u.walletGroups ?? {},
  },
  // ─── Risk Limits ─────────────────────────
  risk: {
    maxPositions:    u.maxPositions    ?? ownerStrategy.maxOpenPositions,
    maxDeployAmount: u.maxDeployAmount ?? ownerStrategy.sizeSol,
  },

  // ─── Pool Screening Thresholds ───────────
  screening: {
    minFeeActiveTvlRatio: u.minFeeActiveTvlRatio ?? 0.05,
    minTvl:            u.minTvl            ?? ownerStrategy.liquidityMinUsd,
    maxTvl:            u.maxTvl !== undefined ? u.maxTvl : ownerStrategy.liquidityMaxUsd,
    minVolume:         u.minVolume         ?? 500,
    minOrganic:        u.minOrganic        ?? 60,
    minQuoteOrganic:   u.minQuoteOrganic   ?? 60,
    minHolders:        u.minHolders        ?? ownerStrategy.holdersMin,
    minMcap:           u.minMcap           ?? ownerStrategy.mcapMinUsd,
    maxMcap:           u.maxMcap === undefined ? ownerStrategy.mcapMaxUsd : u.maxMcap,
    minBinStep:        u.minBinStep        ?? ownerStrategy.binStepMin,
    maxBinStep:        u.maxBinStep        ?? ownerStrategy.binStepMax,
    timeframe:         u.timeframe         ?? "5m",
    minTokenFeesSol:   u.minTokenFeesSol   ?? 30,  // global fees paid (priority+jito tips). below = bundled/scam
    maxBotHoldersPct:  u.maxBotHoldersPct  ?? 30,  // max bot holder addresses % (Jupiter audit)
    maxTop10Pct:       u.maxTop10Pct       ?? 60,  // max top 10 holders concentration
    allowedLaunchpads: u.allowedLaunchpads ?? [],  // allow-list launchpads, [] = no allow-list
    blockedLaunchpads:  u.blockedLaunchpads  ?? [],  // e.g. ["letsbonk.fun", "pump.fun"]
    minTokenAgeHours:   u.minTokenAgeHours   ?? null, // null = no minimum
    maxTokenAgeHours:   u.maxTokenAgeHours   ?? null, // null = no maximum
  },

  // ─── Position Management ────────────────
  management: {
    minClaimAmount:        u.minClaimAmount        ?? 5,
    autoSwapAfterClaim:    u.autoSwapAfterClaim    ?? false,
    autoSwapRetryAttempts: u.autoSwapRetryAttempts ?? 3,    // retries for base→SOL auto-swap on Jupiter failure
    autoSwapRetryDelayMs:  u.autoSwapRetryDelayMs  ?? 3000, // delay between auto-swap retries
    outOfRangeBinsToClose: u.outOfRangeBinsToClose ?? 10,
    outOfRangeWaitMinutes: u.outOfRangeWaitMinutes ?? 30,
    oorCooldownTriggerCount: u.oorCooldownTriggerCount ?? 3,
    oorCooldownHours:       u.oorCooldownHours       ?? 12,
    repeatDeployCooldownEnabled: u.repeatDeployCooldownEnabled ?? true,
    repeatDeployCooldownTriggerCount: u.repeatDeployCooldownTriggerCount ?? 3,
    repeatDeployCooldownHours: u.repeatDeployCooldownHours ?? 12,
    repeatDeployCooldownScope: u.repeatDeployCooldownScope ?? "token", // pool | token | both
    repeatDeployCooldownMinFeeEarnedPct: u.repeatDeployCooldownMinFeeEarnedPct ?? u.repeatDeployCooldownMinFeeYieldPct ?? 0,
    stopLossPct:           u.stopLossPct           ?? u.emergencyPriceDropPct ?? ownerStrategy.stopLossPct,
    takeProfitPct:         u.takeProfitPct         ?? u.takeProfitFeePct ?? ownerStrategy.hardTakeProfitPct,
    minFeePerTvl24h:       u.minFeePerTvl24h       ?? 7,
    minAgeBeforeYieldCheck: u.minAgeBeforeYieldCheck ?? 60, // minutes before low yield can trigger close
    minSolToOpen:          u.minSolToOpen          ?? 0.55,
    deployAmountSol:       u.deployAmountSol       ?? ownerStrategy.sizeSol,
    gasReserve:            u.gasReserve            ?? 0.2,
    positionSizePct:       u.positionSizePct       ?? 0.35,
    // Trailing take-profit
    trailingTakeProfit:    u.trailingTakeProfit    ?? true,
    trailingTriggerPct:    u.trailingTriggerPct    ?? ownerStrategy.trailActivatePct,
    trailingDropPct:       u.trailingDropPct       ?? ownerStrategy.trailDistancePct,
    pnlSanityMaxDiffPct:   u.pnlSanityMaxDiffPct   ?? 5,    // max allowed diff between reported and derived pnl % before ignoring a tick
    // SOL mode — positions, PnL, and balances reported in SOL instead of USD
    solMode:               u.solMode               ?? false,
  },

  // ─── Strategy Mapping ───────────────────
  strategy: {
    strategy:     u.strategy     ?? "bid_ask",
    minBinsBelow: strategyMinBinsBelow,
    maxBinsBelow: strategyMaxBinsBelow,
    defaultBinsBelow: strategyDefaultBinsBelow,
  },

  // ─── Scheduling ─────────────────────────
  schedule: {
    managementIntervalMin:  u.managementIntervalMin  ?? 10,
  },

  // ─── Common Token Mints ────────────────
  tokens: {
    SOL:  "So11111111111111111111111111111111111111112",
    USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  },

  // ─── PnL fetcher / poller (public infra: Meteora APIs) ──
  pnl: {
    // Position discovery, value, fees, and PnL come from the Meteora portfolio
    // + /pnl APIs — no per-tick on-chain reads, so the poller stays cheap.
    // "rpc" keeps the on-chain engine (DLMM SDK + Jupiter) available as an
    // explicit opt-in.
    rpcUrl: nonEmptyString(u.pnlRpcUrl, process.env.PNL_RPC_URL, process.env.RPC_URL, "https://api.mainnet-beta.solana.com"),
    source: nonEmptyString(u.pnlSource, process.env.PNL_SOURCE, "meteora"), // meteora | rpc
    pollIntervalSec: Number(u.pnlPollIntervalSec ?? 3),
    depositCacheTtlSec: Number(u.pnlDepositCacheTtlSec ?? 300),
    // Consecutive confirming polls required before a peak is raised or an exit fires.
    // At a 3s poll cadence, 2 ticks ≈ 3-6s — filters single-tick noise without the
    // old fixed 15s setTimeout recheck.
    confirmTicks: Number(u.pnlConfirmTicks ?? 2),
  },

  ownerStrategy,

  // Fabriq is watch-only context. It never counts toward wallet convergence.
  externalSignals: {
    fabriq: fabriqConfig(u.externalSignals?.fabriq),
    // GMGN trending hits open their own signal, like Fabriq. Needs GMGN_API_KEY.
    gmgnTrending: gmgnTrendingConfig(u.externalSignals?.gmgnTrending),
  },

  // Daily market context only. It never gates entries.
  seaState: seaStateConfig(u.seaState),
  coinCycles: coinCyclesConfig(u.coinCycles),
  fleetCensus: fleetCensusConfig(u.fleetCensus),
  dashboard: dashboardConfig(u.dashboard),

  jupiter: {
    // Internal Jupiter Ultra settings; override by env only, do not expose in user-config.
    apiKey: process.env.JUPITER_API_KEY ?? "",
    referralAccount:
      process.env.JUPITER_REFERRAL_ACCOUNT ??
      "9MzhDUnq3KxecyPzvhguQMMPbooXQ3VAoCMPDnoijwey",
    referralFeeBps: Number(
      process.env.JUPITER_REFERRAL_FEE_BPS ?? 50,
    ),
  },

};

// Shadow applies to every existing transaction path, including CLI commands.
if (config.standalone.shadow) process.env.DRY_RUN = "true";

// Submit gates must follow the in-memory shadow flag. DRY_RUN is an extra lock
// only when it is exactly the string "true"; "1", "TRUE", and "false" do not disarm.
export function transactionsAreDryRun() {
  return true;
}

/**
 * Compute the optimal deploy amount for a given wallet balance.
 * Scales position size with wallet growth (compounding).
 *
 * Formula: clamp(deployable × positionSizePct, floor=deployAmountSol, ceil=maxDeployAmount)
 *
 * Examples (defaults: gasReserve=0.2, positionSizePct=0.35, floor=0.5):
 *   0.8 SOL wallet → 0.6 SOL deploy  (floor)
 *   2.0 SOL wallet → 0.63 SOL deploy
 *   3.0 SOL wallet → 0.98 SOL deploy
 *   4.0 SOL wallet → 1.33 SOL deploy
 */
export function computeDeployAmount(walletSol) {
  const reserve  = config.management.gasReserve      ?? 0.2;
  const pct      = config.management.positionSizePct ?? 0.35;
  const floor    = config.management.deployAmountSol;
  const ceil     = config.risk.maxDeployAmount;
  const deployable = Math.max(0, walletSol - reserve);
  const dynamic    = deployable * pct;
  const result     = Math.min(ceil, Math.max(floor, dynamic));
  return parseFloat(result.toFixed(2));
}
