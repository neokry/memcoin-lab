const BPS = 10_000n;

function assertBps(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value >= Number(BPS)) {
    throw new RangeError(`${name} must be an integer from 0 to 9999`);
  }
}

export function applyBpsReduction(amount: bigint, reductionBps: number): bigint {
  if (amount < 0n) throw new RangeError("amount cannot be negative");
  assertBps("reductionBps", reductionBps);
  return (amount * (BPS - BigInt(reductionBps))) / BPS;
}

/** Exact Uniswap V2-style amount-out calculation, rounded down. */
export function getV2AmountOut(input: {
  amountIn: bigint;
  reserveIn: bigint;
  reserveOut: bigint;
  feeBps: number;
}): bigint {
  const { amountIn, reserveIn, reserveOut, feeBps } = input;
  if (amountIn <= 0n) throw new RangeError("amountIn must be positive");
  if (reserveIn <= 0n || reserveOut <= 0n) {
    throw new RangeError("reserves must be positive");
  }
  assertBps("feeBps", feeBps);

  const amountInWithFee = amountIn * (BPS - BigInt(feeBps));
  return (amountInWithFee * reserveOut) /
    (reserveIn * BPS + amountInWithFee);
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Pool price impact excluding the configured AMM fee. Returns a conservative
 * integer basis-point value by rounding up.
 */
export function getV2PriceImpactBps(input: {
  amountIn: bigint;
  reserveIn: bigint;
  reserveOut: bigint;
  feeBps: number;
  amountOut: bigint;
}): number {
  const { amountIn, reserveIn, reserveOut, feeBps, amountOut } = input;
  assertBps("feeBps", feeBps);
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n || amountOut <= 0n) {
    throw new RangeError("amount, reserves, and output must be positive");
  }

  const amountInWithFee = amountIn * (BPS - BigInt(feeBps));
  const linearOutput = (amountInWithFee * reserveOut) / (reserveIn * BPS);
  if (linearOutput <= 0n || amountOut >= linearOutput) return 0;

  const impact = ceilDiv((linearOutput - amountOut) * BPS, linearOutput);
  return Number(impact > BPS ? BPS : impact);
}
