// Standalone orchestrator: monitor → convergence signal → focused screening →
// revalidated deploy → deterministic exits. No Meridian server, no LLM authority.
//
// Entry and exit paths are independent: exits keep running while a signal is
// being screened, and wallet mutations are serialized by the wallet lock
// (close_position > other writes > deploy_position) in standalone/transactions.js.

import fs from "node:fs";
import { config, computeDeployAmount, transactionsAreDryRun } from "../config.js";
import { log } from "../logger.js";
import { repoPath } from "../repo-root.js";
import { sendMessage as tgSend, isEnabled as tgEnabled } from "../telegram.js";
import { MonitorStore, acceptDiscoveryPool, acceptExternalAlert, acceptFabriqAlert, dropUnfinishedSignals, finishSignal, isExternalSignal, recordFabriqAlerts } from "./store.js";
import { createGmgnTrendingPoller } from "./gmgn-trending.js";
import { createDiscoveryPoller } from "./discovery.js";
import { createFabriqPoller, withFabriqContext } from "./fabriq.js";
import { createSeaStateScheduler } from "./sea-state.js";
import { createWeeklyScheduler } from "./weekly-report.js";
import { createFleetCensus, fleetWallets } from "./fleet-census.js";
import { createSnapshotBuilder, startDashboard } from "./dashboard.js";
import { WalletMonitor } from "./monitor.js";
import { screenMint, poolDetail } from "./screening.js";
import { exposureStillPresent } from "./events.js";
import { getMyPositions } from "../tools/dlmm.js";
import { executeTool } from "../tools/executor.js";
import { getWalletBalances } from "../tools/wallet.js";
import { getTrackedPositions, confirmPeak, updatePnlAndCheckExits, registerExitSignal, syncOpenPositions } from "../state.js";
import { recordPositionSnapshot } from "../pool-memory.js";
import { getDeterministicCloseRule, computeBinsBelow } from "../exit-rules.js";
import { startAdmin } from "./telegram-admin.js";
import { planShadowVariants, stepShadowPosition } from "../strategy/shadow.js";
import { binIdForPrice, paperDailyRollup, paperExitSummary } from "../strategy/paper-position.js";
import { rulesForShadowPosition, shadowVariantLabel } from "../strategy/shape-presets.js";
import { evaluateEntry, formatScreenSummary } from "../strategy/rules.js";
import { enrichMissingMarket } from "../strategy/pool-fallbacks.js";
import { liquidityCloseSummary, simulateLiquidity } from "../strategy/liquidity-management.js";
import { recordExit, recordLiquidity, recordScreening } from "./decisions.js";
import { createGmgnGate, createMarketData, createRequestBudget, gmgnFetch } from "../strategy/market-data.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let store = null;
let monitor = null;
let lockPath = null;
let stopAdmin = null;
let stopFabriq = () => {};
let stopGmgnTrending = () => {};
let stopSeaState = () => {};
let stopWeekly = () => {};
let stopFleet = () => {};
let stopDashboard = async () => {};
let stopDiscovery = () => {};
let notifySink = null;
let fabriqStartupPending = true;
let shuttingDown = false;
let manageBusy = false;
let pollBusy = false;
const timers = {};
const signalQueue = [];
const signalInflight = new Set();
let idleWaiters = [];
const defaultPursuitDeps = {
  sleep,
  exposureStillPresent,
  fetchImpl: (...args) => globalThis.fetch(...args),
  createMarketData: deadline => createOwnerMarketData({ deadline }),
};
const pursuitDeps = { ...defaultPursuitDeps };

export function resetPursuitDeps() {
  Object.assign(pursuitDeps, defaultPursuitDeps);
}

export function resetFabriqStartup() {
  fabriqStartupPending = true;
}

function signalOptions() {
  return config.standalone;
}

function endSignal(signal, reason, now = Date.now()) {
  const options = { ...signalOptions() };
  if (isExternal(signal) || signal?.source === "discovery") {
    const ms = Number(config.ownerStrategy.screenCooldownMs);
    if (Number.isFinite(ms) && ms >= 0) options.cooldownSec = ms / 1000;
  }
  finishSignal(store, signal, reason, options, now);
}

function signalStillOpen(signal, now = Date.now()) {
  return !signal.done && (signal.deadline == null || now < signal.deadline);
}

function nextRetryMs(signal, now = Date.now()) {
  const age = now - (signal.createdAt || now);
  const fast = Math.max(0, Number(config.standalone.retrySec ?? 15)) * 1000;
  const slow = Math.max(fast, Number(config.standalone.slowRetrySec ?? 60) * 1000);
  const after = Math.max(0, Number(config.standalone.slowRetryAfterSec ?? 300)) * 1000;
  let wait = age < after ? fast : slow;
  if (signal.gmgnRetryAt > now) wait = Math.max(wait, signal.gmgnRetryAt - now);
  if (signal.deadline != null) wait = Math.min(wait, Math.max(0, signal.deadline - now));
  else if (wait === 0) wait = 1000;
  return wait;
}

export function setPursuitDeps(next = {}) {
  Object.assign(pursuitDeps, next);
}

export function useRuntimeStore(next) {
  store = next;
}

export function signalPursuitSettled() {
  if (signalInflight.size === 0 && signalQueue.length === 0) return Promise.resolve();
  return new Promise(resolve => { idleWaiters.push(resolve); });
}

export function enqueueSignal(signal) {
  onSignal(signal);
  return signalPursuitSettled();
}

function noteIdle() {
  if (signalInflight.size === 0 && signalQueue.length === 0 && idleWaiters.length) {
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

export function setNotifySink(fn) {
  notifySink = fn;
}

async function notify(text) {
  try { notifySink?.(text); } catch { /* the test sink must not affect the daemon */ }
  try { if (tgEnabled()) await tgSend(text); } catch { /* notifications are best-effort */ }
}

function logFabriq(alert) {
  log("fabriq", `HOT ${alert.symbol ?? "?"} ${alert.mint.slice(0, 8)} score=${alert.score ?? "?"} 5m=${alert.volume5mLabel ?? "?"} pool=${alert.pool ? alert.pool.slice(0, 8) : "n/a"} id=${alert.id}`);
}

// Store every new post. The first poll after startup does not turn posts older
// than three poll intervals into signals. A newer post for an active mint only
// refreshes that pursuit.
export function ingestFabriqAlerts(alerts, now = Date.now(), options = {}) {
  if (!store) return [];
  const startup = options.startup !== undefined ? options.startup : fabriqStartupPending;
  if (options.startup === undefined) fabriqStartupPending = false;
  const maxAge = Math.max(1, Number(config.externalSignals?.fabriq?.pollSec ?? 20)) * 3 * 1000;
  const ignored = [];
  const actionable = [];
  for (const alert of alerts || []) {
    if (!alert?.id || !alert.mint) continue;
    if (startup && Number.isFinite(alert.at) && now - alert.at > maxAge) ignored.push(alert);
    else actionable.push(alert);
  }
  recordFabriqAlerts(store, ignored, now);
  const startupLimitSec = Math.round(maxAge / 1000);
  if (ignored.length) log("fabriq", `startup skipped ${ignored.length} post(s) older than ${startupLimitSec}s (pollSec*3). staleAfterSec does not apply to this skip`);
  for (const alert of ignored) log("fabriq", `startup skip ${alert.id} ${alert.mint.slice(0, 8)} (${Math.round((now - alert.at) / 1000)}s old, limit ${startupLimitSec}s)`);
  const added = recordFabriqAlerts(store, actionable, now);
  for (const alert of added) {
    logFabriq(alert);
    const result = acceptFabriqAlert(store, alert, now);
    if (result.action === "open") enqueueSignal(result.signal);
    else if (result.action === "refresh") log("fabriq", `Refreshed ${alert.mint.slice(0, 8)} (${alert.id})`);
    else if (result.action === "cooldown") log("fabriq", `Cooldown holds ${alert.mint.slice(0, 8)}; ${alert.id} did not open a signal`);
  }
  return added;
}

// GMGN trending hits (ported from the PC lp_alert.ps1). A token that is still
// on the list refreshes its active pursuit; a new one opens a signal unless
// the mint is cooling down after a finished signal.
export function ingestGmgnAlerts(alerts, now = Date.now()) {
  if (!store) return [];
  const opened = [];
  for (const alert of alerts || []) {
    if (!alert?.mint || alert.source !== "gmgn") continue;
    const result = acceptExternalAlert(store, alert, now);
    if (result.action !== "open") continue;
    log("gmgn", `TRENDING ${alert.symbol ?? "?"} ${alert.mint.slice(0, 8)} 5m=${alert.volume5mLabel ?? "?"} mc=${Math.round(alert.marketCapUsd ?? 0)} bundled=${Math.round((alert.bundlerRate ?? 0) * 100)}% 5mΔ=${alert.change5mPct != null ? alert.change5mPct.toFixed(1) : "?"}%`);
    opened.push(alert);
    enqueueSignal(result.signal);
  }
  return opened;
}

// ─── Signal pursuit ──────────────────────────────────────────────────────────

function globalPursuitLimit() {
  return Math.max(1, Number(config.standalone.maxActiveSignals ?? 5));
}

function fabriqPursuitLimit() {
  return Math.max(1, Number(config.externalSignals?.fabriq?.maxActive ?? 3));
}

// Fabriq HOT and GMGN trending signals share one pursuit cap and the same
// non-wallet path. Wallet signals keep priority over both.
function isExternal(signal) {
  return isExternalSignal(signal);
}

function fabriqInflightCount() {
  let count = 0;
  for (const mint of signalInflight) if (isExternal(store?.data?.signals?.[mint])) count++;
  return count;
}

function fabriqPursuitCount() {
  return fabriqInflightCount() + signalQueue.filter(isExternal).length;
}

function sourceLabel(signal) {
  if (signal?.source === "gmgn") return "GMGN trending";
  if (isExternal(signal)) return "Fabriq HOT";
  if (signal?.source === "discovery") return "Meteora discovery";
  const names = (signal?.events || []).map(event => String(event.wallet || "").slice(0, 6)).filter(Boolean);
  return `2 wallets: ${names.join(", ")}`;
}

function notifyAbout(signal, text) {
  const body = isExternal(signal) ? text : withFabriqContext(store, signal.mint, text);
  void notify(body);
}

function evictOldestFabriq() {
  let oldest = null;
  for (const mint of signalInflight) {
    const signal = store?.data?.signals?.[mint];
    if (!isExternal(signal) || signal.done) continue;
    const started = signal.startedAt || signal.createdAt || 0;
    if (!oldest || started < (oldest.startedAt || oldest.createdAt || 0)) oldest = signal;
  }
  if (!oldest) return false;
  endSignal(oldest, "evicted for a wallet signal");
  signalInflight.delete(oldest.mint);
  log("signal", `Evicted Fabriq pursuit ${oldest.mint.slice(0, 8)} for a wallet signal`);
  return true;
}

function onSignal(signal) {
  if (!signal || signal.done) return;
  if (signalInflight.has(signal.mint) || signalQueue.some(queued => queued.mint === signal.mint)) return;
  if (isExternal(signal) && fabriqPursuitCount() >= fabriqPursuitLimit()) {
    endSignal(signal, "fabriq pursuit cap full");
    log(signal.source, `Dropped ${signal.mint.slice(0, 8)}: external pursuit cap ${fabriqPursuitLimit()} is full`);
    noteIdle();
    return;
  }
  if (isExternal(signal) || signal.source === "discovery") signalQueue.push(signal);
  else {
    signalQueue.unshift(signal);
    while (signalInflight.size >= globalPursuitLimit() && evictOldestFabriq()) { /* wallet signals take the slot */ }
  }
  drainSignals();
}

export function drainSignals() {
  const limit = globalPursuitLimit();
  while (!shuttingDown && signalInflight.size < limit && signalQueue.length) {
    let index = signalQueue.findIndex(signal => !signal.done && !isExternal(signal) && signal.source !== "discovery");
    if (index < 0 && fabriqInflightCount() < fabriqPursuitLimit()) {
      index = signalQueue.findIndex(signal => !signal.done && isExternal(signal));
    }
    if (index < 0) index = signalQueue.findIndex(signal => !signal.done && signal.source === "discovery");
    if (index < 0) break;
    const signal = signalQueue.splice(index, 1)[0];
    if (!signal || signal.done || signalInflight.has(signal.mint)) continue;
    signal.startedAt = signal.startedAt || Date.now();
    signalInflight.add(signal.mint);
    void pursueSignal(signal).catch(error => {
      try { if (!signal.done) endSignal(signal, `error: ${error.message}`); }
      catch (finishError) { log("signal_error", `Signal finish failed: ${finishError.message}`); }
      log("signal_error", `Signal ${signal.mint.slice(0, 8)} aborted: ${error.message}`);
    }).finally(() => {
      signalInflight.delete(signal.mint);
      drainSignals();
      noteIdle();
    });
  }
  noteIdle();
  return signalPursuitSettled();
}

function fabriqWentStale(signal, now = Date.now()) {
  if (!isExternal(signal)) return false;
  const source = signal.source === "gmgn" ? config.externalSignals?.gmgnTrending : config.externalSignals?.fabriq;
  const staleSec = Number(source?.staleAfterSec ?? 1800);
  const last = signal.lastAlertAt || signal.createdAt || now;
  return now - last >= Math.max(1, staleSec) * 1000;
}

async function triggeringExposureGone(signal) {
  if (isExternal(signal)) return false;
  const events = signal.events || [];
  if (!events.length) return false;
  let present = 0;
  for (const event of events) {
    let still = false;
    try { still = await pursuitDeps.exposureStillPresent(event); }
    catch { return false; }
    if (still) present++;
  }
  return present < config.standalone.walletThreshold;
}

// Screen and enter until the deadline, or indefinitely when deadline is null.
// Temporary failures back off. A terminal result or departed wallets ends it.
export async function pursueSignal(signal) {
  const deadlineLabel = signal.deadline == null ? "no deadline" : `${config.standalone.screeningDeadlineSec}s deadline`;
  log("signal", `${sourceLabel(signal)} on ${signal.mint.slice(0, 8)} — screening with ${deadlineLabel}`);
  notifyAbout(signal, `👀 Signal: ${sourceLabel(signal)} on ${signal.mint.slice(0, 8)}`);
  let lastReason = "no attempt";
  while (!shuttingDown && signalStillOpen(signal)) {
    if (fabriqWentStale(signal)) {
      endSignal(signal, `${signal.source} alert went stale`);
      log("signal", `Signal ${signal.mint.slice(0, 8)} ended: ${signal.source} alert went stale`);
      return;
    }
    if (await triggeringExposureGone(signal)) {
      endSignal(signal, "triggering wallets left the token");
      log("signal", `Signal ${signal.mint.slice(0, 8)} ended: triggering wallets left the token`);
      return;
    }
    const reason = await attemptEntry(signal);
    if (reason == null || signal.done) return;
    lastReason = reason;
    if (signal.source === "discovery" && !/gmgn 429|credit window exhausted|gmgn request failed/.test(reason)) {
      endSignal(signal, reason);
      log("signal", `Discovery ${signal.mint.slice(0, 8)} ended: ${reason}`);
      return;
    }
    const wait = nextRetryMs(signal);
    if (wait > 0) await pursuitDeps.sleep(wait);
  }
  if (!signal.done) {
    endSignal(signal, lastReason);
    log("signal", `Signal ${signal.mint.slice(0, 8)} expired: ${lastReason}`);
  }
}

// One entry attempt. Returns null when the signal is finished (entered,
// terminal rejection, or fatal condition), or a reason string to retry.
function watchedWallets() {
  return {
    wallets: config.ownerStrategy.wallets.map((address, index) => ({
      address,
      name: `watch-${index + 1}`,
      type: "lp",
    })),
  };
}

async function attemptEntry(signal) {
  if (config.ownerStrategy.enabled) return attemptOwnerEntry(signal);
  return attemptLegacyEntry(signal);
}

const ownerGmgn = { budget: null, gate: null, cache: new Map() };

export function ownerSnapshotWindow(now, rules = config.ownerStrategy) {
  const to = now - (now % 60_000);
  const from = to - rules.pocLookbackHours * 3_600_000;
  return { from, to };
}

export function createOwnerMarketData(overrides = {}) {
  const rules = { ...config.ownerStrategy, ...overrides.rules };
  if (!ownerGmgn.budget) ownerGmgn.budget = createRequestBudget(rules);
  if (!ownerGmgn.gate) ownerGmgn.gate = createGmgnGate();
  return createMarketData(rules, {
    apiKey: overrides.apiKey ?? process.env.GMGN_API_KEY ?? "",
    fetchImpl: overrides.fetchImpl ?? gmgnFetch,
    now: overrides.now ?? Date.now,
    sleep: overrides.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
    budget: overrides.budget ?? ownerGmgn.budget,
    gate: overrides.gate ?? ownerGmgn.gate,
    cache: overrides.cache ?? ownerGmgn.cache,
    deadline: overrides.deadline,
  });
}

async function attemptOwnerEntry(signal) {
  const rules = config.ownerStrategy;
  const book = Array.isArray(store.data.shadowBook) ? store.data.shadowBook : [];
  const now = Date.now();
  const cooldownMs = Number(rules.screenCooldownMs) || 0;
  const retryDue = signal.gmgnRetryAt > now ? false : signal.gmgnRetryAt > 0;
  if ((isExternal(signal) || signal.source === "discovery") && signal.lastScreenAt && cooldownMs > 0 && now - signal.lastScreenAt < cooldownMs && !retryDue) {
    return "fabriq screen cooldown";
  }
  const window = ownerSnapshotWindow(now, rules);
  let snapshot;
  try {
    snapshot = await pursuitDeps.createMarketData(signal.deadline).snapshot(signal.mint, {
      ...window,
      deadline: signal.deadline,
    });
  } catch (error) {
    const reason = `market data error: ${error.message}`;
    safeScreeningLog({ now, signal, snapshot: null, book, rules, reason });
    return reason;
  }
  if (signal.done) return null;
  const gmgnCalls = snapshot?.gmgnCalls ?? 0;
  if (snapshot?.retry) {
    signal.gmgnRetryAt = snapshot.retryAt || now + 1000;
    log("gmgn", `queued ${signal.mint.slice(0, 8)} ${snapshot.reason}; calls=${gmgnCalls}`);
    log("entry", formatScreenSummary(signal.mint, { pass: false, reasons: [snapshot.reason], display: { checks: {} } }, { gmgnCalls }));
    return snapshot.reason;
  }
  signal.gmgnRetryAt = 0;
  if (signal.pool && snapshot?.ok) snapshot = { ...snapshot, poolAddress: signal.pool };
  snapshot = await attachPoolVolume(signal, snapshot);
  if (snapshot?.ok) {
    try {
      snapshot = await enrichMissingMarket(snapshot, {
        mint: signal.mint,
        pool: signal.pool || snapshot.poolAddress,
        solMint: rules.quoteMint,
        fetchImpl: pursuitDeps.fetchImpl,
        meteoraPoolsUrl: rules.meteoraPoolsUrl,
        dexscreenerTokensUrl: rules.dexscreenerTokensUrl,
      });
      if (snapshot?.fallbackErrors?.length) log("entry", `market fallback for ${signal.mint.slice(0, 8)}: ${snapshot.fallbackErrors.join("; ")}`);
    } catch (error) {
      log("entry", `market fallback failed for ${signal.mint.slice(0, 8)}: ${error.message}`);
    }
  }
  if (isExternal(signal) || signal.source === "discovery") signal.lastScreenAt = now;
  const screened = snapshot?.ok === false
    ? { pass: false, reasons: [snapshot?.reason || "market snapshot unavailable"], display: { checks: {} } }
    : evaluateEntry(snapshot, rules);
  log("entry", formatScreenSummary(signal.mint, screened, { gmgnCalls }));
  const decision = planShadowVariants({ signal, snapshot, book, rules, now });
  const logged = safeScreeningLog({ now, signal, snapshot, book, rules, result: decision, reason: decision.ok ? "shadow proposal recorded" : decision.reason });
  if (logged) {
    for (const proposal of decision.proposals || []) proposal.decisionId = logged.id;
  }
  if (signal.done) return null;
  if (!decision.ok) {
    log("entry", `shadow skip ${signal.mint.slice(0, 8)}: ${decision.reason}`);
    if (decision.terminal) {
      endSignal(signal, decision.reason);
      return null;
    }
    return decision.reason;
  }
  for (const skip of decision.skipped || []) {
    log("entry", `${shadowVariantLabel(skip.variant)} shadow skip ${signal.mint.slice(0, 8)}: ${skip.reason}`);
  }
  store.data.shadowBook = [...book, ...decision.proposals];
  store.data.attempts[signal.mint] = {
    at: now,
    mint: signal.mint,
    pool: decision.proposals[0].poolAddress,
    wallets: decision.proposals[0].wallets,
    status: "proposed",
    failures: 0,
    position: decision.proposals[0].id,
    positions: decision.proposals.map(proposal => proposal.id),
    variants: decision.proposals.map(proposal => proposal.variant),
    txs: [],
    shadow: true,
  };
  store.save();
  endSignal(signal, "shadow proposal recorded");
  for (const proposal of decision.proposals) {
    const tag = proposal.shadowLabel || shadowVariantLabel(proposal.variant);
    log("entry", `${tag} Would open ${proposal.totalSol} SOL (${proposal.legs.map(leg => `${leg.strategy} ${leg.amountSol}`).join(" + ")}) on ${signal.mint.slice(0, 8)}; nothing submitted`);
    notifyAbout(signal, `${tag} Shadow proposal (${sourceLabel(signal)}): ${proposal.totalSol} SOL split ${proposal.legs.map(leg => `${leg.amountSol} ${leg.strategy}`).join(" + ")} on ${signal.mint.slice(0, 8)}. Not submitted.`);
  }
  return null;
}

async function attachPoolVolume(signal, snapshot) {
  if (!snapshot?.ok || snapshot.poolVolume5mUsd != null) return snapshot;
  const pool = signal.pool || snapshot.poolAddress;
  if (!pool) return snapshot;
  try {
    const detail = await poolDetail(pool, "5m");
    const volume = Number(detail?.volume);
    const liquidity = Number(detail?.tvl);
    return {
      ...snapshot,
      poolVolume5mUsd: Number.isFinite(volume) ? volume : null,
      poolLiquidityUsd: Number.isFinite(liquidity) && liquidity > 0 ? liquidity : snapshot.poolLiquidityUsd,
    };
  } catch {
    return snapshot;
  }
}

function noteShadowLiquidity(livePositions) {
  if (!store?.data?.shadowBook?.length) return;
  const now = Date.now();
  let changed = false;
  store.data.shadowBook = store.data.shadowBook.map(position => {
    if (position.status !== "proposed") return position;
    const live = livePositions.find(item => item.base_mint === position.mint || item.position === position.id);
    if (!live || live.active_bin == null && live.unclaimed_fees_usd == null) return position;
    const simulated = simulateLiquidity(position, {
      at: now,
      activeBin: live.active_bin,
      lowerBin: live.lower_bin,
      upperBin: live.upper_bin,
      unclaimedFeesUsd: live.unclaimed_fees_usd,
      tokenFeesUsd: live.unclaimed_fee_token_usd ?? null,
      solFeesUsd: live.unclaimed_fee_sol_usd ?? null,
      price: live.quote_price ?? null,
      upperPrice: live.upper_price ?? null,
      binStep: live.bin_step ?? null,
      solPriceUsd: live.sol_price_usd ?? null,
    }, rulesForShadowPosition(position, config.ownerStrategy), now);
    if (simulated.events.length) changed = true;
    for (const event of simulated.events) {
      try { recordLiquidity(event, now); } catch (error) { log("decision", `liquidity log failed: ${error.message}`); }
    }
    return simulated.position;
  });
  if (changed) store.save();
}

function safeScreeningLog(input) {
  try { return recordScreening(input); }
  catch (error) { log("decision", `screening log failed: ${error.message}`); return null; }
}

function safeExitLog(input) {
  try { return recordExit(input); }
  catch (error) { log("decision", `exit log failed: ${error.message}`); return null; }
}

export function reviewShadowBook(book, tick) {
  const now = tick?.at ?? Date.now();
  const managed = applyShadowLiquidity(book, tick, now);
  const exits = [];
  const next = managed.map(position => {
    if (tick.mint && position.mint !== tick.mint) return position;
    const stepped = stepShadowPosition(position, tick, rulesForShadowPosition(position, config.ownerStrategy));
    if (stepped.exit?.action) exits.push({ id: position.id, ...stepped.exit });
    return stepped.position;
  });
  const stepped = { book: next, exits };
  for (const exit of stepped.exits) {
    const position = stepped.book.find(item => item.id === exit.id);
    safeExitLog({ now, position, reason: exit.reason, pnlPct: position?.pnlPct, exitPrice: tick?.quotePrice });
    try { recordLiquidity(liquidityCloseSummary(position, now), now); } catch (error) { log("decision", `liquidity summary failed: ${error.message}`); }
  }
  return stepped;
}

function applyShadowLiquidity(book, observation, now) {
  return (book || []).map(position => {
    if (position?.status !== "proposed") return position;
    if (observation?.activeBin == null && observation?.unclaimedFeesUsd == null) return position;
    const simulated = simulateLiquidity(position, observation, rulesForShadowPosition(position, config.ownerStrategy), now);
    for (const event of simulated.events) {
      try { recordLiquidity(event, now); } catch (error) { log("decision", `liquidity log failed: ${error.message}`); }
    }
    return simulated.position;
  });
}

async function attemptLegacyEntry(signal) {
  const mint = signal.mint;
  const attempt = store.data.attempts[mint];
  // One attempt chain per mint; bounded retries only for temporary failures.
  if (attempt && ["entered", "proposed", "submitting"].includes(attempt.status)) {
    endSignal(signal, `mint already attempted (${attempt.status})`);
    return null;
  }
  if (attempt?.status === "failed" && (attempt.failures ?? 0) >= 2) {
    endSignal(signal, "deploy failed repeatedly");
    return null;
  }

  // A failed position read is unavailable data, never "no positions".
  const positions = await getMyPositions({ force: true }).catch(() => null);
  if (!positions || positions.error || !Array.isArray(positions.positions)) return "position read unavailable";
  if (positions.positions.length >= config.risk.maxPositions) {
    endSignal(signal, "portfolio full");
    return null;
  }

  // Focused screening: this mint and its eligible pools only.
  let screened;
  try {
    screened = await screenMint(mint);
  } catch (e) {
    return `screening error: ${e.message}`;
  }
  if (!screened.pass) {
    if (screened.terminal) {
      endSignal(signal, `blocked: ${screened.reason}`);
      return null;
    }
    return screened.reason;
  }

  const gate = await finalRecheck(signal, screened);
  if (gate) return gate;

  const balances = await getWalletBalances({ force: true, nativeOnly: true });
  if (balances.error || !Number.isFinite(balances.sol)) return "balance read unavailable";
  const amountY = computeDeployAmount(balances.sol);
  if (balances.sol < config.management.minSolToOpen + config.management.gasReserve) {
    endSignal(signal, "insufficient spendable SOL");
    return null;
  }

  const pool = screened.pool;
  const binsBelow = computeBinsBelow(pool.volatility);
  // Checkpoint before building anything: a crash mid-sequence leaves a
  // recovery pointer instead of a silent duplicate-entry risk.
  store.data.attempts[mint] = {
    at: Date.now(), mint, pool: pool.pool_address, wallets: signal.events.map(e => e.wallet),
    status: "submitting", failures: attempt?.failures ?? 0, position: null, txs: [],
  };
  store.save();

  let submitted = 0;
  const result = await executeTool("deploy_position", {
    pool_address: pool.pool_address,
    amount_y: amountY,
    bins_below: binsBelow,
    before_submit: async () => {
      // Gate only the first transaction of the sequence. Once creation has
      // been sent, completing the sequence is safer than abandoning a
      // half-built position.
      if (submitted++ > 0) return;
      const fresh = await finalRecheck(signal, screened);
      if (fresh) throw new Error(`Pre-submit recheck failed: ${fresh}`);
    },
    on_prepared: position => {
      store.data.attempts[mint].position = position;
      store.save();
    },
  }).catch(e => ({ error: e.message }));

  const record = store.data.attempts[mint];
  const ok = result && result.success !== false && !result.error && !result.blocked;
  if (ok) {
    record.status = result.dry_run ? "proposed" : "entered";
    record.position = result.position ?? record.position;
    record.txs = result.txs ?? [];
    record.amountSol = amountY;
    store.save();
    endSignal(signal, record.status === "proposed" ? "shadow proposal recorded" : "entered");
    const label = result.dry_run ? "[SHADOW] Would deploy" : "Deployed";
    log("entry", `${label} ${amountY} SOL → pool ${pool.pool_address.slice(0, 8)} mint ${mint.slice(0, 8)} (${binsBelow} bins below, ${signal.events.length}-wallet convergence)`);
    notifyAbout(signal, `${result.dry_run ? "🕯️ Shadow proposal" : "✅ Entry"} (${sourceLabel(signal)}): ${amountY} SOL → ${pool.pool_address.slice(0, 8)} (mint ${mint.slice(0, 8)})`);
    return null;
  }

  record.status = "failed";
  record.failures = (record.failures ?? 0) + 1;
  record.error = result?.error || result?.reason || "unknown";
  if (Array.isArray(record.txs) && record.txs.length > 0) record.note = "transaction submitted before failure — outcome uncertain";
  store.save();
  return `deploy failed (${record.error})`;
}

// Immediate pre-entry conditions: the triggering wallets still hold their
// exposure, the market has not run away since screening, and spendable funds
// cover the entry. Returns null when everything holds, else the reason.
async function finalRecheck(signal, screened) {
  let present = 0;
  for (const e of signal.events) {
    try { if (await exposureStillPresent(e)) present++; } catch { /* unreadable position = not confirmed */ }
  }
  if (present < config.standalone.walletThreshold) {
    return `wallet exposure gone (${present}/${signal.events.length} remain)`;
  }
  try {
    const fresh = await poolDetail(screened.pool.pool_address);
    const base = Number(screened.pool.pool_price);
    const now = Number(fresh.pool_price);
    if (!(base > 0) || !(now > 0)) return "price unavailable for move check";
    const movePct = Math.abs(now - base) / base * 100;
    if (movePct > config.standalone.maxPriceMovePct) return `price moved ${movePct.toFixed(1)}% since screening`;
  } catch (e) {
    return `fresh pool read failed (${e.message})`;
  }
  const balances = await getWalletBalances({ force: true, nativeOnly: true });
  if (balances.error || !Number.isFinite(balances.sol)) return "balance read unavailable";
  if (balances.sol < config.management.minSolToOpen + config.management.gasReserve) return "insufficient spendable SOL";
  return null;
}

// ─── Exits (deterministic, no LLM) ──────────────────────────────────────────

// One management pass: trailing/rule exits and fee claims. Never triggers
// screening — an empty portfolio just waits for the next convergence signal.
export async function markShadowPaperBook(now = Date.now()) {
  const book = Array.isArray(store?.data?.shadowBook) ? store.data.shadowBook : [];
  if (!book.some(position => position.status === "proposed")) return book;
  const next = [];
  const poolReads = new Map();
  for (const position of book) {
    if (position.status !== "proposed" || !position.poolAddress || !position.range) {
      next.push(position);
      continue;
    }
    const tag = position.shadowLabel || shadowVariantLabel(position.variant);
    if (!poolReads.has(position.poolAddress)) {
      try { poolReads.set(position.poolAddress, { pool: await poolDetail(position.poolAddress, "5m") }); }
      catch (error) { poolReads.set(position.poolAddress, { error }); }
    }
    const cached = poolReads.get(position.poolAddress);
    if (cached.error) {
      log("paper", `${tag} paper mark skipped ${position.mint?.slice(0, 8)}: ${cached.error.message}`);
      next.push(position);
      continue;
    }
    const pool = cached.pool;
    const price = Number(pool.pool_price);
    const binStep = Number(position.binStep ?? pool.pool_config?.bin_step ?? pool.dlmm_params?.bin_step);
    const activeBin = Number.isFinite(Number(pool.active_bin)) ? Number(pool.active_bin) : binIdForPrice(price, binStep);
    const lowerBin = binIdForPrice(position.range.lower, binStep);
    const upperBin = binIdForPrice(position.range.upper, binStep);
    const feePct = Number(pool.base_fee_percentage ?? pool.fee_pct);
    const tick = {
      at: now,
      mint: position.mint,
      activeBin,
      lowerBin: position.lowerBin ?? lowerBin,
      upperBin: position.upperBin ?? upperBin,
      binStep,
      price,
      quotePrice: price,
      priceDenomination: "quote",
      pnlDenomination: "quote",
      volumeUsd: Number(pool.volume),
      poolVolume5mUsd: Number(pool.volume),
      poolTvlUsd: Number(pool.tvl),
      liquidityUsd: Number(pool.tvl),
      feeRate: Number.isFinite(feePct) ? feePct / 100 : null,
      solPriceUsd: Number(pool.token_y?.price) || null,
    };
    const reviewed = reviewShadowBook([position], tick);
    const updated = reviewed.book[0];
    if (reviewed.exits.length) {
      const summary = paperExitSummary(updated, { solPriceUsd: tick.solPriceUsd });
      updated.paperPnlSol = updated.liquidity?.paperValueSol == null ? null : updated.liquidity.paperValueSol + (updated.liquidity.feesEarnedSol || 0) - (updated.liquidity.estimatedCostSol || 0) - (updated.liquidity.slippageSol || 0) - (updated.totalSol || 0.5);
      updated.paperDay = new Date(now).toISOString().slice(0, 10);
      log("paper", summary);
      void notify(summary);
    }
    next.push(updated);
  }
  store.data.shadowBook = next;
  store.save();
  return next;
}

export async function manageOnce() {
  if (manageBusy || shuttingDown) return null;
  manageBusy = true;
  try {
    await markShadowPaperBook();
    const live = await getMyPositions({ force: true }).catch(() => null);
    if (!live || live.error || !Array.isArray(live.positions)) {
      log("manage_warn", "Position read unavailable — holding this cycle");
      return null;
    }
    syncOpenPositions(live.positions.map(p => p.position));
    noteShadowLiquidity(live.positions);
    if (live.positions.length === 0) return "No open positions";
    for (const p of live.positions) {
      recordPositionSnapshot(p.pool, p);
      // Slow backstop: raise peaks immediately and act on detected exits.
      // Real-time confirmation lives in the fast poller below.
      confirmPeak(p.position, p.pnl_pct, 1);
      const exit = updatePnlAndCheckExits(p.position, p, config.management);
      const closeRule = exit
        ? { action: "CLOSE", rule: "exit", reason: exit.reason }
        : getDeterministicCloseRule(p, config.management);
      let action = null;
      if (closeRule?.action === "CLOSE") {
        action = { tool: "close_position", args: { position_address: p.position, reason: closeRule.reason }, label: `close (${closeRule.reason})` };
      } else if ((p.unclaimed_fees_usd ?? 0) >= config.management.minClaimAmount) {
        action = { tool: "claim_fees", args: { position_address: p.position }, label: "claim fees" };
      }
      // LLM-set free-text instructions have no execution path in standalone — hold.
      if (!action) continue;
      const res = await executeTool(action.tool, action.args).catch(e => ({ error: e.message }));
      const ok = res?.success !== false && !res?.error && !res?.blocked;
      const outcome = res?.dry_run ? "shadow (not submitted)" : ok ? "done" : `FAILED — ${res?.error || res?.reason || "unknown"}`;
      log("manage", `${p.pair ?? p.position.slice(0, 8)}: ${action.label} ${outcome}`);
      if (action.tool === "close_position") safeExitLog({ position: p, reason: closeRule.reason, pnlPct: p.pnl_pct });
    }
    return null;
  } finally {
    manageBusy = false;
  }
}

// Fast exit poller (RPC + Meteora deposits, no LLM). An exit fires only after
// `confirmTicks` consecutive confirming polls; confirmed exits close directly.
function startPnlPoller() {
  const pollMs = Math.max(1, Number(config.pnl.pollIntervalSec ?? 3)) * 1000;
  const confirmTicks = Math.max(1, Number(config.pnl.confirmTicks ?? 2));
  timers.pnl = setInterval(async () => {
    if (manageBusy || pollBusy || shuttingDown) return;
    if (getTrackedPositions(true).length === 0) return;
    pollBusy = true;
    try {
      const live = await getMyPositions({ force: true, silent: true }).catch(() => null);
      if (!live?.positions?.length) return;
      noteShadowLiquidity(live.positions);
      for (const p of live.positions) {
        confirmPeak(p.position, p.pnl_pct, confirmTicks);
        const exit = updatePnlAndCheckExits(p.position, p, config.management);
        const closeRule = exit ? null : getDeterministicCloseRule(p, config.management);
        let signal = null, reason = null;
        if (exit) { signal = exit.action ?? "EXIT"; reason = exit.reason; }
        else if (closeRule) { signal = `RULE_${closeRule.rule}`; reason = closeRule.reason; }
        const { fire } = registerExitSignal(p.position, signal, confirmTicks);
        if (!signal || !fire) continue;
        log("poll", `Exit confirmed (${confirmTicks} ticks): ${p.pair ?? p.position.slice(0, 8)} — ${reason} — closing`);
        manageBusy = true; // hold the slow cycle off this position
        try {
          const res = await executeTool("close_position", { position_address: p.position, reason }).catch(e => ({ error: e.message }));
          const ok = res?.success !== false && !res?.error && !res?.blocked;
          const outcome = res?.dry_run ? "shadow (not submitted)" : ok ? "closed" : `close FAILED — ${res?.error || res?.reason || "unknown"}`;
          log("poll", `${p.pair ?? p.position.slice(0, 8)}: ${outcome}`);
          safeExitLog({ position: p, reason, pnlPct: p.pnl_pct });
        } finally {
          manageBusy = false;
        }
        break; // one action per tick
      }
    } finally {
      pollBusy = false;
    }
  }, pollMs);
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

function startHeartbeat() {
  timers.heartbeat = setInterval(() => {
    const stats = monitor?.stats ?? {};
    const active = Object.values(store.data.signals).filter(s => !s.done).length;
    const activePursuits = signalInflight.size;
    const pending = Object.keys(store.data.pending).length;
    const lag = stats.lastLagMs != null ? `${(stats.lastLagMs / 1000).toFixed(1)}s` : "n/a";
    const mode = transactionsAreDryRun() ? (config.standalone.shadow ? "shadow" : "dry-run") : "live";
    log("heartbeat", `mode=${mode} | monitor tx=${stats.transactions ?? 0} entries=${stats.entries ?? 0} lag=${lag} pending=${pending} errors=${stats.errors ?? 0} | signals active=${active} pursuing=${activePursuits} queued=${signalQueue.length}`);
    store.prune();
    store.save();
    const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    if (store.data.paperRollupDay !== day) {
      const line = paperDailyRollup(store.data.shadowBook || [], day);
      store.data.paperRollupDay = day;
      store.save();
      log("paper", line);
      void notify(line);
    }
  }, 60_000);
}

function onWalletSignal(signal) {
  const mint = signal?.mint ? signal.mint.slice(0, 8) : "?";
  if (config.ownerStrategy.requireWalletConfluence === true) {
    onSignal(signal);
    return;
  }
  log("signal", `Wallet confluence on ${mint} logged; requireWalletConfluence is false, so it does not gate an entry`);
}

export function ingestDiscoveryPools(pools, now = Date.now()) {
  if (!store) return [];
  const limit = Math.max(0, Number(config.ownerStrategy.poolDiscoveryMaxNew) || 0);
  const opened = [];
  for (const candidate of pools || []) {
    if (opened.length >= limit) break;
    const result = acceptDiscoveryPool(store, candidate, now);
    if (result.action === "open") {
      opened.push(result.signal);
      log("discovery", `Candidate ${candidate.mint.slice(0, 8)} pool=${candidate.pool ? candidate.pool.slice(0, 8) : "n/a"}`);
      enqueueSignal(result.signal);
    }
  }
  return opened;
}

function startDiscoveryWatch() {
  const rules = config.ownerStrategy;
  if (rules.poolDiscoveryEnabled === false) return () => {};
  const poller = createDiscoveryPoller({
    rules,
    pollSec: rules.poolDiscoveryPollSec,
    fetchImpl: (...args) => globalThis.fetch(...args),
    log: message => log("discovery", message),
    onPools: pools => { ingestDiscoveryPools(pools); },
  });
  void poller.start();
  log("discovery", `Watching Meteora DLMM pools every ${rules.poolDiscoveryPollSec}s (maxNew=${rules.poolDiscoveryMaxNew})`);
  return () => poller.stop();
}

function startFabriqWatch() {
  const fabriq = config.externalSignals?.fabriq;
  if (!fabriq?.enabled) return () => {};
  const poller = createFabriqPoller({
    url: fabriq.url,
    pollSec: fabriq.pollSec,
    userAgent: fabriq.userAgent,
    log: message => log("fabriq", message),
    onAlerts: alerts => { ingestFabriqAlerts(alerts); },
  });
  void poller.start();
  log("fabriq", `Watching ${fabriq.url} every ${fabriq.pollSec}s as a trigger (maxActive=${fabriq.maxActive}, staleAfterSec=${fabriq.staleAfterSec}). First poll ignores posts older than ${fabriq.pollSec * 3}s`);
  return () => poller.stop();
}

function startGmgnTrendingWatch() {
  const rules = config.externalSignals?.gmgnTrending;
  if (!rules?.enabled) return () => {};
  if (!process.env.GMGN_API_KEY) {
    log("gmgn", "Trending watch is enabled but GMGN_API_KEY is not set, so it is off");
    return () => {};
  }
  if (!ownerGmgn.gate) ownerGmgn.gate = createGmgnGate();
  const poller = createGmgnTrendingPoller({
    rules,
    gate: ownerGmgn.gate,
    log: message => log("gmgn", message),
    onAlerts: alerts => { ingestGmgnAlerts(alerts); },
  });
  void poller.start();
  log("gmgn", `Watching GMGN trending every ${rules.pollSec}s as a trigger: 5m vol >= $${rules.minVolume5mUsd}, mcap >= $${rules.minMarketCapUsd}, bundled < ${Math.round(rules.maxBundlerRate * 100)}% (staleAfterSec=${rules.staleAfterSec})`);
  return () => poller.stop();
}

function startSeaStateWatch() {
  const rules = config.seaState;
  if (!rules?.enabled) return () => {};
  const scheduler = createSeaStateScheduler({
    rules,
    log: message => log("sea", message),
    notify,
  });
  void scheduler.start();
  log("sea", `Daily DLMM sea state at ${rules.runAtUtc} UTC (${rules.lookbackDays}-day average, Telegram ${rules.notify ? "on" : "off"})`);
  return () => scheduler.stop();
}

function startWeeklyReport() {
  const rules = config.coinCycles;
  if (!rules?.enabled) return () => {};
  const scheduler = createWeeklyScheduler({
    rules,
    log: message => log("weekly", message),
    notify,
  });
  void scheduler.start();
  log("weekly", `Weekly coin-cycle report Mondays ${rules.runAtUtc} UTC (${rules.windowHours}h window, bounce +${rules.bouncePct}%)`);
  return () => scheduler.stop();
}

function startFleetCensus() {
  const rules = config.fleetCensus;
  if (!rules?.enabled) return () => {};
  const wallets = () => fleetWallets(config.ownerStrategy?.wallets || []);
  const census = createFleetCensus({ rules, wallets, log: message => log("fleet", message) });
  void census.start();
  log("fleet", `Fleet census every ${rules.everyMin}m over ${wallets().length} wallets`);
  return () => census.stop();
}

function startDashboardServer() {
  const rules = config.dashboard;
  if (!rules?.enabled) return async () => {};
  const handle = startDashboard({ rules, buildSnapshot: createSnapshotBuilder({ config }), log: message => log("dashboard", message) });
  return handle ? handle.close : async () => {};
}

function acquireLock() {
  lockPath = repoPath("standalone.lock");
  if (fs.existsSync(lockPath)) {
    const pid = Number(fs.readFileSync(lockPath, "utf8").trim());
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { /* not running or invalid pid */ }
    if (alive && pid !== process.pid) throw new Error(`Another standalone instance is running (pid ${pid}) — refusing to start`);
    log("runtime", `Removing stale standalone lock (pid ${pid || "unknown"} is not running)`);
    fs.rmSync(lockPath);
  }
  fs.writeFileSync(lockPath, String(process.pid));
}

async function shutdown(signalName) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("runtime", `${signalName} received — shutting down`);
  for (const timer of Object.values(timers)) clearInterval(timer);
  try { stopFabriq(); } catch { /* best-effort */ }
  try { stopGmgnTrending(); } catch { /* best-effort */ }
  try { stopSeaState(); } catch { /* best-effort */ }
  try { stopWeekly(); } catch { /* best-effort */ }
  try { stopFleet(); } catch { /* best-effort */ }
  try { await Promise.race([stopDashboard(), sleep(2000)]); } catch { /* best-effort */ }
  try { stopDiscovery(); } catch { /* best-effort */ }
  try { stopAdmin?.(); } catch { /* best-effort */ }
  try { await monitor?.stop(); } catch { /* best-effort */ }
  // Best-effort stop notice; never let a slow Telegram call hold shutdown.
  await Promise.race([notify(`🛑 Meridian stopped (${signalName})`), sleep(3000)]).catch(() => {});
  try { if (lockPath) fs.rmSync(lockPath, { force: true }); } catch { /* best-effort */ }
  process.exit(0);
}

export async function startStandalone() {
  if (!config.standalone.monitorRpcUrl) throw new Error("Standalone requires RPC_URL or MONITOR_RPC_URL");
  acquireLock();

  store = new MonitorStore();
  const dropped = dropUnfinishedSignals(store);
  if (dropped) log("runtime", `Dropped ${dropped} unfinished signal(s) from the previous process so they can re-trigger`);
  for (const [mint, attempt] of Object.entries(store.data.attempts)) {
    if (attempt.status === "submitting") {
      log("runtime_warn", `Mint ${mint.slice(0, 8)} was mid-submit at shutdown (position ${attempt.position ?? "unknown"}, txs ${attempt.txs?.length ?? 0}) — reconcile on-chain before re-enabling entries`);
    }
  }

  monitor = new WalletMonitor(store, config.standalone, { onSignal: onWalletSignal, wallets: watchedWallets });
  stopFabriq = startFabriqWatch();
  stopGmgnTrending = startGmgnTrendingWatch();
  stopSeaState = startSeaStateWatch();
  stopWeekly = startWeeklyReport();
  stopFleet = startFleetCensus();
  stopDashboard = startDashboardServer();
  stopDiscovery = startDiscoveryWatch();
  const modeLabel = transactionsAreDryRun()
    ? (config.standalone.shadow ? "SHADOW MODE (proposals recorded, nothing submitted)" : "DRY RUN (shadow is off, but DRY_RUN=true still blocks submits)")
    : "LIVE MODE";
  const deadlineLabel = config.standalone.screeningDeadlineSec == null ? "none" : `${config.standalone.screeningDeadlineSec}s`;
  log("runtime", `Standalone starting — ${modeLabel} | threshold=${config.standalone.walletThreshold} wallets / ${config.standalone.windowSec}s window | screening deadline=${deadlineLabel} | active signals=${config.standalone.maxActiveSignals}`);

  await monitor.start();
  if (!monitor.healthy()) {
    log("runtime_warn", "Monitor baseline incomplete — wallets without a portfolio baseline produce no signals until reconciliation succeeds");
  }

  // Entries come only from signals; exits run on their own cadences.
  timers.manage = setInterval(() => { void manageOnce(); }, Math.max(1, config.schedule.managementIntervalMin) * 60_000);
  startPnlPoller();
  startHeartbeat();
  timers.paper = setInterval(() => { void markShadowPaperBook().catch(error => log("paper", `SHADOW / paper mark failed: ${error.message}`)); }, 30_000);
  void manageOnce();
  stopAdmin = startAdmin({
    monitor,
    activeSignals: () => Object.values(store.data.signals).filter(s => !s.done).length,
  });

  const trackedWallets = Object.keys(store.data.wallets).length;
  const started = transactionsAreDryRun()
    ? (config.standalone.shadow ? "SHADOW (nothing submitted)" : "DRY RUN (nothing submitted)")
    : "LIVE";
  void notify(`🤖 Meridian started — ${started}\n${trackedWallets} wallet(s) monitored | trigger: ${config.standalone.walletThreshold} within ${config.standalone.windowSec}s | exits: ${config.pnl.pollIntervalSec}s poller`);

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  log("runtime", `Running — exits every ${config.schedule.managementIntervalMin}m + ${config.pnl.pollIntervalSec}s poller; waiting for wallet convergence`);
}
