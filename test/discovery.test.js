import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OWNER_STRATEGY } from "../strategy/defaults.js";
import { passingSnapshot } from "../strategy/fixtures.js";
import { planShadowEntry } from "../strategy/shadow.js";
import { parseDiscoveryPools, discoveryUrl } from "../standalone/discovery.js";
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
  const url = discoveryUrl(rules);
  assert.match(url, /dlmm\.datapi\.meteora\.ag\/pools/);
  assert.equal(new URL(url).searchParams.get("sort_by"), "tvl:desc");
  const pools = parseDiscoveryPools({
    data: [
      { token_x: { address: mint }, token_y: { address: sol }, address: "PoolOk", tvl: 40_000, dlmm_params: { bin_step: 100 }, volume: 50_000 },
      { token_x: { address: "OtherMint111111111111111111111111111111" }, token_y: { address: "usdc" }, address: "PoolUsdc", tvl: 40_000, bin_step: 100 },
      { token_x: { address: mint }, token_y: { address: sol }, address: "PoolThin", tvl: 1_000, bin_step: 100 },
      { token_x: { address: mint }, token_y: { address: sol }, address: "PoolStep", tvl: 40_000, bin_step: 20 },
    ],
  }, rules);
  assert.equal(pools.length, 1);
  assert.equal(pools[0].pool, "PoolOk");
  assert.equal(pools[0].source, "discovery");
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
