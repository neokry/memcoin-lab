import type {
  ExecutionAssumptions,
  PaperExecutionRecord,
  PaperExecutionStorage,
  PaperExecutorLimits,
  PaperFill,
  PaperTradeProposal,
  RiskVeto,
  V3Quote,
} from "./types.js";
import {
  applyBpsReduction,
  getV2AmountOut,
  getV2PriceImpactBps,
} from "./v2.js";

function validBps(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value < 10_000;
}

function assumptionsAreValid(value: ExecutionAssumptions): boolean {
  return Number.isSafeInteger(value.detectionDelayMs) &&
    value.detectionDelayMs >= 0 &&
    validBps(value.ammFeeBps) &&
    validBps(value.inputTaxBps) &&
    validBps(value.outputTaxBps) &&
    validBps(value.slippageBps);
}

function addVeto(vetoes: RiskVeto[], reason: RiskVeto["reason"], detail?: string): void {
  if (vetoes.some((veto) => veto.reason === reason)) return;
  vetoes.push(detail === undefined ? { reason } : { reason, detail });
}

function validV3Quote(quote: V3Quote, amountInAfterTax: bigint): boolean {
  return quote.includesAmmFee === true &&
    quote.amountIn === amountInAfterTax &&
    quote.amountIn > 0n &&
    quote.amountOut > 0n &&
    Number.isInteger(quote.priceImpactBps) &&
    quote.priceImpactBps >= 0 &&
    quote.priceImpactBps <= 10_000 &&
    Number.isSafeInteger(quote.quotedAt) &&
    Number.isSafeInteger(quote.blockNumber) &&
    quote.blockNumber >= 0;
}

export class PaperExecutor {
  constructor(
    private readonly storage: PaperExecutionStorage,
    private readonly limits: PaperExecutorLimits,
  ) {
    if (!Number.isFinite(limits.minLiquidityUsd) || limits.minLiquidityUsd < 0) {
      throw new RangeError("minLiquidityUsd must be finite and non-negative");
    }
    if (!validBps(limits.maxPriceImpactBps)) {
      throw new RangeError("maxPriceImpactBps must be an integer from 0 to 9999");
    }
  }

  async execute(proposal: PaperTradeProposal): Promise<PaperExecutionRecord> {
    const vetoes: RiskVeto[] = [...(proposal.vetoes ?? [])];
    let fill: PaperFill | null = null;

    if (proposal.amountIn <= 0n) addVeto(vetoes, "invalid_amount");
    if (!assumptionsAreValid(proposal.assumptions)) {
      addVeto(vetoes, "invalid_assumptions");
    }
    if (!Number.isFinite(proposal.liquidityUsd) ||
      proposal.liquidityUsd < this.limits.minLiquidityUsd) {
      addVeto(vetoes, "insufficient_liquidity");
    }

    if (vetoes.length === 0) {
      fill = proposal.execution.ammVersion === "v2"
        ? this.quoteV2(proposal, vetoes)
        : this.quoteV3(proposal, vetoes);
    }

    const record: PaperExecutionRecord = vetoes.length === 0 && fill !== null
      ? { proposal, status: "accepted", vetoes, fill }
      : { proposal, status: "rejected", vetoes, fill: null };
    await this.storage.recordExecution(record);
    return record;
  }

  private quoteV2(
    proposal: PaperTradeProposal,
    vetoes: RiskVeto[],
  ): PaperFill | null {
    if (proposal.execution.ammVersion !== "v2") return null;
    const { reserveIn, reserveOut } = proposal.execution;
    if (reserveIn <= 0n || reserveOut <= 0n) {
      addVeto(vetoes, "invalid_reserves");
      return null;
    }

    const amountInAfterTax = applyBpsReduction(
      proposal.amountIn,
      proposal.assumptions.inputTaxBps,
    );
    if (amountInAfterTax <= 0n) {
      addVeto(vetoes, "invalid_amount", "input tax reduces pool input to zero");
      return null;
    }

    const poolOutput = getV2AmountOut({
      amountIn: amountInAfterTax,
      reserveIn,
      reserveOut,
      feeBps: proposal.assumptions.ammFeeBps,
    });
    if (poolOutput <= 0n) {
      addVeto(vetoes, "invalid_amount", "trade rounds down to zero output");
      return null;
    }
    const priceImpactBps = getV2PriceImpactBps({
      amountIn: amountInAfterTax,
      reserveIn,
      reserveOut,
      feeBps: proposal.assumptions.ammFeeBps,
      amountOut: poolOutput,
    });
    if (priceImpactBps > this.limits.maxPriceImpactBps) {
      addVeto(vetoes, "excessive_price_impact", `${priceImpactBps} bps`);
      return null;
    }

    const fill = this.makeFill(
      proposal,
      amountInAfterTax,
      poolOutput,
      priceImpactBps,
      proposal.observedBlock,
    );
    if (fill.amountOut <= 0n) {
      addVeto(vetoes, "invalid_amount", "tax and slippage reduce output to zero");
      return null;
    }
    return fill;
  }

  private quoteV3(
    proposal: PaperTradeProposal,
    vetoes: RiskVeto[],
  ): PaperFill | null {
    if (proposal.execution.ammVersion !== "v3") return null;
    const quote = proposal.execution.quote;
    if (quote === undefined) {
      addVeto(vetoes, "missing_v3_quote");
      return null;
    }
    const amountInAfterTax = applyBpsReduction(
      proposal.amountIn,
      proposal.assumptions.inputTaxBps,
    );
    if (!validV3Quote(quote, amountInAfterTax)) {
      addVeto(vetoes, "invalid_quote");
      return null;
    }
    if (quote.priceImpactBps > this.limits.maxPriceImpactBps) {
      addVeto(vetoes, "excessive_price_impact", `${quote.priceImpactBps} bps`);
      return null;
    }

    const fill = this.makeFill(
      proposal,
      amountInAfterTax,
      quote.amountOut,
      quote.priceImpactBps,
      quote.blockNumber,
    );
    if (fill.amountOut <= 0n) {
      addVeto(vetoes, "invalid_amount", "tax and slippage reduce output to zero");
      return null;
    }
    return fill;
  }

  private makeFill(
    proposal: PaperTradeProposal,
    amountInAfterTax: bigint,
    poolOutput: bigint,
    priceImpactBps: number,
    quoteBlockNumber: number,
  ): PaperFill {
    const amountOutAfterTax = applyBpsReduction(
      poolOutput,
      proposal.assumptions.outputTaxBps,
    );
    const amountOut = applyBpsReduction(
      amountOutAfterTax,
      proposal.assumptions.slippageBps,
    );
    return {
      proposalId: proposal.id,
      action: proposal.action,
      simulatedAt: proposal.signalAt + proposal.assumptions.detectionDelayMs,
      amountIn: proposal.amountIn,
      amountInAfterTax,
      amountOutBeforeTaxAndSlippage: poolOutput,
      amountOutAfterTax,
      amountOut,
      priceImpactBps,
      assumptions: { ...proposal.assumptions },
      quoteBlockNumber,
    };
  }
}
