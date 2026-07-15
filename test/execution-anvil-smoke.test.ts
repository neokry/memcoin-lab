import assert from "node:assert/strict";
import test from "node:test";
import { decodeFunctionData, getAddress, parseAbi, type Address, type Hex } from "viem";
import { CHAIN_ID, QUOTE_TOKENS, UNISWAP_DEPLOYMENTS } from "../src/constants.js";
import {
  GuardedLocalAnvilExecutor,
  assertLoopbackAnvilUrl,
  buildExactApproval,
  buildGuardedSwapCall,
  decodeApproval,
  minimumOutputForSlippage,
  type AnvilSmokePolicy,
} from "../src/execution/anvil-smoke.js";
import type { OraclePoolExecutionInput } from "../src/oracle/roundtrip.js";
import { loadDirectionalAnvilSmokeConfig } from "../src/research/directional-anvil-execution-smoke.js";
import { RpcClient } from "../src/sources/rpc.js";

const TOKEN = getAddress("0x0000000000000000000000000000000000000010");
const POOL_ADDRESS = getAddress("0x0000000000000000000000000000000000000020");
const POOL: OraclePoolExecutionInput = {
  ammVersion: "v3",
  blockNumber: 1_000,
  poolAddress: POOL_ADDRESS,
  tokenAddress: TOKEN,
  quoteAddress: QUOTE_TOKENS.weth,
  feeTier: 3_000,
};
const POLICY: AnvilSmokePolicy = {
  chainId: CHAIN_ID,
  allowedRouters: [UNISWAP_DEPLOYMENTS.v2Router02, UNISWAP_DEPLOYMENTS.v3SwapRouter02],
  allowedQuoteTokens: [QUOTE_TOKENS.weth],
  maximumInputWethRaw: 3_000_000_000_000_000n,
  maximumTransactionValueWei: 3_000_000_000_000_000n,
  maximumSlippageBps: 300,
  maximumGasUnits: 500_000n,
  maximumGasPriceWei: 100_000_000_000n,
  deadlineSeconds: 60,
};

class IdentityRpc extends RpcClient {
  constructor(
    private readonly identity: { readonly client: string; readonly chainId: number; readonly block: number; readonly gasPrice: bigint; readonly estimate: bigint },
  ) { super("http://mock.invalid"); }

  override async request<T>(method: string, _params: unknown[]): Promise<T> {
    if (method === "web3_clientVersion") return this.identity.client as T;
    if (method === "eth_chainId") return `0x${this.identity.chainId.toString(16)}` as T;
    if (method === "eth_blockNumber") return `0x${this.identity.block.toString(16)}` as T;
    if (method === "eth_gasPrice") return `0x${this.identity.gasPrice.toString(16)}` as T;
    if (method === "eth_estimateGas") return `0x${this.identity.estimate.toString(16)}` as T;
    if (method === "eth_sendTransaction") return `0x${"12".repeat(32)}` as T;
    if (method === "eth_getTransactionReceipt") return { status: "0x1", gasUsed: "0x5208" } as T;
    if (method === "anvil_impersonateAccount" || method === "anvil_setBalance") return true as T;
    throw new Error(`Unexpected method ${method}`);
  }
}

function rpc(overrides: Partial<{ client: string; chainId: number; block: number; gasPrice: bigint; estimate: bigint }> = {}): IdentityRpc {
  return new IdentityRpc({ client: "anvil/v1.7.1", chainId: CHAIN_ID, block: 1_000, gasPrice: 1_000_000_000n, estimate: 100_000n, ...overrides });
}

test("transaction transport guard accepts only credential-free loopback HTTP", () => {
  for (const url of ["http://127.0.0.1:8545", "http://localhost:8545", "http://[::1]:8545"]) {
    assert.doesNotThrow(() => assertLoopbackAnvilUrl(url));
  }
  for (const url of ["https://127.0.0.1:8545", "http://rpc.example:8545", "http://user:pass@localhost:8545", "not-a-url"]) {
    assert.throws(() => assertLoopbackAnvilUrl(url), /Anvil transaction RPC/u);
  }
});

test("transaction context rejects non-Anvil clients, wrong chains, and wrong pinned blocks", async () => {
  for (const [candidate, pattern] of [
    [rpc({ client: "reth/v1" }), /identify itself as Anvil/u],
    [rpc({ chainId: CHAIN_ID + 1 }), /chain ID/u],
    [rpc({ block: 999 }), /pinned block/u],
  ] as const) {
    const executor = new GuardedLocalAnvilExecutor({ rpc: candidate, url: "http://127.0.0.1:8545", policy: POLICY, pool: POOL });
    await assert.rejects(executor.initialize(1_000), pattern);
  }
});

test("swap builder encodes a nonzero minimum and approvals are exact", () => {
  const minimum = minimumOutputForSlippage(1_000_000n, 300, 300);
  assert.equal(minimum, 970_000n);
  assert.throws(() => minimumOutputForSlippage(1_000_000n, 301, 300), /slippage/u);
  const approval = decodeApproval(buildExactApproval(UNISWAP_DEPLOYMENTS.v3SwapRouter02, 123n));
  assert.equal(approval.spender.toLowerCase(), UNISWAP_DEPLOYMENTS.v3SwapRouter02.toLowerCase());
  assert.equal(approval.amount, 123n);
  const swap = buildGuardedSwapCall({ pool: POOL, direction: "buy", amountIn: 123n, amountOutMinimum: 456n, deadline: 789n });
  const abi = parseAbi([
    "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
    "function multicall(uint256 deadline,bytes[] data) payable returns (bytes[] results)",
  ]);
  const outer = decodeFunctionData({ abi, data: swap.data });
  assert.equal(outer.functionName, "multicall");
  assert.equal(outer.args[0], 789n);
  const decoded = decodeFunctionData({ abi, data: outer.args[1][0]! });
  assert.equal(decoded.functionName, "exactInputSingle");
  assert.equal(decoded.args[0].amountIn, 123n);
  assert.equal(decoded.args[0].amountOutMinimum, 456n);
});

test("executor rejects target, value, gas-unit, and gas-price cap violations before submission", async () => {
  assert.throws(() => new GuardedLocalAnvilExecutor({
    rpc: rpc(), url: "http://127.0.0.1:8545", policy: { ...POLICY, allowedRouters: [] }, pool: POOL,
  }), /Router is not allowlisted/u);
  assert.throws(() => new GuardedLocalAnvilExecutor({
    rpc: rpc(), url: "http://127.0.0.1:8545", policy: { ...POLICY, allowedQuoteTokens: [] }, pool: POOL,
  }), /Quote token is not allowlisted/u);
  const executor = new GuardedLocalAnvilExecutor({ rpc: rpc(), url: "http://127.0.0.1:8545", policy: POLICY, pool: POOL });
  await executor.initialize(1_000);
  await assert.rejects(executor.prepare({
    stage: "buy", to: TOKEN, data: "0x" as Hex,
  }), /target is not allowlisted/u);
  await assert.rejects(executor.prepare({
    stage: "fund_quote", to: QUOTE_TOKENS.weth, data: "0x" as Hex, value: POLICY.maximumTransactionValueWei + 1n,
  }), /value exceeds/u);

  const gasExecutor = new GuardedLocalAnvilExecutor({
    rpc: rpc({ estimate: 100_000n }), url: "http://127.0.0.1:8545", policy: { ...POLICY, maximumGasUnits: 100_001n }, pool: POOL,
  });
  await gasExecutor.initialize(1_000);
  await assert.rejects(gasExecutor.prepare({
    stage: "approve_quote", to: QUOTE_TOKENS.weth, data: buildExactApproval(UNISWAP_DEPLOYMENTS.v3SwapRouter02, 1n),
  }), /Estimated gas exceeds/u);

  const priceExecutor = new GuardedLocalAnvilExecutor({
    rpc: rpc({ gasPrice: 2n }), url: "http://127.0.0.1:8545", policy: { ...POLICY, maximumGasPriceWei: 1n }, pool: POOL,
  });
  await priceExecutor.initialize(1_000);
  await assert.rejects(priceExecutor.prepare({
    stage: "approve_quote", to: QUOTE_TOKENS.weth, data: buildExactApproval(UNISWAP_DEPLOYMENTS.v3SwapRouter02, 1n),
  }), /gas price exceeds/u);
});

test("prepared transactions are immutable, executor-bound, and one-shot", async () => {
  const executor = new GuardedLocalAnvilExecutor({ rpc: rpc(), url: "http://127.0.0.1:8545", policy: POLICY, pool: POOL });
  await executor.initialize(1_000);
  const prepared = await executor.prepare({
    stage: "approve_quote",
    to: QUOTE_TOKENS.weth,
    data: buildExactApproval(UNISWAP_DEPLOYMENTS.v3SwapRouter02, 1n),
  });
  assert.ok(Object.isFrozen(prepared));
  await assert.rejects(executor.submit({ ...prepared }), /not prepared/u);
  const evidence = await executor.submit(prepared);
  assert.equal(evidence.succeeded, true);
  await assert.rejects(executor.submit(prepared), /not prepared/u);
});

test("frozen smoke configuration parses the authorized capped fixture", () => {
  const config = loadDirectionalAnvilSmokeConfig("config/directional-anvil-execution-smoke-v1.json");
  assert.equal(config.chainId, CHAIN_ID);
  assert.equal(config.fixture.blockNumber, 7_011_492);
  assert.ok(config.policy.maximumInputWethRaw <= config.policy.maximumTransactionValueWei);
  assert.equal(config.policy.maximumSlippageBps, 300);
});
