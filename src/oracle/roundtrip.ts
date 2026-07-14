import {
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { FACTORIES, UNISWAP_DEPLOYMENTS } from "../constants.js";
import { getV2AmountOut } from "../paper/v2.js";
import { RpcClient } from "../sources/rpc.js";
import {
  roundTripBps,
  supportsLocalQuoteFunding,
  type OracleCase,
  type OracleCaseResult,
  type OracleDeploymentEvidence,
  type OracleStatus,
  type OracleTransactionResult,
} from "./types.js";

export const ORACLE_ACTOR = getAddress("0x000000000000000000000000000000000000a11c");

export const ORACLE_MAX_UINT256 = (2n ** 256n) - 1n;
const TRANSACTION_GAS = "0x1c9c380";
const NATIVE_BALANCE = "0x3635c9adc5dea00000";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const ERC20_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
]);
const WETH_ABI = parseAbi(["function deposit() payable"]);
const V2_ROUTER_ABI = parseAbi([
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);
const V3_ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);
const V2_FACTORY_ABI = parseAbi(["function getPair(address tokenA, address tokenB) view returns (address pair)"]);
const V3_FACTORY_ABI = parseAbi(["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)"]);
const V2_PAIR_ABI = parseAbi([
  "function token0() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);
const V3_QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);

interface TransactionReceipt {
  readonly status: Hex;
  readonly gasUsed: Hex;
}

export interface OraclePoolExecutionInput {
  readonly ammVersion: OracleCase["ammVersion"];
  readonly blockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly feeTier?: number;
}

export function oracleErrorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/https?:\/\/[^\s]+/gu, "<rpc-url>")
    .slice(0, 2_000);
}

async function call(rpc: RpcClient, to: Address, data: Hex): Promise<Hex> {
  return await rpc.request<Hex>("eth_call", [{ to, data }, "latest"]);
}

export async function oracleBalanceOf(rpc: RpcClient, token: Address, owner: Address): Promise<bigint> {
  const data = encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [owner] });
  const output = await call(rpc, token, data);
  return decodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", data: output });
}

async function waitForReceipt(rpc: RpcClient, transactionHash: Hex): Promise<TransactionReceipt> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 20_000) {
    const receipt = await rpc.request<TransactionReceipt | null>("eth_getTransactionReceipt", [transactionHash]);
    if (receipt !== null) return receipt;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`Timed out waiting for transaction ${transactionHash}`);
}

export async function sendOracleTransaction(input: {
  rpc: RpcClient;
  stage: OracleTransactionResult["stage"];
  to: Address;
  data: Hex;
  value?: bigint;
}): Promise<OracleTransactionResult> {
  try {
    const transactionHash = await input.rpc.request<Hex>("eth_sendTransaction", [{
      from: ORACLE_ACTOR,
      to: input.to,
      data: input.data,
      gas: TRANSACTION_GAS,
      ...(input.value === undefined ? {} : { value: `0x${input.value.toString(16)}` }),
    }]);
    const receipt = await waitForReceipt(input.rpc, transactionHash);
    return {
      stage: input.stage,
      submitted: true,
      succeeded: receipt.status === "0x1",
      transactionHash,
      gasUsed: BigInt(receipt.gasUsed).toString(),
      error: receipt.status === "0x1" ? null : "transaction reverted",
    };
  } catch (error) {
    return {
      stage: input.stage,
      submitted: false,
      succeeded: false,
      transactionHash: null,
      gasUsed: null,
      error: oracleErrorText(error),
    };
  }
}

async function hasCode(rpc: RpcClient, address: Address): Promise<boolean> {
  return (await rpc.request<Hex>("eth_getCode", [address, "latest"])) !== "0x";
}

export function oracleRouter(input: Pick<OraclePoolExecutionInput, "ammVersion">): Address {
  return input.ammVersion === "v2"
    ? UNISWAP_DEPLOYMENTS.v2Router02
    : UNISWAP_DEPLOYMENTS.v3SwapRouter02;
}

export async function inspectOracleDeployment(
  rpc: RpcClient,
  input: OraclePoolExecutionInput,
): Promise<OracleDeploymentEvidence> {
  const router = oracleRouter(input);
  const factory = FACTORIES[input.ammVersion];
  const deployments = [
    ["router", router],
    ["factory", factory],
    ["pool", input.poolAddress],
    ["token", input.tokenAddress],
    ["quote", input.quoteAddress],
    ...(input.ammVersion === "v3" ? [["quoter", UNISWAP_DEPLOYMENTS.v3QuoterV2] as const] : []),
  ] as const;
  const codeChecks = [];
  for (const [name, address] of deployments) {
    codeChecks.push({ name, address, hasCode: await hasCode(rpc, address) });
  }
  const missingCode = codeChecks.find((check) => !check.hasCode);
  if (missingCode !== undefined) {
    return {
      forkBlockNumber: input.blockNumber,
      routerAddress: router,
      factoryAddress: factory,
      codeChecks,
      factoryPoolAddress: null,
      poolMatchesFactory: false,
      error: `${missingCode.name} has no bytecode at block ${input.blockNumber}`,
    };
  }

  try {
    if (input.ammVersion === "v2") {
      const data = encodeFunctionData({
        abi: V2_FACTORY_ABI,
        functionName: "getPair",
        args: [input.tokenAddress, input.quoteAddress],
      });
      const pair = decodeFunctionResult({
        abi: V2_FACTORY_ABI,
        functionName: "getPair",
        data: await call(rpc, factory, data),
      });
      const matches = pair.toLowerCase() === input.poolAddress.toLowerCase() && pair.toLowerCase() !== ZERO_ADDRESS;
      return {
        forkBlockNumber: input.blockNumber,
        routerAddress: router,
        factoryAddress: factory,
        codeChecks,
        factoryPoolAddress: getAddress(pair),
        poolMatchesFactory: matches,
        error: matches ? null : `factory pair ${pair} does not match ${input.poolAddress}`,
      };
    }

    const data = encodeFunctionData({
      abi: V3_FACTORY_ABI,
      functionName: "getPool",
      args: [input.tokenAddress, input.quoteAddress, input.feeTier as number],
    });
    const pool = decodeFunctionResult({
      abi: V3_FACTORY_ABI,
      functionName: "getPool",
      data: await call(rpc, factory, data),
    });
    const matches = pool.toLowerCase() === input.poolAddress.toLowerCase() && pool.toLowerCase() !== ZERO_ADDRESS;
    return {
      forkBlockNumber: input.blockNumber,
      routerAddress: router,
      factoryAddress: factory,
      codeChecks,
      factoryPoolAddress: getAddress(pool),
      poolMatchesFactory: matches,
      error: matches ? null : `factory pool ${pool} does not match ${input.poolAddress}`,
    };
  } catch (error) {
    return {
      forkBlockNumber: input.blockNumber,
      routerAddress: router,
      factoryAddress: factory,
      codeChecks,
      factoryPoolAddress: null,
      poolMatchesFactory: false,
      error: `factory lookup failed: ${oracleErrorText(error)}`,
    };
  }
}

export function outputRatioBps(actual: bigint, expected: bigint): number | null {
  if (actual < 0n || expected <= 0n) return null;
  return Number(actual * 10_000n / expected);
}

function result(input: OracleCase, status: OracleStatus, transactions: readonly OracleTransactionResult[], values?: {
  quoteSpent?: bigint;
  expectedBuy?: bigint;
  tokenReceived?: bigint;
  expectedSell?: bigint;
  sellProceeds?: bigint;
  quoteRecovered?: bigint;
  error?: string;
}): OracleCaseResult {
  const bps = values?.quoteRecovered === undefined
    ? null
    : roundTripBps(BigInt(input.amountInRaw), values.quoteRecovered);
  return {
    input,
    status,
    actorAddress: ORACLE_ACTOR,
    amountInRaw: input.amountInRaw,
    quoteSpentRaw: values?.quoteSpent?.toString() ?? null,
    entryFillBps: values?.quoteSpent === undefined
      ? null
      : outputRatioBps(values.quoteSpent, BigInt(input.amountInRaw)),
    expectedBuyAmountRaw: values?.expectedBuy?.toString() ?? null,
    tokenReceivedRaw: values?.tokenReceived?.toString() ?? null,
    buyOutputVsExpectedBps: values?.expectedBuy === undefined || values.tokenReceived === undefined
      ? null
      : outputRatioBps(values.tokenReceived, values.expectedBuy),
    expectedSellAmountRaw: values?.expectedSell?.toString() ?? null,
    sellProceedsRaw: values?.sellProceeds?.toString() ?? null,
    sellOutputVsExpectedBps: values?.expectedSell === undefined || values.sellProceeds === undefined
      ? null
      : outputRatioBps(values.sellProceeds, values.expectedSell),
    quoteRecoveredRaw: values?.quoteRecovered?.toString() ?? null,
    roundTripReturnBps: bps?.returnBps ?? null,
    roundTripLossBps: bps?.lossBps ?? null,
    transactions,
    error: values?.error ?? transactions.find((transaction) => !transaction.succeeded)?.error ?? null,
  };
}

export async function quoteOracleSwap(
  rpc: RpcClient,
  input: OraclePoolExecutionInput,
  direction: "buy" | "sell",
  amountIn: bigint,
): Promise<bigint> {
  const tokenIn = direction === "buy" ? input.quoteAddress : input.tokenAddress;
  const tokenOut = direction === "buy" ? input.tokenAddress : input.quoteAddress;
  if (input.ammVersion === "v2") {
    const token0Data = encodeFunctionData({ abi: V2_PAIR_ABI, functionName: "token0" });
    const token0 = decodeFunctionResult({
      abi: V2_PAIR_ABI,
      functionName: "token0",
      data: await call(rpc, input.poolAddress, token0Data),
    });
    const reservesData = encodeFunctionData({ abi: V2_PAIR_ABI, functionName: "getReserves" });
    const [reserve0, reserve1] = decodeFunctionResult({
      abi: V2_PAIR_ABI,
      functionName: "getReserves",
      data: await call(rpc, input.poolAddress, reservesData),
    });
    const inputIs0 = tokenIn.toLowerCase() === token0.toLowerCase();
    return getV2AmountOut({
      amountIn,
      reserveIn: inputIs0 ? reserve0 : reserve1,
      reserveOut: inputIs0 ? reserve1 : reserve0,
      feeBps: 30,
    });
  }
  const data = encodeFunctionData({
    abi: V3_QUOTER_ABI,
    functionName: "quoteExactInputSingle",
    args: [{
      tokenIn,
      tokenOut,
      amountIn,
      fee: input.feeTier as number,
      sqrtPriceLimitX96: 0n,
    }],
  });
  const [amountOut] = decodeFunctionResult({
    abi: V3_QUOTER_ABI,
    functionName: "quoteExactInputSingle",
    data: await call(rpc, UNISWAP_DEPLOYMENTS.v3QuoterV2, data),
  });
  return amountOut;
}

export function oracleSwapCall(input: OraclePoolExecutionInput, direction: "buy" | "sell", amountIn: bigint, deadline: bigint): {
  router: Address;
  data: Hex;
} {
  const tokenIn = direction === "buy" ? input.quoteAddress : input.tokenAddress;
  const tokenOut = direction === "buy" ? input.tokenAddress : input.quoteAddress;
  if (input.ammVersion === "v2") {
    return {
      router: UNISWAP_DEPLOYMENTS.v2Router02,
      data: encodeFunctionData({
        abi: V2_ROUTER_ABI,
        functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
        args: [amountIn, 0n, [tokenIn, tokenOut], ORACLE_ACTOR, deadline],
      }),
    };
  }
  return {
    router: UNISWAP_DEPLOYMENTS.v3SwapRouter02,
    data: encodeFunctionData({
      abi: V3_ROUTER_ABI,
      functionName: "exactInputSingle",
      args: [{
        tokenIn,
        tokenOut,
        fee: input.feeTier as number,
        recipient: ORACLE_ACTOR,
        amountIn,
        amountOutMinimum: 0n,
        sqrtPriceLimitX96: 0n,
      }],
    }),
  };
}

export async function setupOracleActor(rpc: RpcClient): Promise<void> {
  await rpc.request<boolean>("anvil_impersonateAccount", [ORACLE_ACTOR]);
  await rpc.request<boolean>("anvil_setBalance", [ORACLE_ACTOR, NATIVE_BALANCE]);
}

/** Executes an immediate buy/sell round trip against an isolated historical fork. */
export async function runRoundTrip(rpc: RpcClient, input: OracleCase): Promise<OracleCaseResult> {
  const transactions: OracleTransactionResult[] = [];
  if (!supportsLocalQuoteFunding(input.quoteAddress)) {
    return result(input, "unsupported_quote_funding", transactions, {
      error: "Only canonical WETH quote funding is supported without storage mutation",
    });
  }

  try {
    const deployment = await inspectOracleDeployment(rpc, input);
    if (deployment.error !== null) return result(input, "invalid_deployment", transactions, { error: deployment.error });
    await setupOracleActor(rpc);
  } catch (error) {
    return result(input, "setup_failed", transactions, { error: oracleErrorText(error) });
  }

  const amountIn = BigInt(input.amountInRaw);
  const fund = await sendOracleTransaction({
    rpc,
    stage: "fund_quote",
    to: input.quoteAddress,
    data: encodeFunctionData({ abi: WETH_ABI, functionName: "deposit" }),
    value: amountIn,
  });
  transactions.push(fund);
  if (!fund.succeeded) return result(input, "setup_failed", transactions);

  const router = oracleRouter(input);
  const approveQuote = await sendOracleTransaction({
    rpc,
    stage: "approve_quote",
    to: input.quoteAddress,
    data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [router, ORACLE_MAX_UINT256] }),
  });
  transactions.push(approveQuote);
  if (!approveQuote.succeeded) return result(input, "quote_approval_failed", transactions);

  const block = await rpc.request<{ timestamp: Hex }>("eth_getBlockByNumber", ["latest", false]);
  const deadline = BigInt(block.timestamp) + 3_600n;
  let expectedBuy: bigint | undefined;
  try {
    expectedBuy = await quoteOracleSwap(rpc, input, "buy", amountIn);
  } catch {
    expectedBuy = undefined;
  }
  const quoteBeforeBuy = await oracleBalanceOf(rpc, input.quoteAddress, ORACLE_ACTOR);
  const tokenBefore = await oracleBalanceOf(rpc, input.tokenAddress, ORACLE_ACTOR);
  const buyCall = oracleSwapCall(input, "buy", amountIn, deadline);
  const buy = await sendOracleTransaction({ rpc, stage: "buy", to: buyCall.router, data: buyCall.data });
  transactions.push(buy);
  if (!buy.succeeded) {
    return result(input, "buy_reverted", transactions, {
      ...(expectedBuy === undefined ? {} : { expectedBuy }),
    });
  }

  const quoteAfterBuy = await oracleBalanceOf(rpc, input.quoteAddress, ORACLE_ACTOR);
  const quoteSpent = quoteBeforeBuy - quoteAfterBuy;
  const tokenAfter = await oracleBalanceOf(rpc, input.tokenAddress, ORACLE_ACTOR);
  const tokenReceived = tokenAfter - tokenBefore;
  if (tokenReceived <= 0n) {
    return result(input, "zero_buy_output", transactions, {
      quoteSpent,
      ...(expectedBuy === undefined ? {} : { expectedBuy }),
      tokenReceived,
    });
  }

  const approveToken = await sendOracleTransaction({
    rpc,
    stage: "approve_token",
    to: input.tokenAddress,
    data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [router, ORACLE_MAX_UINT256] }),
  });
  transactions.push(approveToken);
  if (!approveToken.succeeded) {
    return result(input, "token_approval_failed", transactions, {
      quoteSpent,
      ...(expectedBuy === undefined ? {} : { expectedBuy }),
      tokenReceived,
    });
  }

  const quoteBeforeSell = await oracleBalanceOf(rpc, input.quoteAddress, ORACLE_ACTOR);
  let expectedSell: bigint | undefined;
  try {
    expectedSell = await quoteOracleSwap(rpc, input, "sell", tokenReceived);
  } catch {
    expectedSell = undefined;
  }
  const sellCall = oracleSwapCall(input, "sell", tokenReceived, deadline);
  const sell = await sendOracleTransaction({ rpc, stage: "sell", to: sellCall.router, data: sellCall.data });
  transactions.push(sell);
  if (!sell.succeeded) {
    return result(input, "sell_reverted", transactions, {
      quoteSpent,
      ...(expectedBuy === undefined ? {} : { expectedBuy }),
      tokenReceived,
      ...(expectedSell === undefined ? {} : { expectedSell }),
    });
  }

  const quoteAfterSell = await oracleBalanceOf(rpc, input.quoteAddress, ORACLE_ACTOR);
  const sellProceeds = quoteAfterSell - quoteBeforeSell;
  return sellProceeds > 0n
    ? result(input, "complete", transactions, {
      quoteSpent,
      ...(expectedBuy === undefined ? {} : { expectedBuy }),
      tokenReceived,
      ...(expectedSell === undefined ? {} : { expectedSell }),
      sellProceeds,
      quoteRecovered: quoteAfterSell,
    })
    : result(input, "zero_sell_output", transactions, {
      quoteSpent,
      ...(expectedBuy === undefined ? {} : { expectedBuy }),
      tokenReceived,
      ...(expectedSell === undefined ? {} : { expectedSell }),
      sellProceeds,
      quoteRecovered: quoteAfterSell,
    });
}
