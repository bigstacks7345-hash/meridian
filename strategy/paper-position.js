// Paper DLMM book for shadow positions. No signer and no submit path.

function finite(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function binPrice(bin, binStep) {
  const step = finite(binStep);
  if (bin == null || !(step > 0)) return null;
  return (1 + step / 10_000) ** bin;
}

export function binIdForPrice(price, binStep) {
  const quote = finite(price);
  const step = finite(binStep);
  if (!(quote > 0) || !(step > 0)) return null;
  return Math.round(Math.log(quote) / Math.log(1 + step / 10_000));
}

export function seedHoldings({ totalSol, lowerBin, upperBin, activeBin, shares }) {
  const sol = finite(totalSol);
  if (!(sol > 0) || lowerBin == null || upperBin == null || activeBin == null) return null;
  const rows = Array.isArray(shares) && shares.length
    ? shares
    : Array.from({ length: upperBin - lowerBin + 1 }, (_, index) => ({ bin: lowerBin + index, share: 1 / (upperBin - lowerBin + 1) }));
  return rows.map(row => {
    const weight = finite(row.share) ?? 0;
    const below = row.bin <= activeBin;
    return {
      bin: row.bin,
      sol: below ? sol * weight : 0,
      token: 0,
    };
  });
}

// A down move turns SOL in the crossed bins into token. An up move turns token back into SOL.
export function markHoldings(holdings, fromBin, toBin, binStep) {
  if (!Array.isArray(holdings) || fromBin == null || toBin == null || fromBin === toBin) return holdings;
  return holdings.map(row => {
    const price = binPrice(row.bin, binStep);
    if (!(price > 0)) return { ...row };
    if (toBin < fromBin && row.bin > toBin && row.bin <= fromBin && row.sol > 0) {
      return { bin: row.bin, sol: 0, token: row.sol / price };
    }
    if (toBin > fromBin && row.bin >= fromBin && row.bin < toBin && row.token > 0) {
      return { bin: row.bin, sol: row.token * price, token: 0 };
    }
    return { ...row };
  });
}

export function holdingsValueSol(holdings, price) {
  if (!Array.isArray(holdings)) return null;
  const quote = finite(price);
  let sol = 0;
  for (const row of holdings) {
    sol += finite(row.sol) || 0;
    const token = finite(row.token) || 0;
    if (token > 0) {
      if (!(quote > 0)) return null;
      sol += token * quote;
    }
  }
  return sol;
}

export function redistributeHoldings(holdings, shares, activeBin) {
  if (!Array.isArray(holdings) || !Array.isArray(shares) || !shares.length) return holdings;
  const token = holdings.reduce((sum, row) => sum + (finite(row.token) || 0), 0);
  const sol = holdings.reduce((sum, row) => sum + (finite(row.sol) || 0), 0);
  const tokenShares = shares.filter(row => row.bin > activeBin);
  const solShares = shares.filter(row => row.bin <= activeBin);
  const tokenMass = tokenShares.reduce((sum, row) => sum + row.share, 0);
  const solMass = solShares.reduce((sum, row) => sum + row.share, 0);
  return shares.map(row => ({
    bin: row.bin,
    token: row.bin > activeBin && tokenMass > 0 ? token * (row.share / tokenMass) : 0,
    sol: row.bin <= activeBin && solMass > 0 ? sol * (row.share / solMass) : (row.bin <= activeBin && solMass === 0 ? 0 : 0),
  })).map(row => {
    if (row.bin <= activeBin && solMass === 0 && token > 0) return row;
    if (solMass === 0 && row.bin === shares[0].bin) return { ...row, sol };
    return row;
  });
}

export function estimateFees({ volumeUsd, feeRate, positionUsd, poolTvlUsd, elapsedMs, windowMs = 300_000 }) {
  const volume = finite(volumeUsd);
  const rate = finite(feeRate);
  const size = finite(positionUsd);
  const tvl = finite(poolTvlUsd);
  if (volume == null || rate == null || size == null || tvl == null || !(tvl > 0) || !(elapsedMs > 0)) {
    return { ok: false, reason: "fee inputs unavailable" };
  }
  const share = Math.min(1, size / tvl);
  const feesUsd = volume * rate * share * (elapsedMs / windowMs);
  return { ok: true, feesUsd, share };
}

export function moveCostSol({ movedSol, slippageBps, txCostSol }) {
  const moved = Math.max(0, finite(movedSol) || 0);
  const slip = Math.max(0, finite(slippageBps) || 0) / 10_000;
  const tx = Math.max(0, finite(txCostSol) || 0);
  return { slippageSol: moved * slip, txCostSol: tx, totalSol: moved * slip + tx };
}

function variantTag(position) {
  if (position?.shadowLabel) return position.shadowLabel;
  if (position?.variant === "hybrid_50_50" || position?.variant === "hybrid_5050") return "[SHADOW · 50/50]";
  if (position?.variant === "og_flip") return "[SHADOW · OG FLIP]";
  return "[SHADOW]";
}

export function paperExitSummary(position, { solPriceUsd = null } = {}) {
  const state = position?.liquidity || {};
  const opened = finite(position?.openedAt);
  const closed = finite(position?.closedAt);
  const holdMs = opened != null && closed != null ? Math.max(0, closed - opened) : null;
  const start = finite(position?.totalSol) ?? 0.5;
  const value = finite(state.paperValueSol);
  const costs = (finite(state.estimatedCostSol) || 0) + (finite(state.slippageSol) || 0);
  const feesSol = finite(state.feesEarnedSol) || 0;
  const pnlSol = value == null ? null : value + feesSol - costs - start;
  const pnlPct = pnlSol == null || !(start > 0) ? null : (pnlSol / start) * 100;
  const price = finite(solPriceUsd);
  const pnlUsd = pnlSol == null || price == null ? null : pnlSol * price;
  const hold = holdMs == null ? "n/a" : `${Math.round(holdMs / 60_000)}m`;
  const pair = position?.poolAddress ? String(position.poolAddress).slice(0, 8) : (position?.mint ? String(position.mint).slice(0, 8) : "?");
  return [
    `${variantTag(position)} paper exit`,
    pair,
    `hold ${hold}`,
    `reshapes ${state.reshapes || 0}`,
    `compounds ${state.compounds || 0}`,
    `rebalances ${state.rebalances || 0}`,
    `fees ${feesSol.toFixed(4)} SOL`,
    pnlSol == null ? "PnL unavailable" : `PnL ${pnlSol.toFixed(4)} SOL`,
    pnlUsd == null ? "USD n/a" : `$${pnlUsd.toFixed(2)}`,
    pnlPct == null ? "n/a" : `${pnlPct.toFixed(2)}%`,
    position?.closeReason || "exit",
  ].join(" | ");
}

function variantRollup(positions, day, variant, label) {
  const closed = (positions || []).filter(position => {
    if (position?.status !== "closed" || position?.paperDay !== day) return false;
    const id = position.variant === "hybrid_5050" ? "hybrid_50_50" : (position.variant || "og_flip");
    return id === variant;
  });
  const pnlSol = closed.reduce((sum, position) => sum + (finite(position.paperPnlSol) || 0), 0);
  return `${label} exits ${closed.length} PnL ${pnlSol.toFixed(4)} SOL`;
}

export function paperDailyRollup(positions, day) {
  return [
    `SHADOW / paper daily ${day}`,
    variantRollup(positions, day, "hybrid_50_50", "50/50"),
    variantRollup(positions, day, "og_flip", "OG FLIP"),
  ].join(" | ");
}
