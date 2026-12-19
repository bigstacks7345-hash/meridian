import test from "node:test";
import assert from "node:assert/strict";
import { OWNER_STRATEGY } from "../strategy/defaults.js";
import { applyShapePreset, enabledShadowVariants, rulesForVariant } from "../strategy/shape-presets.js";
import { simulateLiquidity } from "../strategy/liquidity-management.js";
import { estimateFees, markHoldings, paperDailyRollup, paperExitSummary, seedHoldings } from "../strategy/paper-position.js";
import { evaluateExit } from "../strategy/rules.js";
import { planShadowVariants } from "../strategy/shadow.js";
import { passingSnapshot } from "../strategy/fixtures.js";
import { reviewShadowBook } from "../standalone/runtime.js";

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
  assert.match(summary, /^\[SHADOW\] paper exit/);
  assert.match(summary, /reshapes/);
  assert.match(summary, /compounds/);
  assert.match(summary, /rebalances/);
  assert.match(summary, /fees/);
  assert.match(summary, /stop loss/);
  assert.match(paperDailyRollup([closed], "2026-12-18"), /^SHADOW \/ paper daily 2026-12-18/);
  assert.match(paperDailyRollup([closed], "2026-12-18"), /50\/50 exits 0/);
  assert.match(paperDailyRollup([closed], "2026-12-18"), /OG FLIP exits 1/);

  const exit = evaluateExit(
    { status: "proposed", peakPnlPct: 0, pocValid: false, pnlDenomination: "quote", entryQuotePrice: 1 },
    { pnlDenomination: "quote", pnlPct: -17 },
    rules,
  );
  assert.equal(exit.rule, "stop");
});

test("both shadow variants open on the same qualifying entry and can be toggled", () => {
  assert.deepEqual(enabledShadowVariants(rules), ["og_flip", "hybrid_50_50"]);
  const mint = "MintDual111111111111111111111111111111111";
  const now = Date.parse("2026-12-18T00:00:00Z");
  const snapshot = passingSnapshot(mint);
  const signal = { mint, source: "discovery", pool: snapshot.poolAddress };
  const both = planShadowVariants({ signal, snapshot, book: [], rules, now });
  assert.equal(both.ok, true);
  assert.equal(both.proposals.length, 2);
  const flip = both.proposals.find(proposal => proposal.variant === "og_flip");
  const hybrid = both.proposals.find(proposal => proposal.variant === "hybrid_50_50");
  assert.equal(flip.legs[0].amountSol, 0.2);
  assert.equal(flip.legs[1].amountSol, 0.3);
  assert.equal(hybrid.legs[0].amountSol, 0.25);
  assert.equal(hybrid.legs[1].amountSol, 0.25);
  assert.equal(flip.shadowLabel, "[SHADOW · OG FLIP]");
  assert.equal(hybrid.shadowLabel, "[SHADOW · 50/50]");
  assert.equal(flip.submitted, false);
  assert.equal(hybrid.submitted, false);
  assert.notEqual(flip.id, hybrid.id);

  const onlyHybrid = planShadowVariants({
    signal,
    snapshot,
    book: [],
    rules: { ...rules, shadowVariants: { og_flip: false, hybrid_50_50: true } },
    now,
  });
  assert.deepEqual(onlyHybrid.proposals.map(proposal => proposal.variant), ["hybrid_50_50"]);

  const hybridRules = rulesForVariant(rules, "hybrid_50_50");
  const flipRules = rulesForVariant(rules, "og_flip");
  assert.equal(hybridRules.hardTakeProfitPct, 5);
  assert.equal(flipRules.hardTakeProfitPct, 10);
  assert.equal(flipRules.trailActivatePct, 1.85);
  assert.equal(flipRules.trailDistancePct, 1);
  const hold = { status: "proposed", peakPnlPct: 4, pocValid: false, pnlDenomination: "quote", entryQuotePrice: 1 };
  const quote = { pnlDenomination: "quote", pnlPct: 5 };
  assert.equal(evaluateExit(hold, quote, hybridRules).rule, "hard-take-profit");
  assert.equal(evaluateExit(hold, quote, flipRules).action, null);
  assert.equal(evaluateExit(hold, { ...quote, pnlPct: 10 }, flipRules).rule, "hard-take-profit");
  assert.equal(evaluateExit({ ...hold, peakPnlPct: 2 }, { pnlDenomination: "quote", pnlPct: 1 }, flipRules).rule, "trail");
});

test("side-by-side paper books exit independently and the daily rollup shows both", () => {
  const mint = "MintPair111111111111111111111111111111111";
  const now = Date.parse("2026-12-18T12:00:00Z");
  const opened = planShadowVariants({
    signal: { mint, source: "discovery", pool: "PoolPair" },
    snapshot: passingSnapshot(mint),
    book: [],
    rules,
    now,
  });
  const book = opened.proposals.map(proposal => ({ ...proposal, status: "proposed", peakPnlPct: 4, pocValid: false }));
  const entry = book[0].entryQuotePrice;
  const reviewed = reviewShadowBook(book, { at: now + 60_000, mint, pnlDenomination: "quote", quotePrice: entry * 1.05 });
  const hybrid = reviewed.book.find(position => position.variant === "hybrid_50_50");
  const flip = reviewed.book.find(position => position.variant === "og_flip");
  assert.equal(hybrid.status, "closed");
  assert.equal(hybrid.closeRule, "hard-take-profit");
  assert.equal(flip.status, "proposed");

  const hybridClosed = {
    ...hybrid,
    paperDay: "2026-12-18",
    paperPnlSol: 0.02,
    closedAt: now + 60_000,
  };
  const flipClosed = {
    ...flip,
    status: "closed",
    closedAt: now + 120_000,
    closeReason: "hard take profit 10%",
    paperDay: "2026-12-18",
    paperPnlSol: 0.04,
    variant: "og_flip",
    shadowLabel: "[SHADOW · OG FLIP]",
  };
  assert.match(paperExitSummary(hybridClosed, { solPriceUsd: 100 }), /^\[SHADOW · 50\/50\] paper exit/);
  assert.match(paperExitSummary(flipClosed, { solPriceUsd: 100 }), /^\[SHADOW · OG FLIP\] paper exit/);
  const rollup = paperDailyRollup([hybridClosed, flipClosed], "2026-12-18");
  assert.match(rollup, /50\/50 exits 1 PnL 0.0200 SOL/);
  assert.match(rollup, /OG FLIP exits 1 PnL 0.0400 SOL/);
});
