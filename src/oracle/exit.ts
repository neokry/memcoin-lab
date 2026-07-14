import {
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { RpcClient } from "../sources/rpc.js";
import {
  ORACLE_ACTOR,
  ORACLE_MAX_UINT256,
  inspectOracleDeployment,
  oracleBalanceOf,
  oracleErrorText,
  oracleRouter,
  oracleSwapCall,
  outputRatioBps,
  quoteOracleSwap,
  sendOracleTransaction,
  setupOracleActor,
  type OraclePoolExecutionInput,
} from "./roundtrip.js";
import {
  supportsLocalQuoteFunding,
  type OracleBalanceSeedEvidence,
  type OracleDeploymentEvidence,
  type OracleExitCase,
  type OracleExitResult,
  type OracleExitStatus,
  type OracleTransactionResult,
} from "./types.js";

const ERC20_APPROVE_ABI = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);
const DEFAULT_MAX_BALANCE_SLOTS = 64;
const PROBE_A = BigInt("0x6f7261636c655f62616c616e63655f70726f62655f6100000000000000000001");
const PROBE_B = BigInt("0x6f7261636c655f62616c616e63655f70726f62655f6200000000000000000002");

export const EXIT_TRANSFERABILITY_CAVEAT =
  "The token balance was injected only into an isolated Anvil fork. A successful local sell tests exit code at this state, but storage seeding does not prove that a real historical holder could transfer, approve, or sell the token.";

export class UnsupportedBalanceLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedBalanceLayoutError";
  }
}

export function erc20BalanceStorageKey(owner: Address, mappingSlotIndex: number): Hex {
  if (!Number.isSafeInteger(mappingSlotIndex) || mappingSlotIndex < 0) {
    throw new RangeError("mappingSlotIndex must be a non-negative integer");
  }
  return keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }],
    [owner, BigInt(mappingSlotIndex)],
  ));
}

function storageWord(value: bigint): Hex {
  if (value < 0n || value >= 2n ** 256n) throw new RangeError("Storage value must fit uint256");
  return toHex(value, { size: 32 });
}

async function probeBalanceValue(input: {
  rpc: RpcClient;
  token: Address;
  owner: Address;
  storageKey: Hex;
  value: bigint;
}): Promise<boolean> {
  const snapshot = await input.rpc.request<Hex>("evm_snapshot", []);
  let reverted = false;
  try {
    await input.rpc.request<void>("anvil_setStorageAt", [input.token, input.storageKey, storageWord(input.value)]);
    return await oracleBalanceOf(input.rpc, input.token, input.owner) === input.value;
  } finally {
    reverted = await input.rpc.request<boolean>("evm_revert", [snapshot]);
    if (!reverted) throw new Error(`Failed to revert balance-slot probe snapshot ${snapshot}`);
  }
}

/**
 * Locates only a conventional mapping(address => uint256) balance slot. Every
 * candidate mutation is reverted before the next candidate is considered.
 */
export async function seedStandardErc20Balance(input: {
  rpc: RpcClient;
  token: Address;
  owner: Address;
  amount: bigint;
  maxSlots?: number;
}): Promise<OracleBalanceSeedEvidence> {
  const maxSlots = input.maxSlots ?? DEFAULT_MAX_BALANCE_SLOTS;
  if (!Number.isSafeInteger(maxSlots) || maxSlots <= 0 || maxSlots > 256) {
    throw new RangeError("maxSlots must be an integer from 1 through 256");
  }
  if (input.amount <= 0n || input.amount >= 2n ** 256n) {
    throw new RangeError("Seed amount must be a positive uint256");
  }

  let originalBalance: bigint;
  try {
    originalBalance = await oracleBalanceOf(input.rpc, input.token, input.owner);
  } catch (error) {
    throw new UnsupportedBalanceLayoutError(`balanceOf is unavailable: ${oracleErrorText(error)}`);
  }

  let probesAttempted = 0;
  for (let mappingSlotIndex = 0; mappingSlotIndex < maxSlots; mappingSlotIndex += 1) {
    const storageKey = erc20BalanceStorageKey(input.owner, mappingSlotIndex);
    probesAttempted += 1;
    if (!await probeBalanceValue({ ...input, storageKey, value: PROBE_A })) continue;
    probesAttempted += 1;
    if (!await probeBalanceValue({ ...input, storageKey, value: PROBE_B })) continue;

    const restoredBalance = await oracleBalanceOf(input.rpc, input.token, input.owner);
    if (restoredBalance !== originalBalance) {
      throw new Error("Balance-slot probe did not restore the original account balance");
    }
    const originalStorage = await input.rpc.request<Hex>("eth_getStorageAt", [input.token, storageKey, "latest"]);
    await input.rpc.request<void>("anvil_setStorageAt", [input.token, storageKey, storageWord(input.amount)]);
    const seededBalance = await oracleBalanceOf(input.rpc, input.token, input.owner);
    if (seededBalance !== input.amount) {
      await input.rpc.request<void>("anvil_setStorageAt", [input.token, storageKey, originalStorage]);
      throw new Error(`balanceOf validation failed after seeding slot ${mappingSlotIndex}`);
    }
    return {
      method: "validated_standard_balance_mapping",
      mutationScope: "isolated_anvil_fork",
      maxSlotsProbed: maxSlots,
      probesAttempted,
      mappingSlotIndex,
      storageKey,
      originalBalanceRaw: originalBalance.toString(),
      seededBalanceRaw: seededBalance.toString(),
      validatedByBalanceOf: true,
      caveat: EXIT_TRANSFERABILITY_CAVEAT,
    };
  }

  const restoredBalance = await oracleBalanceOf(input.rpc, input.token, input.owner);
  if (restoredBalance !== originalBalance) {
    throw new Error("Unsupported balance-slot search changed the original account balance");
  }
  throw new UnsupportedBalanceLayoutError(
    `No validated mapping(address => uint256) balance slot found in slots 0-${maxSlots - 1}`,
  );
}

export function exitSaleAccounting(input: {
  tokenBefore: bigint;
  tokenAfter: bigint;
  quoteBefore: bigint;
  quoteAfter: bigint;
}): { tokenSold: bigint; tokenRemaining: bigint; quoteRecovered: bigint } {
  if (input.tokenBefore < 0n || input.tokenAfter < 0n || input.quoteBefore < 0n || input.quoteAfter < 0n) {
    throw new RangeError("Exit balances cannot be negative");
  }
  if (input.tokenAfter > input.tokenBefore) throw new RangeError("Token balance increased during exit sale");
  if (input.quoteAfter < input.quoteBefore) throw new RangeError("Quote balance decreased during exit sale");
  return {
    tokenSold: input.tokenBefore - input.tokenAfter,
    tokenRemaining: input.tokenAfter,
    quoteRecovered: input.quoteAfter - input.quoteBefore,
  };
}

function exitResult(
  input: OracleExitCase,
  status: OracleExitStatus,
  values?: {
    forkBlockNumber?: number;
    deployment?: OracleDeploymentEvidence;
    balanceSeed?: OracleBalanceSeedEvidence;
    tokenBefore?: bigint;
    tokenSold?: bigint;
    tokenRemaining?: bigint;
    expectedWeth?: bigint;
    wethRecovered?: bigint;
    quoteError?: string;
    transactions?: readonly OracleTransactionResult[];
    error?: string;
  },
): OracleExitResult {
  return {
    input,
    status,
    actorAddress: ORACLE_ACTOR,
    forkBlockNumber: values?.forkBlockNumber ?? null,
    deployment: values?.deployment ?? null,
    balanceSeed: values?.balanceSeed ?? null,
    tokenAmountAttemptedRaw: input.tokenAmountRaw,
    tokenBalanceBeforeSellRaw: values?.tokenBefore?.toString() ?? null,
    tokenAmountSoldRaw: values?.tokenSold?.toString() ?? null,
    tokenAmountRemainingRaw: values?.tokenRemaining?.toString() ?? null,
    expectedWethRaw: values?.expectedWeth?.toString() ?? null,
    wethRecoveredRaw: values?.wethRecovered?.toString() ?? null,
    sellOutputVsExpectedBps: values?.expectedWeth === undefined || values.wethRecovered === undefined
      ? null
      : outputRatioBps(values.wethRecovered, values.expectedWeth),
    quoteError: values?.quoteError ?? null,
    transactions: values?.transactions ?? [],
    transferabilityCaveat: EXIT_TRANSFERABILITY_CAVEAT,
    error: values?.error ?? values?.transactions?.find((transaction) => !transaction.succeeded)?.error ?? null,
  };
}

function poolInput(input: OracleExitCase): OraclePoolExecutionInput {
  return {
    ammVersion: input.ammVersion,
    blockNumber: input.exitBlockNumber,
    poolAddress: input.poolAddress,
    tokenAddress: input.tokenAddress,
    quoteAddress: input.quoteAddress,
    ...(input.feeTier === undefined ? {} : { feeTier: input.feeTier }),
  };
}

function validateExitCase(input: OracleExitCase): bigint {
  if (!Number.isSafeInteger(input.entryBlockNumber) || input.entryBlockNumber <= 0) {
    throw new TypeError("entryBlockNumber must be a positive integer");
  }
  if (!Number.isSafeInteger(input.exitBlockNumber) || input.exitBlockNumber <= input.entryBlockNumber) {
    throw new TypeError("exitBlockNumber must be an integer after entryBlockNumber");
  }
  if (!/^\d+$/u.test(input.tokenAmountRaw) || BigInt(input.tokenAmountRaw) <= 0n) {
    throw new TypeError("tokenAmountRaw must be a positive raw-unit integer string");
  }
  if (input.ammVersion === "v3" && (!Number.isSafeInteger(input.feeTier) || (input.feeTier ?? 0) <= 0)) {
    throw new TypeError("feeTier is required for V3 delayed exits");
  }
  return BigInt(input.tokenAmountRaw);
}

/** Replays a token sale on an isolated Anvil fork already pinned to exitBlockNumber. */
export async function runDelayedExit(
  rpc: RpcClient,
  input: OracleExitCase,
  options?: { maxBalanceSlots?: number },
): Promise<OracleExitResult> {
  let tokenAmount: bigint;
  try {
    tokenAmount = validateExitCase(input);
  } catch (error) {
    return exitResult(input, "setup_failed", { error: oracleErrorText(error) });
  }
  if (!supportsLocalQuoteFunding(input.quoteAddress)) {
    return exitResult(input, "unsupported_quote_asset", {
      error: "Delayed exits currently report recovery only against canonical WETH",
    });
  }

  let forkBlockNumber: number;
  try {
    forkBlockNumber = Number.parseInt(await rpc.request<Hex>("eth_blockNumber", []), 16);
  } catch (error) {
    return exitResult(input, "setup_failed", { error: `fork block lookup failed: ${oracleErrorText(error)}` });
  }
  if (forkBlockNumber !== input.exitBlockNumber) {
    return exitResult(input, "setup_failed", {
      forkBlockNumber,
      error: `Fork is at block ${forkBlockNumber}, expected exit block ${input.exitBlockNumber}`,
    });
  }

  const executionInput = poolInput(input);
  let deployment: OracleDeploymentEvidence;
  try {
    deployment = await inspectOracleDeployment(rpc, executionInput);
  } catch (error) {
    return exitResult(input, "setup_failed", { forkBlockNumber, error: oracleErrorText(error) });
  }
  if (deployment.error !== null) {
    return exitResult(input, "invalid_deployment", { forkBlockNumber, deployment, error: deployment.error });
  }

  try {
    await setupOracleActor(rpc);
  } catch (error) {
    return exitResult(input, "setup_failed", {
      forkBlockNumber,
      deployment,
      error: `actor setup failed: ${oracleErrorText(error)}`,
    });
  }

  let balanceSeed: OracleBalanceSeedEvidence;
  try {
    balanceSeed = await seedStandardErc20Balance({
      rpc,
      token: input.tokenAddress,
      owner: ORACLE_ACTOR,
      amount: tokenAmount,
      ...(options?.maxBalanceSlots === undefined ? {} : { maxSlots: options.maxBalanceSlots }),
    });
  } catch (error) {
    const status = error instanceof UnsupportedBalanceLayoutError
      ? "balance_layout_unsupported"
      : "balance_seed_failed";
    return exitResult(input, status, {
      forkBlockNumber,
      deployment,
      error: oracleErrorText(error),
    });
  }

  const transactions: OracleTransactionResult[] = [];
  const router = oracleRouter(executionInput);
  const approve = await sendOracleTransaction({
    rpc,
    stage: "approve_token",
    to: input.tokenAddress,
    data: encodeFunctionData({
      abi: ERC20_APPROVE_ABI,
      functionName: "approve",
      args: [router, ORACLE_MAX_UINT256],
    }),
  });
  transactions.push(approve);
  if (!approve.succeeded) {
    return exitResult(input, "token_approval_failed", { forkBlockNumber, deployment, balanceSeed, transactions });
  }

  let expectedWeth: bigint | undefined;
  let quoteError: string | undefined;
  try {
    expectedWeth = await quoteOracleSwap(rpc, executionInput, "sell", tokenAmount);
  } catch (error) {
    quoteError = oracleErrorText(error);
  }

  try {
    const block = await rpc.request<{ timestamp: Hex }>("eth_getBlockByNumber", ["latest", false]);
    const deadline = BigInt(block.timestamp) + 3_600n;
    const tokenBefore = await oracleBalanceOf(rpc, input.tokenAddress, ORACLE_ACTOR);
    const quoteBefore = await oracleBalanceOf(rpc, input.quoteAddress, ORACLE_ACTOR);
    const sellCall = oracleSwapCall(executionInput, "sell", tokenAmount, deadline);
    const sell = await sendOracleTransaction({ rpc, stage: "sell", to: sellCall.router, data: sellCall.data });
    transactions.push(sell);
    if (!sell.succeeded) {
      return exitResult(input, "sell_reverted", {
        forkBlockNumber,
        deployment,
        balanceSeed,
        tokenBefore,
        ...(expectedWeth === undefined ? {} : { expectedWeth }),
        ...(quoteError === undefined ? {} : { quoteError }),
        transactions,
      });
    }

    const accounting = exitSaleAccounting({
      tokenBefore,
      tokenAfter: await oracleBalanceOf(rpc, input.tokenAddress, ORACLE_ACTOR),
      quoteBefore,
      quoteAfter: await oracleBalanceOf(rpc, input.quoteAddress, ORACLE_ACTOR),
    });
    const values = {
      forkBlockNumber,
      deployment,
      balanceSeed,
      tokenBefore,
      tokenSold: accounting.tokenSold,
      tokenRemaining: accounting.tokenRemaining,
      wethRecovered: accounting.quoteRecovered,
      ...(expectedWeth === undefined ? {} : { expectedWeth }),
      ...(quoteError === undefined ? {} : { quoteError }),
      transactions,
    };
    return accounting.tokenSold > 0n && accounting.quoteRecovered > 0n
      ? exitResult(input, "complete", values)
      : exitResult(input, "zero_sell_output", values);
  } catch (error) {
    return exitResult(input, "setup_failed", {
      forkBlockNumber,
      deployment,
      balanceSeed,
      ...(expectedWeth === undefined ? {} : { expectedWeth }),
      ...(quoteError === undefined ? {} : { quoteError }),
      transactions,
      error: `exit accounting failed: ${oracleErrorText(error)}`,
    });
  }
}
