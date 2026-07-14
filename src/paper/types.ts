import type { Address } from "viem";

export type PaperTradeAction = "enter_long" | "exit_long";

export type RiskVetoReason =
  | "insufficient_liquidity"
  | "excessive_price_impact"
  | "missing_v3_quote"
  | "invalid_quote"
  | "invalid_amount"
  | "invalid_reserves"
  | "invalid_assumptions"
  | "blacklist_control"
  | "mint_control"
  | "adjustable_tax"
  | "sellability_unverified"
  | "holder_concentration"
  | "liquidity_control"
  | "duplicate_contract"
  | "unsupported_quote"
  | "stale_market_data"
  | "strategy_risk";

export interface RiskVeto {
  reason: RiskVetoReason;
  detail?: string;
}

export interface ExecutionAssumptions {
  detectionDelayMs: number;
  ammFeeBps: number;
  inputTaxBps: number;
  outputTaxBps: number;
  slippageBps: number;
}

export interface V2ExecutionInput {
  ammVersion: "v2";
  reserveIn: bigint;
  reserveOut: bigint;
}

export interface V3Quote {
  /** Input reaching the pool after any input-token tax. */
  amountIn: bigint;
  /** Quoted output with the AMM fee included, before output tax/slippage. */
  amountOut: bigint;
  priceImpactBps: number;
  quotedAt: number;
  blockNumber: number;
  includesAmmFee: true;
}

export interface V3ExecutionInput {
  ammVersion: "v3";
  quote?: V3Quote;
}

export type PaperExecutionInput = V2ExecutionInput | V3ExecutionInput;

export interface PaperTradeProposal {
  id: string;
  action: PaperTradeAction;
  signalAt: number;
  observedBlock: number;
  poolAddress: Address;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  liquidityUsd: number;
  assumptions: ExecutionAssumptions;
  execution: PaperExecutionInput;
  vetoes?: readonly RiskVeto[];
}

export interface PaperFill {
  proposalId: string;
  action: PaperTradeAction;
  simulatedAt: number;
  amountIn: bigint;
  amountInAfterTax: bigint;
  amountOutBeforeTaxAndSlippage: bigint;
  amountOutAfterTax: bigint;
  amountOut: bigint;
  priceImpactBps: number;
  assumptions: ExecutionAssumptions;
  quoteBlockNumber: number;
}

export interface PaperExecutionRecord {
  proposal: PaperTradeProposal;
  status: "accepted" | "rejected";
  vetoes: readonly RiskVeto[];
  fill: PaperFill | null;
}

export interface PaperExecutionStorage {
  recordExecution(record: PaperExecutionRecord): Promise<void>;
}

export interface PaperExecutorLimits {
  minLiquidityUsd: number;
  maxPriceImpactBps: number;
}
