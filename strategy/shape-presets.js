// Shape presets. og_flip is the shadow default. hybrid_5050 keeps the previous book.

export const HYBRID_5050 = {
  shapePreset: "hybrid_5050",
  spotFraction: 0.5,
  bidAskFraction: 0.5,
  rangeTargetBelowEntry: null,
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

export function shapePreset(name) {
  if (name === "hybrid_5050") return HYBRID_5050;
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
