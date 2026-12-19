// Shape presets. Shadow mode can run og_flip and hybrid_50_50 side by side.

export const HYBRID_5050 = {
  shapePreset: "hybrid_5050",
  spotFraction: 0.5,
  bidAskFraction: 0.5,
  rangeTargetBelowEntry: null,
  hardTakeProfitPct: 5,
  autoCompound: {
    bands: [
      { maxDistPct: 10, tokenShape: "curve", solShape: "bidask" },
      { maxDistPct: 25, tokenShape: "spot", solShape: "spot" },
      { maxDistPct: 40, tokenShape: "bidask", solShape: "curve" },
    ],
    fallbackBand: { tokenShape: "bidask", solShape: "curve" },
    curveProfitTake: { enabled: true, binsUp: 4, solShape: "bidask" },
  },
  reshapeLiquidity: {
    allowedBinMovement: 5,
    startShape: "curve",
    flipBufferBins: 2,
    flipBuffer: true,
    alternateShape: "spot_bidask_5050",
    oneSideShape: "spot_bidask_5050",
    dumpShape: "spot_bidask_5050",
    pumpShape: "spot_bidask_5050",
    pumpAllowedBinMovement: 20,
    pumpReshapeBins: 20,
    trigger: "more_than",
    reshapeWholeSolSide: false,
  },
  rebalanceLiquidity: {
    enabled: false,
    simulateOnly: true,
    execute: false,
    binsAbove: 2,
    shape: "spot_bidask_5050",
    swap: false,
  },
};

export const OG_FLIP = {
  shapePreset: "og_flip",
  spotFraction: 0.4,
  bidAskFraction: 0.6,
  rangeTargetBelowEntry: 0.7,
  hardTakeProfitPct: 10,
  autoCompound: {
    bands: [
      { maxDistPct: 100, tokenShape: "spot", solShape: "spot" },
    ],
    fallbackBand: { tokenShape: "spot", solShape: "spot" },
    curveProfitTake: { enabled: false, binsUp: 4, solShape: "spot" },
  },
  reshapeLiquidity: {
    allowedBinMovement: 10,
    startShape: "spot_bidask_4060",
    flipBufferBins: 0,
    flipBuffer: false,
    alternateShape: "spot_bidask_4060",
    oneSideShape: "spot_bidask_4060",
    dumpShape: "spot_bidask_6040",
    pumpShape: "spot_bidask_4060",
    pumpAllowedBinMovement: 5,
    pumpReshapeBins: 5,
    trigger: "at_least",
    reshapeWholeSolSide: true,
  },
  rebalanceLiquidity: {
    enabled: true,
    simulateOnly: true,
    execute: false,
    binsAbove: 2,
    shape: "spot_bidask_4060",
    swap: false,
  },
};

export const SHADOW_VARIANT_ORDER = ["og_flip", "hybrid_50_50"];

export function shapePreset(name) {
  if (name === "hybrid_5050" || name === "hybrid_50_50") return HYBRID_5050;
  return OG_FLIP;
}

export function applyShapePreset(rules, name = rules?.shapePreset) {
  const preset = shapePreset(name || "og_flip");
  return {
    ...rules,
    ...preset,
    autoCompound: { ...(rules?.autoCompound || {}), ...preset.autoCompound },
    reshapeLiquidity: { ...(rules?.reshapeLiquidity || {}), ...preset.reshapeLiquidity },
    rebalanceLiquidity: { ...(rules?.rebalanceLiquidity || {}), ...preset.rebalanceLiquidity, execute: false },
  };
}

export function normalizeVariantId(name) {
  if (name === "hybrid_5050" || name === "hybrid_50_50") return "hybrid_50_50";
  if (name === "og_flip") return "og_flip";
  return null;
}

export function presetNameForVariant(variant) {
  return normalizeVariantId(variant) === "hybrid_50_50" ? "hybrid_5050" : "og_flip";
}

export function shadowVariantLabel(variant) {
  const id = normalizeVariantId(variant);
  if (id === "hybrid_50_50") return "[SHADOW · 50/50]";
  if (id === "og_flip") return "[SHADOW · OG FLIP]";
  return "[SHADOW]";
}

export function variantIsEnabled(value) {
  if (value === false || value === 0) return false;
  if (value && typeof value === "object") return value.enabled !== false;
  return true;
}

export function enabledShadowVariants(rules) {
  const flags = rules?.shadowVariants;
  if (!flags || typeof flags !== "object") return [...SHADOW_VARIANT_ORDER];
  return SHADOW_VARIANT_ORDER.filter(id => {
    const raw = flags[id] !== undefined ? flags[id] : (id === "hybrid_50_50" ? flags.hybrid_5050 : undefined);
    return raw === undefined ? true : variantIsEnabled(raw);
  });
}

export function rulesForVariant(rules, variant) {
  const id = normalizeVariantId(variant) || "og_flip";
  const next = applyShapePreset(rules, presetNameForVariant(id));
  next.variant = id;
  next.shadowLabel = shadowVariantLabel(id);
  next.autoCompound = { ...next.autoCompound, execute: false };
  next.reshapeLiquidity = { ...next.reshapeLiquidity, execute: false };
  next.rebalanceLiquidity = { ...next.rebalanceLiquidity, execute: false };
  return next;
}

export function rulesForShadowPosition(position, rules) {
  const variant = normalizeVariantId(position?.variant);
  if (!variant) return rules;
  return rulesForVariant(rules, variant);
}
