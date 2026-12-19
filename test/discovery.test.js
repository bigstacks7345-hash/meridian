import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OWNER_STRATEGY } from "../strategy/defaults.js";
import { passingSnapshot } from "../strategy/fixtures.js";
import { planShadowEntry } from "../strategy/shadow.js";
import { createDiscoveryPoller, discoveryUrl, parseDiscoveryPools, screenDiscoveryPools } from "../standalone/discovery.js";
import { acceptDiscoveryPool, MonitorStore } from "../standalone/store.js";

const rules = OWNER_STRATEGY;
const mint = "MintDiscover11111111111111111111111111111";
const sol = rules.quoteMint;

test("wallet confluence is off by default and discovery does not need a watched wallet", () => {
  assert.equal(rules.requireWalletConfluence, false);
  assert.equal(rules.poolDiscoveryEnabled, false);
  const snapshot = passingSnapshot(mint);
  const open = planShadowEntry({
    signal: { mint, source: "discovery", pool: "PoolDiscover", events: [] },
    snapshot,
    book: [],
    rules,
    now: Date.now(),
  });
  assert.equal(open.ok, true, open.reason);
  assert.equal(open.proposal.source, "discovery");
  assert.equal(open.proposal.submitted, false);
  const gated = planShadowEntry({
    signal: { mint, source: "discovery", pool: "PoolDiscover", events: [] },
    snapshot,
    book: [],
    rules: { ...rules, requireWalletConfluence: true },
    now: Date.now(),
  });
  assert.equal(gated.ok, false);
  assert.match(gated.reason, /convergence/);
  const oneWallet = planShadowEntry({
    signal: { mint, events: [{ wallet: rules.wallets[0], mint, pool: "PoolA", at: Date.now(), depositSol: 1 }] },
    snapshot,
    book: [],
    rules,
    now: Date.now(),
  });
  assert.equal(oneWallet.ok, true, oneWallet.reason);
});

test("Meteora discovery keeps token/SOL pools inside the bin and liquidity bands", () => {
  const url = new URL(discoveryUrl(rules));
  assert.match(url.href, /dlmm\.datapi\.meteora\.ag\/pools/);
  assert.equal(url.searchParams.get("sort_by"), "fee_tvl_ratio_1h:desc");
  assert.equal(url.searchParams.get("page_size"), "30");
  assert.match(url.searchParams.get("filter_by"), /tvl>=10000/);
  assert.match(url.searchParams.get("filter_by"), /tvl<=150000/);
  assert.match(url.searchParams.get("filter_by"), new RegExp(`token_y=${sol}`));
  assert.equal(url.searchParams.get("sort_by") === "tvl:desc", false);
  const pools = parseDiscoveryPools({
    data: [
      { token_x: { address: mint }, token_y: { address: sol }, address: "PoolOk", tvl: 40_000, dlmm_params: { bin_step: 100 }, volume: 50_000 },
      { token_x: { address: mint }, token_y: { address: sol }, address: "PoolLive", tvl: 45_818, pool_config: { bin_step: 80 }, volume: { "5m": null, "1h": 12_000 } },
      { token_x: { address: "OtherMint111111111111111111111111111111" }, token_y: { address: "usdc" }, address: "PoolUsdc", tvl: 40_000, bin_step: 100 },
      { token_x: { address: mint }, token_y: { address: sol }, address: "PoolThin", tvl: 1_000, bin_step: 100 },
      { token_x: { address: mint }, token_y: { address: sol }, address: "PoolDeep", tvl: 620_000, pool_config: { bin_step: 100 } },
      { token_x: { address: mint }, token_y: { address: sol }, address: "PoolStep", tvl: 40_000, bin_step: 20 },
    ],
  }, rules);
  assert.equal(pools.length, 2);
  assert.equal(pools[0].pool, "PoolOk");
  assert.equal(pools[1].pool, "PoolLive");
  assert.equal(pools[1].binStep, 80);
  assert.equal(pools[1].volume5mUsd, 12_000);
  assert.equal(pools[0].source, "discovery");
});

test("a discovery poll asks for the small TVL band and logs fetched, passed, and forwarded", async () => {
  const logs = [];
  const requested = [];
  const body = {
    data: [
      { token_x: { address: mint }, token_y: { address: sol }, address: "PoolA", tvl: 40_000, pool_config: { bin_step: 100 }, volume: { "1h": 9_000 } },
      { token_x: { address: "MintDiscover22222222222222222222222222222" }, token_y: { address: sol }, address: "PoolB", tvl: 55_000, pool_config: { bin_step: 100 }, volume: { "1h": 8_000 } },
      { token_x: { address: "MintDiscover33333333333333333333333333333" }, token_y: { address: sol }, address: "PoolC", tvl: 70_000, pool_config: { bin_step: 80 }, volume: { "1h": 7_000 } },
      { token_x: { address: mint }, token_y: { address: sol }, address: "PoolHuge", tvl: 2_000_000, pool_config: { bin_step: 100 } },
    ],
  };
  const screened = screenDiscoveryPools(body, rules);
  assert.equal(screened.fetched, 4);
  assert.equal(screened.passedTvl, 3);
  assert.equal(screened.pools.length, 3);

  const poller = createDiscoveryPoller({
    rules,
    pollSec: 60,
    fetchImpl: async url => {
      requested.push(String(url));
      return { ok: true, json: async () => body };
    },
    onPools: pools => pools.slice(0, rules.poolDiscoveryMaxNew),
    log: message => logs.push(message),
    schedule: () => 1,
    clear: () => {},
  });
  await poller.start();
  poller.stop();
  assert.equal(requested.length, 1);
  assert.match(requested[0], /fee_tvl_ratio_1h%3Adesc|fee_tvl_ratio_1h:desc/);
  assert.match(requested[0], /tvl%3E%3D10000|tvl>=10000/);
  assert.deepEqual(logs, ["poll fetched=4 passed=3 forwarded=2"]);
  assert.equal(rules.poolDiscoveryPollSec, 60);
  assert.equal(rules.poolDiscoveryMaxNew, 2);
});

test("a discovered mint opens one signal and respects the screen cooldown", () => {
  const file = path.join(os.tmpdir(), `meridian-discovery-${process.pid}-${Date.now()}.json`);
  const store = new MonitorStore(file);
  try {
    const now = Date.now();
    const first = acceptDiscoveryPool(store, { mint, pool: "PoolOk", binStep: 100, liquidityUsd: 40_000 }, now);
    assert.equal(first.action, "open");
    assert.equal(first.signal.source, "discovery");
    assert.equal(acceptDiscoveryPool(store, { mint, pool: "PoolOk" }, now + 1_000).action, "refresh");
    first.signal.done = true;
    first.signal.cooldownUntil = now + rules.screenCooldownMs;
    assert.equal(acceptDiscoveryPool(store, { mint, pool: "PoolOk" }, now + 2_000).action, "cooldown");
    assert.equal(acceptDiscoveryPool(store, { mint, pool: "PoolOk" }, now + rules.screenCooldownMs).action, "open");
  } finally {
    fs.rmSync(file, { force: true });
  }
});
