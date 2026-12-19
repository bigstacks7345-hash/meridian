// Shadow proposals only. This module never imports a signer or an RPC client.

import { canOpen, entryRange, evaluateEntry, evaluateExit, lockPoc, positionLegs, resolveQuotePnl, watchedConvergence } from "./rules.js";

export function planShadowEntry({ signal, snapshot, book = [], rules, now }) {
  const fabriq = signal?.source === "fabriq" || signal?.source === "gmgn";
  const discovery = signal?.source === "discovery";
  let wallets = [];
  let pools = [];
  if (fabriq || discovery) {
    const pool = signal.pool || snapshot?.poolAddress || null;
    pools = pool ? [pool] : [];
  } else {
    const matches = watchedConvergence(signal?.events || [], rules, now).filter(match => match.mint === signal?.mint);
    const match = matches[0];
    if (rules.requireWalletConfluence === true && !match) {
      return { ok: false, terminal: true, filtersPassed: false, reason: "watched-wallet convergence not met" };
    }
    wallets = match?.wallets || [];
    pools = match ? [...new Set(match.events.map(event => event.pool))] : [];
  }
  if (rules.requireWalletConfluence === true && (fabriq || discovery)) {
    const matches = watchedConvergence(signal?.events || [], rules, now).filter(match => match.mint === signal?.mint);
    if (!matches[0]) return { ok: false, terminal: true, filtersPassed: false, reason: "watched-wallet convergence not met" };
    wallets = matches[0].wallets;
  }
  const entry = evaluateEntry(snapshot, rules);
  if (!entry.pass) return { ok: false, terminal: false, filtersPassed: false, reason: entry.reasons.join("; ") || "entry filters failed" };
  const range = entryRange(snapshot.livePrice, entry.display.supertrend.support, snapshot.binStep, rules);
  if (!range.ok) return { ok: false, terminal: false, filtersPassed: true, reason: range.reason };
  const sized = positionLegs(rules);
  if (!sized) return { ok: false, terminal: true, filtersPassed: true, reason: "position size is invalid" };
  const poc = lockPoc(entry.display.profile, snapshot.livePrice, rules);
  const proposal = {
    id: `shadow-${signal.mint}-${now}`,
    status: "proposed",
    submitted: false,
    mint: signal.mint,
    poolAddress: (fabriq && signal.pool) || snapshot.poolAddress || signal.pool || null,
    openedAt: now,
    source: signal?.source === "gmgn" ? "gmgn" : fabriq ? "fabriq" : discovery ? "discovery" : "wallets",
    wallets: [...wallets].sort(),
    pools: [...pools].sort(),
    priceDenomination: "quote",
    quoteMint: rules.quoteMint,
    pnlDenomination: "quote",
    entryQuotePrice: snapshot.livePrice,
    livePrice: snapshot.livePrice,
    totalSol: sized.totalSol,
    legs: sized.legs,
    range,
    binStep: snapshot.binStep,
    rsi: entry.display.rsi,
    rsiSma: entry.display.rsiSma,
    bollinger: entry.display.bollinger,
    supertrend: entry.display.supertrend.value,
    pocValid: poc.valid,
    pocPrice: poc.price,
    pocMethod: poc.method,
    pocReason: poc.reason,
    peakPnlPct: 0,
  };
  const gate = canOpen(book, proposal, rules, now);
  if (!gate.ok) return { ok: false, terminal: gate.terminal, filtersPassed: true, reason: gate.reason };
  return { ok: true, filtersPassed: true, proposal };
}

export function stepShadowPosition(position, tick, rules) {
  if (!position || position.status !== "proposed") return { position, exit: null };
  const resolved = resolveQuotePnl(position, tick);
  if (!resolved.ok) return { position, exit: null, held: resolved.reason };
  const pnl = resolved.pnlPct;
  const peak = Math.max(position.peakPnlPct ?? 0, pnl);
  const next = { ...position, peakPnlPct: peak, pnlPct: pnl };
  const exit = evaluateExit(next, tick, rules);
  if (!exit.action) return { position: next, exit: null };
  return {
    position: { ...next, status: "closed", closedAt: tick.at ?? null, closeReason: exit.reason, closeRule: exit.rule },
    exit,
  };
}

export function stepShadowBook(book, tick, rules) {
  const exits = [];
  const next = book.map(position => {
    if (tick.mint && position.mint !== tick.mint) return position;
    const stepped = stepShadowPosition(position, tick, rules);
    if (stepped.exit?.action) exits.push({ id: position.id, ...stepped.exit });
    return stepped.position;
  });
  return { book: next, exits };
}
