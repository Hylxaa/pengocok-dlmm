export type LiveCardValues = {
  readonly state: 'LIVE POSITION';
  readonly netProfitUsd: number | null;
  readonly pnlPct: number | null;
  readonly totalValueUsd: number;
  readonly valueUsd: number;
  readonly feeUsd: number;
};

export function liveCardValues(params: {
  readonly currentValueUsd: number;
  readonly unclaimedFeesUsd: number;
  readonly depositsUsd: number;
}): LiveCardValues {
  const { currentValueUsd, unclaimedFeesUsd, depositsUsd } = params;
  const totalValueUsd = currentValueUsd + unclaimedFeesUsd;
  if (depositsUsd <= 1e-6) {
    return {
      state: 'LIVE POSITION',
      netProfitUsd: null,
      pnlPct: null,
      totalValueUsd,
      valueUsd: currentValueUsd,
      feeUsd: unclaimedFeesUsd,
    };
  }

  const netProfitUsd = totalValueUsd - depositsUsd;
  return {
    state: 'LIVE POSITION',
    netProfitUsd,
    pnlPct: (netProfitUsd / depositsUsd) * 100,
    totalValueUsd,
    valueUsd: currentValueUsd,
    feeUsd: unclaimedFeesUsd,
  };
}
