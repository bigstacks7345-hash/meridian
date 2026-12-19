import test from "node:test";
import assert from "node:assert/strict";
import { OWNER_STRATEGY } from "../strategy/defaults.js";
import { applyShapePreset } from "../strategy/shape-presets.js";
import { simulateLiquidity } from "../strategy/liquidity-management.js";
import { estimateFees, markHoldings, paperDailyRollup, paperExitSummary, seedHoldings } from "../strategy/paper-position.js";
import { evaluateExit } from "../strategy/rules.js";

const rules = OWNER_STRATEGY;

function position() {
  return { id: "paper-1", status: "proposed", openedAt: 0, totalSol: 0.5, lowerBin: 100, upperBin: 140, binStep: 100, livePrice: 1 };
}

function observe(activeBin, at, extra = {}) {
  return {
    at,
    activeBin,
    lowerBin: 100,
    upperBin: 140,
    binStep: 100,
    price: 1,
    quotePrice: 1,
    solPriceUsd: 100,
    unclaimedFeesUsd: 0,
    ...extra,
  };
}

test("og flip is the default and the hybrid preset stays available", () => {
  assert.equal(rules.shapePreset, "og_flip");
  assert.equal(rules.spotFraction, 0.4);
  assert.equal(rules.bidAskFraction, 0.6);
  assert.equal(rules.rangeTargetBelowEntry, 0.7);
  assert.equal(rules.rebalanceLiquidity.execute, false);
  const hybrid = applyShapePreset(rules, "hybrid_5050");
  assert.equal(hybrid.spotFraction, 0.5);
  assert.equal(hybrid.reshapeLiquidity.allowedBinMovement, 5);
  assert.equal(hybrid.rebalanceLiquidity.enabled, false);
});

test("paper holdings start as SOL and a dump converts the crossed bins", () => {
  const seeded = seedHoldings({ totalSol: 0.5, lowerBin: 100, upperBin: 102, activeBin: 102 });
  assert.equal(seeded.every(row => row.token === 0 && row.sol > 0), true);
  const dumped = markHoldings(seeded, 102, 100, 100);
  assert.ok(dumped.find(row => row.bin === 102).token > 0);
  assert.equal(dumped.find(row => row.bin === 100).token, 0);
});

test("a 10-bin drop and a 5-bin climb reshape one side, and a 2-bin break rebalances without a swap", () => {
  const seeded = simulateLiquidity(position(), observe(140, 0), rules, 0);
  assert.ok(seeded.position.liquidity.holdings.length > 0);
  const shortDrop = simulateLiquidity(seeded.position, observe(131, 61_000), rules, 61_000);
  assert.equal(shortDrop.events.some(event => event.kind === "reshape"), false);
  const dropped = simulateLiquidity(seeded.position, observe(130, 61_000), rules, 61_000);
  const reshape = dropped.events.find(event => event.kind === "reshape");
  assert.equal(reshape.reshapedSide, "token");
  assert.equal(reshape.shapeAfter, "spot_bidask_6040");
  assert.equal(reshape.label, "SHADOW / paper");
  assert.equal(reshape.executed, false);
  assert.ok(reshape.at);
  assert.equal(reshape.price, 1);

  const inside = simulateLiquidity(position(), observe(120, 0), rules, 0);
  const climbed = simulateLiquidity(inside.position, observe(125, 61_000), rules, 61_000);
  const pump = climbed.events.find(event => event.kind === "reshape");
  assert.equal(pump.reshapedSide, "sol");
  assert.equal(pump.shapeAfter, "spot_bidask_4060");

  const shy = simulateLiquidity(seeded.position, observe(141, 61_000), rules, 61_000);
  assert.equal(shy.events.some(event => event.kind === "rebalance"), false);
  const recentered = simulateLiquidity(seeded.position, observe(142, 61_000), rules, 61_000);
  const move = recentered.events.find(event => event.kind === "rebalance");
  assert.equal(move.swap, false);
  assert.equal(move.upperBin, 142);
  assert.equal(move.lowerBin, 102);
  assert.equal(move.binsAboveRange, 0);
  assert.equal(move.shape, "spot_bidask_4060");
  assert.equal(recentered.position.liquidity.holdings.length, seeded.position.liquidity.holdings.length);
});

test("paper fees need volume, fee rate and liquidity, and the exit summary is labeled shadow paper", () => {
  assert.equal(estimateFees({ volumeUsd: 10_000, feeRate: null, positionUsd: 50, poolTvlUsd: 10_000, elapsedMs: 300_000 }).ok, false);
  const earned = estimateFees({ volumeUsd: 10_000, feeRate: 0.01, positionUsd: 50, poolTvlUsd: 10_000, elapsedMs: 300_000 });
  assert.equal(earned.ok, true);
  assert.equal(earned.feesUsd, 0.5);

  const seeded = simulateLiquidity(position(), observe(140, 0), rules, 0);
  const later = simulateLiquidity(seeded.position, observe(140, 300_000, {
    volumeUsd: 10_000,
    feeRate: 0.01,
    poolTvlUsd: 10_000,
    unclaimedFeesUsd: 5,
    tokenFeesUsd: 2.5,
    solFeesUsd: 2.5,
  }), rules, 300_000);
  assert.ok(later.position.liquidity.feesEarnedUsd > 0);
  assert.equal(later.events.some(event => event.kind === "compound" && event.tokenShape === "spot" && event.solShape === "spot"), true);

  const closed = {
    ...later.position,
    status: "closed",
    closedAt: 300_000,
    closeReason: "stop loss -17%",
    poolAddress: "PoolPaper",
    paperDay: "2026-12-18",
    paperPnlSol: -0.01,
  };
  const summary = paperExitSummary(closed, { solPriceUsd: 100 });
  assert.match(summary, /^SHADOW \/ paper exit/);
  assert.match(summary, /reshapes/);
  assert.match(summary, /compounds/);
  assert.match(summary, /rebalances/);
  assert.match(summary, /fees/);
  assert.match(summary, /stop loss/);
  assert.match(paperDailyRollup([closed], "2026-12-18"), /^SHADOW \/ paper daily 2026-12-18/);

  const exit = evaluateExit(
    { status: "proposed", peakPnlPct: 0, pocValid: false, pnlDenomination: "quote", entryQuotePrice: 1 },
    { pnlDenomination: "quote", pnlPct: -17 },
    rules,
  );
  assert.equal(exit.rule, "stop");
});
