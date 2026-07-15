import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { CHAIN_ID, QUOTE_TOKENS, UNISWAP_DEPLOYMENTS } from "../constants.js";
import { ORACLE_ACTOR, oracleBalanceOf, quoteOracleSwap, type OraclePoolExecutionInput } from "../oracle/roundtrip.js";
import { RpcClient } from "../sources/rpc.js";

const ERC20_ABI = parseAbi([
  "function approve(address spender,uint256 amount) returns (bool)",
]);
const WETH_ABI = parseAbi(["function deposit() payable"]);
const V2_ROUTER_ABI = parseAbi([
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn,uint256 amountOutMin,address[] path,address to,uint256 deadline)",
]);
const V3_ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function multicall(uint256 deadline,bytes[] data) payable returns (bytes[] results)",
]);

const LOCAL_NATIVE_BALANCE = "0x3635c9adc5dea00000";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const RECEIPT_TIMEOUT_MS = 20_000;

export type AnvilSmokeStage = "fund_quote" | "approve_quote" | "buy" | "approve_token" | "sell" | "mined_revert_probe";

export interface AnvilSmokePolicy {
  readonly chainId: typeof CHAIN_ID;
  readonly allowedRouters: readonly Address[];
  readonly allowedQuoteTokens: readonly Address[];
  readonly maximumInputWethRaw: bigint;
  readonly maximumTransactionValueWei: bigint;
  readonly maximumSlippageBps: number;
  readonly maximumGasUnits: bigint;
  readonly maximumGasPriceWei: bigint;
  readonly deadlineSeconds: number;
}

export interface PreparedAnvilTransaction {
  readonly stage: AnvilSmokeStage;
  readonly from: Address;
  readonly to: Address;
  readonly data: Hex;
  readonly value: bigint;
  readonly estimatedGas: bigint;
  readonly gasLimit: bigint;
  readonly observedGasPriceWei: bigint;
}

export interface AnvilTransactionEvidence {
  readonly stage: AnvilSmokeStage;
  readonly submitted: boolean;
  readonly succeeded: boolean;
  readonly transactionHash: Hex | null;
  readonly estimatedGas: string;
  readonly gasLimit: string;
  readonly observedGasPriceWei: string;
  readonly gasUsed: string | null;
  readonly error: string | null;
}

interface TransactionReceipt {
  readonly status: Hex;
  readonly gasUsed: Hex;
}

export function assertLoopbackAnvilUrl(value: string): void {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error("Anvil transaction RPC URL is invalid"); }
  if (url.protocol !== "http:") throw new Error("Anvil transaction RPC must use loopback HTTP");
  if (!LOOPBACK_HOSTS.has(url.hostname)) throw new Error("Anvil transaction RPC must be loopback-only");
  if (url.username !== "" || url.password !== "") throw new Error("Anvil transaction RPC URL cannot contain credentials");
}

export function minimumOutputForSlippage(quotedOutput: bigint, slippageBps: number, maximumSlippageBps: number): bigint {
  if (quotedOutput <= 0n) throw new RangeError("Quoted output must be positive");
  if (!Number.isSafeInteger(slippageBps) || slippageBps < 0 || slippageBps > maximumSlippageBps) {
    throw new RangeError("Requested slippage exceeds the Anvil smoke cap");
  }
  if (!Number.isSafeInteger(maximumSlippageBps) || maximumSlippageBps < 0 || maximumSlippageBps >= 10_000) {
    throw new RangeError("Maximum slippage must be between 0 and 9999 bps");
  }
  const minimum = quotedOutput * BigInt(10_000 - slippageBps) / 10_000n;
  if (minimum <= 0n) throw new RangeError("Minimum output must remain positive");
  return minimum;
}

export function buildExactApproval(spender: Address, amount: bigint): Hex {
  if (amount <= 0n) throw new RangeError("Approval amount must be positive");
  return encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [spender, amount] });
}

export function buildWethDeposit(): Hex {
  return encodeFunctionData({ abi: WETH_ABI, functionName: "deposit" });
}

export function buildGuardedSwapCall(input: {
  readonly pool: OraclePoolExecutionInput;
  readonly direction: "buy" | "sell";
  readonly amountIn: bigint;
  readonly amountOutMinimum: bigint;
  readonly deadline: bigint;
  readonly recipient?: Address;
}): { readonly router: Address; readonly data: Hex } {
  if (input.amountIn <= 0n || input.amountOutMinimum <= 0n) throw new RangeError("Swap amounts must be positive");
  if (input.deadline <= 0n) throw new RangeError("Swap deadline must be positive");
  const recipient = input.recipient ?? ORACLE_ACTOR;
  const tokenIn = input.direction === "buy" ? input.pool.quoteAddress : input.pool.tokenAddress;
  const tokenOut = input.direction === "buy" ? input.pool.tokenAddress : input.pool.quoteAddress;
  if (input.pool.ammVersion === "v2") {
    return {
      router: UNISWAP_DEPLOYMENTS.v2Router02,
      data: encodeFunctionData({
        abi: V2_ROUTER_ABI,
        functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
        args: [input.amountIn, input.amountOutMinimum, [tokenIn, tokenOut], recipient, input.deadline],
      }),
    };
  }
  if (!Number.isSafeInteger(input.pool.feeTier) || (input.pool.feeTier ?? 0) <= 0) {
    throw new TypeError("V3 smoke swap requires a positive fee tier");
  }
  return {
    router: UNISWAP_DEPLOYMENTS.v3SwapRouter02,
    data: encodeFunctionData({
      abi: V3_ROUTER_ABI,
      functionName: "multicall",
      args: [input.deadline, [encodeFunctionData({
        abi: V3_ROUTER_ABI,
        functionName: "exactInputSingle",
        args: [{
          tokenIn,
          tokenOut,
          fee: input.pool.feeTier as number,
          recipient,
          amountIn: input.amountIn,
          amountOutMinimum: input.amountOutMinimum,
          sqrtPriceLimitX96: 0n,
        }],
      })]],
    }),
  };
}

function expectedRouter(pool: OraclePoolExecutionInput): Address {
  return pool.ammVersion === "v2" ? UNISWAP_DEPLOYMENTS.v2Router02 : UNISWAP_DEPLOYMENTS.v3SwapRouter02;
}

function sameAddress(left: Address, right: Address): boolean { return left.toLowerCase() === right.toLowerCase(); }

function includesAddress(values: readonly Address[], expected: Address): boolean {
  return values.some((value) => sameAddress(value, expected));
}

function validatePolicy(policy: AnvilSmokePolicy, pool: OraclePoolExecutionInput): void {
  if (policy.chainId !== CHAIN_ID) throw new Error("Anvil smoke policy has the wrong chain ID");
  if (!includesAddress(policy.allowedRouters, expectedRouter(pool))) throw new Error("Router is not allowlisted");
  if (!sameAddress(pool.quoteAddress, QUOTE_TOKENS.weth) || !includesAddress(policy.allowedQuoteTokens, pool.quoteAddress)) {
    throw new Error("Quote token is not allowlisted canonical WETH");
  }
  if (policy.maximumInputWethRaw <= 0n || policy.maximumTransactionValueWei <= 0n) throw new Error("Value caps must be positive");
  if (policy.maximumGasUnits <= 0n || policy.maximumGasPriceWei <= 0n) throw new Error("Gas caps must be positive");
  if (!Number.isSafeInteger(policy.deadlineSeconds) || policy.deadlineSeconds <= 0 || policy.deadlineSeconds > 300) {
    throw new Error("Anvil smoke deadline must be from 1 through 300 seconds");
  }
  minimumOutputForSlippage(10_000n, policy.maximumSlippageBps, policy.maximumSlippageBps);
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/https?:\/\/[^\s]+/gu, "<rpc-url>").slice(0, 1_000);
}

export class GuardedLocalAnvilExecutor {
  readonly #rpc: RpcClient;
  readonly #url: string;
  readonly #policy: AnvilSmokePolicy;
  readonly #pool: OraclePoolExecutionInput;
  readonly #prepared = new WeakSet<object>();
  #verified = false;

  constructor(input: { readonly rpc: RpcClient; readonly url: string; readonly policy: AnvilSmokePolicy; readonly pool: OraclePoolExecutionInput }) {
    assertLoopbackAnvilUrl(input.url);
    validatePolicy(input.policy, input.pool);
    this.#rpc = input.rpc;
    this.#url = input.url;
    this.#policy = input.policy;
    this.#pool = input.pool;
  }

  async initialize(expectedForkBlock: number): Promise<void> {
    await this.#verifyContext(expectedForkBlock);
    await this.#rpc.request<boolean>("anvil_impersonateAccount", [ORACLE_ACTOR]);
    await this.#rpc.request<boolean>("anvil_setBalance", [ORACLE_ACTOR, LOCAL_NATIVE_BALANCE]);
    this.#verified = true;
  }

  async prepare(input: { readonly stage: AnvilSmokeStage; readonly to: Address; readonly data: Hex; readonly value?: bigint }): Promise<PreparedAnvilTransaction> {
    if (!this.#verified) throw new Error("Local Anvil executor is not initialized");
    await this.#verifyContext();
    const value = input.value ?? 0n;
    this.#validateTarget(input.stage, input.to);
    if (value < 0n || value > this.#policy.maximumTransactionValueWei) throw new Error("Transaction value exceeds the Anvil smoke cap");
    if (input.stage === "fund_quote" && value <= 0n) throw new Error("WETH funding value must be positive");
    if (input.stage !== "fund_quote" && value !== 0n) throw new Error("Only WETH funding may carry transaction value");
    await this.#validateCalldata(input.stage, input.data, value);
    const transaction = {
      from: ORACLE_ACTOR,
      to: input.to,
      data: input.data,
      ...(value === 0n ? {} : { value: `0x${value.toString(16)}` as Hex }),
    };
    const observedGasPriceWei = BigInt(await this.#rpc.request<Hex>("eth_gasPrice", []));
    if (observedGasPriceWei > this.#policy.maximumGasPriceWei) throw new Error("Observed gas price exceeds the Anvil smoke cap");
    const estimatedGas = BigInt(await this.#rpc.request<Hex>("eth_estimateGas", [transaction]));
    const gasLimit = estimatedGas * 120n / 100n + 10_000n;
    if (gasLimit > this.#policy.maximumGasUnits) throw new Error("Estimated gas exceeds the Anvil smoke cap");
    const prepared: PreparedAnvilTransaction = Object.freeze({
      stage: input.stage,
      from: ORACLE_ACTOR,
      to: input.to,
      data: input.data,
      value,
      estimatedGas,
      gasLimit,
      observedGasPriceWei,
    });
    this.#prepared.add(prepared);
    return prepared;
  }

  async submit(prepared: PreparedAnvilTransaction): Promise<AnvilTransactionEvidence> {
    if (!this.#verified) throw new Error("Local Anvil executor is not initialized");
    if (!this.#prepared.has(prepared)) throw new Error("Transaction was not prepared by this local Anvil executor");
    this.#prepared.delete(prepared);
    await this.#verifyContext();
    this.#validateTarget(prepared.stage, prepared.to);
    if (!sameAddress(prepared.from, ORACLE_ACTOR)) throw new Error("Prepared transaction actor is not the disposable Anvil identity");
    if (prepared.value > this.#policy.maximumTransactionValueWei || prepared.gasLimit > this.#policy.maximumGasUnits
      || prepared.observedGasPriceWei > this.#policy.maximumGasPriceWei) {
      throw new Error("Prepared transaction exceeds a frozen Anvil smoke cap");
    }
    try {
      const transactionHash = await this.#rpc.request<Hex>("eth_sendTransaction", [{
        from: prepared.from,
        to: prepared.to,
        data: prepared.data,
        gas: `0x${prepared.gasLimit.toString(16)}`,
        ...(prepared.value === 0n ? {} : { value: `0x${prepared.value.toString(16)}` }),
      }]);
      const receipt = await waitForReceipt(this.#rpc, transactionHash);
      return {
        stage: prepared.stage,
        submitted: true,
        succeeded: receipt.status === "0x1",
        transactionHash,
        estimatedGas: prepared.estimatedGas.toString(),
        gasLimit: prepared.gasLimit.toString(),
        observedGasPriceWei: prepared.observedGasPriceWei.toString(),
        gasUsed: BigInt(receipt.gasUsed).toString(),
        error: receipt.status === "0x1" ? null : "transaction reverted",
      };
    } catch (error) {
      return {
        stage: prepared.stage,
        submitted: false,
        succeeded: false,
        transactionHash: null,
        estimatedGas: prepared.estimatedGas.toString(),
        gasLimit: prepared.gasLimit.toString(),
        observedGasPriceWei: prepared.observedGasPriceWei.toString(),
        gasUsed: null,
        error: errorText(error),
      };
    }
  }

  async snapshot(): Promise<Hex> {
    if (!this.#verified) throw new Error("Local Anvil executor is not initialized");
    await this.#verifyContext();
    return await this.#rpc.request<Hex>("evm_snapshot", []);
  }

  async revert(snapshot: Hex): Promise<void> {
    await this.#verifyContext();
    if (!await this.#rpc.request<boolean>("evm_revert", [snapshot])) throw new Error(`Failed to revert Anvil snapshot ${snapshot}`);
  }

  async replaceRouterCodeForRevertEvidence(): Promise<void> {
    await this.#verifyContext();
    await this.#rpc.request<void>("anvil_setCode", [expectedRouter(this.#pool), "0x60006000fd"]);
  }

  #validateTarget(stage: AnvilSmokeStage, target: Address): void {
    const expected = stage === "fund_quote" || stage === "approve_quote" ? this.#pool.quoteAddress
      : stage === "approve_token" ? this.#pool.tokenAddress : expectedRouter(this.#pool);
    if (!sameAddress(target, expected)) throw new Error(`Transaction target is not allowlisted for ${stage}`);
  }

  async #validateCalldata(stage: AnvilSmokeStage, data: Hex, value: bigint): Promise<void> {
    const router = expectedRouter(this.#pool);
    if (stage === "fund_quote") {
      if (data !== buildWethDeposit() || value <= 0n || value > this.#policy.maximumInputWethRaw) {
        throw new Error("WETH funding calldata or amount violates the Anvil smoke policy");
      }
      return;
    }
    if (stage === "approve_quote" || stage === "approve_token") {
      const approval = decodeApproval(data);
      if (!sameAddress(approval.spender, router) || approval.amount <= 0n) throw new Error("Approval is not exact for the allowlisted router");
      if (stage === "approve_quote" && approval.amount > this.#policy.maximumInputWethRaw) throw new Error("Quote approval exceeds the Anvil smoke input cap");
      if (stage === "approve_token") {
        const balance = await oracleBalanceOf(this.#rpc, this.#pool.tokenAddress, ORACLE_ACTOR);
        if (approval.amount !== balance) throw new Error("Token approval must equal the verified disposable-identity balance");
      }
      return;
    }

    const direction = stage === "sell" ? "sell" : "buy";
    const expectedTokenIn = direction === "buy" ? this.#pool.quoteAddress : this.#pool.tokenAddress;
    const expectedTokenOut = direction === "buy" ? this.#pool.tokenAddress : this.#pool.quoteAddress;
    let amountIn: bigint;
    let amountOutMinimum: bigint;
    let deadline: bigint;
    if (this.#pool.ammVersion === "v2") {
      const decoded = decodeFunctionData({ abi: V2_ROUTER_ABI, data });
      if (decoded.functionName !== "swapExactTokensForTokensSupportingFeeOnTransferTokens") throw new Error("V2 router calldata is not the allowlisted swap method");
      const [decodedAmountIn, decodedMinimum, path, recipient, decodedDeadline] = decoded.args;
      if (path.length !== 2 || !sameAddress(path[0]!, expectedTokenIn) || !sameAddress(path[1]!, expectedTokenOut)
        || !sameAddress(recipient, ORACLE_ACTOR)) throw new Error("V2 router calldata route or recipient is not allowlisted");
      amountIn = decodedAmountIn;
      amountOutMinimum = decodedMinimum;
      deadline = decodedDeadline;
    } else {
      const outer = decodeFunctionData({ abi: V3_ROUTER_ABI, data });
      if (outer.functionName !== "multicall" || outer.args[1].length !== 1) throw new Error("V3 router calldata must be a single deadline multicall");
      deadline = outer.args[0];
      const inner = decodeFunctionData({ abi: V3_ROUTER_ABI, data: outer.args[1][0]! });
      if (inner.functionName !== "exactInputSingle") throw new Error("V3 multicall does not contain exactInputSingle");
      const params = inner.args[0];
      if (!sameAddress(params.tokenIn, expectedTokenIn) || !sameAddress(params.tokenOut, expectedTokenOut)
        || params.fee !== this.#pool.feeTier || !sameAddress(params.recipient, ORACLE_ACTOR) || params.sqrtPriceLimitX96 !== 0n) {
        throw new Error("V3 router calldata route, fee, or recipient is not allowlisted");
      }
      amountIn = params.amountIn;
      amountOutMinimum = params.amountOutMinimum;
    }
    if (amountIn <= 0n || amountOutMinimum <= 0n) throw new Error("Router swap amounts must be positive");
    if (direction === "buy" && amountIn > this.#policy.maximumInputWethRaw) throw new Error("Router buy input exceeds the Anvil smoke cap");
    const inputBalance = await oracleBalanceOf(this.#rpc, expectedTokenIn, ORACLE_ACTOR);
    if (amountIn > inputBalance) throw new Error("Router input exceeds the verified disposable-identity balance");
    if (direction === "sell" && amountIn !== inputBalance) throw new Error("Router sell must use the full verified token position");
    const quote = await quoteOracleSwap(this.#rpc, this.#pool, direction, amountIn);
    const requiredMinimum = minimumOutputForSlippage(quote, this.#policy.maximumSlippageBps, this.#policy.maximumSlippageBps);
    if (amountOutMinimum < requiredMinimum) throw new Error("Router minimum output exceeds the Anvil smoke slippage cap");
    const timestamp = await currentForkTimestamp(this.#rpc);
    if (deadline <= timestamp || deadline > timestamp + BigInt(this.#policy.deadlineSeconds)) {
      throw new Error("Router deadline exceeds the Anvil smoke deadline cap");
    }
  }

  async #verifyContext(expectedForkBlock?: number): Promise<void> {
    assertLoopbackAnvilUrl(this.#url);
    const clientVersion = await this.#rpc.request<string>("web3_clientVersion", []);
    if (!/anvil/iu.test(clientVersion)) throw new Error("Transaction RPC did not identify itself as Anvil");
    const chainId = Number.parseInt(await this.#rpc.request<Hex>("eth_chainId", []), 16);
    if (chainId !== this.#policy.chainId) throw new Error(`Transaction RPC chain ID ${chainId} is not allowlisted`);
    if (expectedForkBlock !== undefined) {
      const block = Number.parseInt(await this.#rpc.request<Hex>("eth_blockNumber", []), 16);
      if (block !== expectedForkBlock) throw new Error(`Anvil fork block ${block} does not match pinned block ${expectedForkBlock}`);
    }
  }
}

async function waitForReceipt(rpc: RpcClient, transactionHash: Hex): Promise<TransactionReceipt> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < RECEIPT_TIMEOUT_MS) {
    const receipt = await rpc.request<TransactionReceipt | null>("eth_getTransactionReceipt", [transactionHash]);
    if (receipt !== null) return receipt;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`Timed out waiting for local Anvil receipt ${transactionHash}`);
}

export async function currentForkTimestamp(rpc: RpcClient): Promise<bigint> {
  const block = await rpc.request<{ readonly timestamp: Hex }>("eth_getBlockByNumber", ["latest", false]);
  return BigInt(block.timestamp);
}

export async function verifyExactBalanceDelta(input: {
  readonly rpc: RpcClient;
  readonly token: Address;
  readonly before: bigint;
  readonly minimumIncrease?: bigint;
  readonly maximumBalance?: bigint;
}): Promise<{ readonly after: bigint; readonly delta: bigint }> {
  const after = await oracleBalanceOf(input.rpc, input.token, ORACLE_ACTOR);
  const delta = after - input.before;
  if (input.minimumIncrease !== undefined && delta < input.minimumIncrease) throw new Error("Verified balance increase is below the required minimum");
  if (input.maximumBalance !== undefined && after > input.maximumBalance) throw new Error("Verified balance exceeds the configured maximum");
  return { after, delta };
}

export function decodeApproval(data: Hex): { readonly spender: Address; readonly amount: bigint } {
  const decoded = decodeFunctionData({ abi: ERC20_ABI, data });
  if (decoded.functionName !== "approve") throw new Error("Calldata is not an ERC20 approval");
  const [spender, amount] = decoded.args;
  return { spender: getAddress(spender), amount };
}
