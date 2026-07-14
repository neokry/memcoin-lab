import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeAbiParameters,
  getAddress,
  type Address,
  type Hex,
} from "viem";
import { FACTORIES, QUOTE_TOKENS, UNISWAP_DEPLOYMENTS } from "../src/constants.js";
import { runRoundTrip } from "../src/oracle/roundtrip.js";
import type { OracleCase } from "../src/oracle/types.js";
import { RpcClient } from "../src/sources/rpc.js";

const POOL = getAddress("0x0000000000000000000000000000000000000010");
const TOKEN = getAddress("0x0000000000000000000000000000000000000020");
const AMOUNT_IN = 1_000n;

const ORACLE_CASE: OracleCase = {
  caseId: "quote-failure-diagnostic",
  ammVersion: "v3",
  blockNumber: 1_000,
  poolAddress: POOL,
  tokenAddress: TOKEN,
  quoteAddress: QUOTE_TOKENS.weth,
  amountInRaw: AMOUNT_IN.toString(),
  feeTier: 3_000,
};

function uintResult(value: bigint): Hex {
  return encodeAbiParameters([{ type: "uint256" }], [value]);
}

function addressResult(value: Address): Hex {
  return encodeAbiParameters([{ type: "address" }], [value]);
}

function quoteResult(value: bigint): Hex {
  return encodeAbiParameters(
    [
      { type: "uint256" },
      { type: "uint160" },
      { type: "uint32" },
      { type: "uint256" },
    ],
    [value, 0n, 0, 0n],
  );
}

interface RoundTripRpcOptions {
  readonly failBuyQuote?: boolean;
  readonly failSellQuote?: boolean;
  readonly revertBuy?: boolean;
  readonly revertSell?: boolean;
}

class RoundTripRpc extends RpcClient {
  readonly submittedTargets: Address[] = [];
  private readonly receipts = new Map<Hex, boolean>();
  private quoteBalance = 0n;
  private tokenBalance = 0n;
  private routerTransactions = 0;
  private quoteCalls = 0;
  private transactionCount = 0;

  constructor(private readonly options: RoundTripRpcOptions) {
    super("http://mock.invalid");
  }

  override async request<T>(method: string, params: unknown[]): Promise<T> {
    if (method === "eth_getCode") return "0x01" as T;
    if (method === "anvil_impersonateAccount" || method === "anvil_setBalance") return true as T;
    if (method === "eth_getBlockByNumber") return { timestamp: "0x64" } as T;
    if (method === "eth_call") return this.ethCall<T>(params);
    if (method === "eth_sendTransaction") return this.sendTransaction<T>(params);
    if (method === "eth_getTransactionReceipt") {
      const [hash] = params as [Hex];
      const succeeded = this.receipts.get(hash);
      if (succeeded === undefined) throw new Error(`Unknown transaction ${hash}`);
      return {
        status: succeeded ? "0x1" : "0x0",
        gasUsed: succeeded ? "0x5208" : "0x7530",
      } as T;
    }
    throw new Error(`Unexpected mock RPC method: ${method}`);
  }

  private ethCall<T>(params: unknown[]): T {
    const [{ to }] = params as [{ to: Address; data: Hex }, string];
    if (to.toLowerCase() === FACTORIES.v3.toLowerCase()) return addressResult(POOL) as T;
    if (to.toLowerCase() === UNISWAP_DEPLOYMENTS.v3QuoterV2.toLowerCase()) {
      const quoteCall = this.quoteCalls++;
      if (quoteCall === 0 && this.options.failBuyQuote === true) throw new Error("buy quote reverted");
      if (quoteCall === 1 && this.options.failSellQuote === true) throw new Error("sell quote reverted");
      return quoteResult(quoteCall === 0 ? 600n : 900n) as T;
    }
    if (to.toLowerCase() === QUOTE_TOKENS.weth.toLowerCase()) return uintResult(this.quoteBalance) as T;
    if (to.toLowerCase() === TOKEN.toLowerCase()) return uintResult(this.tokenBalance) as T;
    throw new Error(`Unexpected eth_call target: ${to}`);
  }

  private sendTransaction<T>(params: unknown[]): T {
    const [transaction] = params as [{ to: Address; value?: Hex }];
    const target = getAddress(transaction.to);
    this.submittedTargets.push(target);
    let succeeded = true;

    if (target.toLowerCase() === QUOTE_TOKENS.weth.toLowerCase() && transaction.value !== undefined) {
      this.quoteBalance += BigInt(transaction.value);
    } else if (target.toLowerCase() === UNISWAP_DEPLOYMENTS.v3SwapRouter02.toLowerCase()) {
      const routerTransaction = this.routerTransactions++;
      if (routerTransaction === 0) {
        succeeded = this.options.revertBuy !== true;
        if (succeeded) {
          this.quoteBalance -= AMOUNT_IN;
          this.tokenBalance += 500n;
        }
      } else {
        succeeded = this.options.revertSell !== true;
        if (succeeded) {
          this.tokenBalance = 0n;
          this.quoteBalance += 800n;
        }
      }
    }

    const hash = `0x${(++this.transactionCount).toString(16).padStart(64, "0")}` as Hex;
    this.receipts.set(hash, succeeded);
    return hash as T;
  }
}

test("runs and measures a reverting buy after the expected buy quote fails", async () => {
  const rpc = new RoundTripRpc({ failBuyQuote: true, revertBuy: true });
  const result = await runRoundTrip(rpc, ORACLE_CASE);

  assert.equal(result.status, "buy_reverted");
  assert.equal(result.expectedBuyAmountRaw, null);
  assert.equal(result.buyOutputVsExpectedBps, null);
  assert.deepEqual(result.transactions.map((transaction) => transaction.stage), ["fund_quote", "approve_quote", "buy"]);
  assert.equal(result.transactions.at(-1)?.submitted, true);
  assert.equal(result.transactions.at(-1)?.gasUsed, "30000");
});

test("completes the actual round trip after the expected buy quote fails", async () => {
  const rpc = new RoundTripRpc({ failBuyQuote: true });
  const result = await runRoundTrip(rpc, ORACLE_CASE);

  assert.equal(result.status, "complete");
  assert.equal(result.expectedBuyAmountRaw, null);
  assert.equal(result.buyOutputVsExpectedBps, null);
  assert.equal(result.expectedSellAmountRaw, "900");
  assert.equal(result.sellOutputVsExpectedBps, 8_888);
  assert.equal(result.quoteRecoveredRaw, "800");
  assert.deepEqual(result.transactions.map((transaction) => transaction.stage), [
    "fund_quote",
    "approve_quote",
    "buy",
    "approve_token",
    "sell",
  ]);
});

test("runs and measures a reverting sell after the expected sell quote fails", async () => {
  const rpc = new RoundTripRpc({ failSellQuote: true, revertSell: true });
  const result = await runRoundTrip(rpc, ORACLE_CASE);

  assert.equal(result.status, "sell_reverted");
  assert.equal(result.expectedBuyAmountRaw, "600");
  assert.equal(result.buyOutputVsExpectedBps, 8_333);
  assert.equal(result.expectedSellAmountRaw, null);
  assert.equal(result.sellOutputVsExpectedBps, null);
  assert.equal(result.transactions.at(-1)?.stage, "sell");
  assert.equal(result.transactions.at(-1)?.submitted, true);
  assert.equal(result.transactions.at(-1)?.gasUsed, "30000");
});

test("completes the actual round trip after the expected sell quote fails", async () => {
  const rpc = new RoundTripRpc({ failSellQuote: true });
  const result = await runRoundTrip(rpc, ORACLE_CASE);

  assert.equal(result.status, "complete");
  assert.equal(result.expectedBuyAmountRaw, "600");
  assert.equal(result.buyOutputVsExpectedBps, 8_333);
  assert.equal(result.expectedSellAmountRaw, null);
  assert.equal(result.sellOutputVsExpectedBps, null);
  assert.equal(result.sellProceedsRaw, "800");
  assert.equal(result.quoteRecoveredRaw, "800");
});
