import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddress, type Address, type Hex } from "viem";
import { loadConfig } from "../config.js";
import { CHAIN_ID } from "../constants.js";
import {
  GuardedLocalAnvilExecutor,
  buildExactApproval,
  buildGuardedSwapCall,
  buildWethDeposit,
  currentForkTimestamp,
  minimumOutputForSlippage,
  type AnvilSmokePolicy,
  type AnvilTransactionEvidence,
} from "../execution/anvil-smoke.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { startAnvilFork } from "../oracle/anvil.js";
import {
  ORACLE_ACTOR,
  inspectOracleDeployment,
  oracleBalanceOf,
  oracleRouter,
  quoteOracleSwap,
  type OraclePoolExecutionInput,
} from "../oracle/roundtrip.js";

interface SmokeConfig {
  readonly chainId: typeof CHAIN_ID;
  readonly acknowledgement: string;
  readonly policy: AnvilSmokePolicy;
  readonly fixture: OraclePoolExecutionInput & {
    readonly caseId: string;
    readonly amountInRaw: string;
  };
  readonly interpretation: string;
}

interface SmokeScenarioResult {
  readonly scenario: string;
  readonly passed: boolean;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly error: string | null;
}

export interface DirectionalAnvilSmokeReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly configPath: string;
  readonly safetyBoundary: string;
  readonly fixtureCaseId: string;
  readonly scenarios: readonly SmokeScenarioResult[];
  readonly transactions: readonly AnvilTransactionEvidence[];
  readonly summary: { readonly required: number; readonly passed: number; readonly verdict: "pass" | "fail" };
  readonly interpretation: string;
}

interface RawSmokeConfig {
  readonly schemaVersion?: number;
  readonly chainId?: number;
  readonly safetyBoundary?: { readonly requiredRunAcknowledgement?: string };
  readonly allowlists?: { readonly routers?: readonly string[]; readonly quoteTokens?: readonly string[] };
  readonly limits?: {
    readonly maximumInputWethRaw?: string;
    readonly maximumTransactionValueWei?: string;
    readonly maximumSlippageBps?: number;
    readonly maximumGasUnits?: string;
    readonly maximumGasPriceWei?: string;
    readonly deadlineSeconds?: number;
  };
  readonly fixture?: {
    readonly caseId?: string;
    readonly blockNumber?: number;
    readonly ammVersion?: string;
    readonly poolAddress?: string;
    readonly tokenAddress?: string;
    readonly quoteAddress?: string;
    readonly amountInRaw?: string;
    readonly feeTier?: number;
  };
  readonly interpretation?: string;
}

function positiveRaw(value: string | undefined, field: string): bigint {
  if (value === undefined || !/^\d+$/u.test(value) || BigInt(value) <= 0n) throw new Error(`${field} must be a positive integer string`);
  return BigInt(value);
}

function address(value: string | undefined, field: string): Address {
  if (value === undefined) throw new Error(`${field} is required`);
  try { return getAddress(value); }
  catch { throw new Error(`${field} must be an address`); }
}

function addresses(values: readonly string[] | undefined, field: string): Address[] {
  if (values === undefined || values.length === 0) throw new Error(`${field} must not be empty`);
  return values.map((value, index) => address(value, `${field}[${index}]`));
}

export function loadDirectionalAnvilSmokeConfig(path: string): SmokeConfig {
  const raw = JSON.parse(readFileSync(resolve(path), "utf8")) as RawSmokeConfig;
  if (raw.schemaVersion !== 1 || raw.chainId !== CHAIN_ID) throw new Error("Anvil smoke config schema or chain mismatch");
  const fixture = raw.fixture;
  if (fixture?.caseId === undefined || fixture.caseId.length === 0) throw new Error("Anvil smoke fixture caseId is required");
  if (!Number.isSafeInteger(fixture.blockNumber) || (fixture.blockNumber ?? 0) <= 0) throw new Error("Anvil smoke fixture block is invalid");
  if (fixture.ammVersion !== "v2" && fixture.ammVersion !== "v3") throw new Error("Anvil smoke fixture AMM version is invalid");
  if (fixture.ammVersion === "v3" && (!Number.isSafeInteger(fixture.feeTier) || (fixture.feeTier ?? 0) <= 0)) {
    throw new Error("Anvil smoke V3 fixture fee tier is invalid");
  }
  const limits = raw.limits;
  if (!Number.isSafeInteger(limits?.maximumSlippageBps) || (limits?.maximumSlippageBps ?? -1) < 0) throw new Error("Anvil smoke slippage cap is invalid");
  if (!Number.isSafeInteger(limits?.deadlineSeconds) || (limits?.deadlineSeconds ?? 0) <= 0) throw new Error("Anvil smoke deadline is invalid");
  const maximumSlippageBps = limits?.maximumSlippageBps as number;
  const deadlineSeconds = limits?.deadlineSeconds as number;
  const amountIn = positiveRaw(fixture.amountInRaw, "fixture.amountInRaw");
  const maximumInput = positiveRaw(limits?.maximumInputWethRaw, "limits.maximumInputWethRaw");
  if (amountIn > maximumInput) throw new Error("Anvil smoke fixture input exceeds its frozen cap");
  return {
    chainId: CHAIN_ID,
    acknowledgement: raw.safetyBoundary?.requiredRunAcknowledgement ?? "",
    policy: {
      chainId: CHAIN_ID,
      allowedRouters: addresses(raw.allowlists?.routers, "allowlists.routers"),
      allowedQuoteTokens: addresses(raw.allowlists?.quoteTokens, "allowlists.quoteTokens"),
      maximumInputWethRaw: maximumInput,
      maximumTransactionValueWei: positiveRaw(limits?.maximumTransactionValueWei, "limits.maximumTransactionValueWei"),
      maximumSlippageBps,
      maximumGasUnits: positiveRaw(limits?.maximumGasUnits, "limits.maximumGasUnits"),
      maximumGasPriceWei: positiveRaw(limits?.maximumGasPriceWei, "limits.maximumGasPriceWei"),
      deadlineSeconds,
    },
    fixture: {
      caseId: fixture.caseId,
      blockNumber: fixture.blockNumber as number,
      ammVersion: fixture.ammVersion,
      poolAddress: address(fixture.poolAddress, "fixture.poolAddress"),
      tokenAddress: address(fixture.tokenAddress, "fixture.tokenAddress"),
      quoteAddress: address(fixture.quoteAddress, "fixture.quoteAddress"),
      amountInRaw: amountIn.toString(),
      ...(fixture.feeTier === undefined ? {} : { feeTier: fixture.feeTier }),
    },
    interpretation: raw.interpretation ?? "Local Anvil mechanics only; no live or profitability claim.",
  };
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/https?:\/\/[^\s]+/gu, "<rpc-url>").slice(0, 2_000);
}

async function requireSuccessful(
  executor: GuardedLocalAnvilExecutor,
  transactions: AnvilTransactionEvidence[],
  input: Parameters<GuardedLocalAnvilExecutor["prepare"]>[0],
): Promise<AnvilTransactionEvidence> {
  const prepared = await executor.prepare(input);
  const evidence = await executor.submit(prepared);
  transactions.push(evidence);
  if (!evidence.succeeded) throw new Error(`${input.stage} failed: ${evidence.error ?? "unknown local receipt failure"}`);
  return evidence;
}

export async function runDirectionalAnvilExecutionSmoke(input: {
  readonly configPath: string;
  readonly outputPath: string;
  readonly archiveRpcUrl: string;
  readonly acknowledgement: string;
  readonly anvilBin?: string;
}): Promise<DirectionalAnvilSmokeReport> {
  const config = loadDirectionalAnvilSmokeConfig(input.configPath);
  if (input.acknowledgement !== config.acknowledgement || config.acknowledgement.length < 16) {
    throw new Error("Explicit local-Anvil-only run acknowledgement is missing or incorrect");
  }
  const scenarios: SmokeScenarioResult[] = [];
  const transactions: AnvilTransactionEvidence[] = [];
  const fork = await startAnvilFork({
    archiveRpcUrl: input.archiveRpcUrl,
    blockNumber: config.fixture.blockNumber,
    ...(input.anvilBin === undefined ? {} : { anvilBin: input.anvilBin }),
  });
  try {
    const pool: OraclePoolExecutionInput = config.fixture;
    const deployment = await inspectOracleDeployment(fork.rpc, pool);
    if (deployment.error !== null || !deployment.poolMatchesFactory) throw new Error(deployment.error ?? "Canonical factory pool check failed");
    const executor = new GuardedLocalAnvilExecutor({ rpc: fork.rpc, url: fork.url, policy: config.policy, pool });
    await executor.initialize(config.fixture.blockNumber);
    const amountIn = BigInt(config.fixture.amountInRaw);
    const router = oracleRouter(pool);

    const quoteBeforeFunding = await oracleBalanceOf(fork.rpc, pool.quoteAddress, ORACLE_ACTOR);
    await requireSuccessful(executor, transactions, {
      stage: "fund_quote", to: pool.quoteAddress, data: buildWethDeposit(), value: amountIn,
    });
    const quoteAfterFunding = await oracleBalanceOf(fork.rpc, pool.quoteAddress, ORACLE_ACTOR);
    if (quoteAfterFunding - quoteBeforeFunding !== amountIn) throw new Error("WETH funding balance delta is not exact");
    await requireSuccessful(executor, transactions, {
      stage: "approve_quote", to: pool.quoteAddress, data: buildExactApproval(router, amountIn),
    });

    const quotedBuy = await quoteOracleSwap(fork.rpc, pool, "buy", amountIn);
    const minimumBuy = minimumOutputForSlippage(quotedBuy, config.policy.maximumSlippageBps, config.policy.maximumSlippageBps);
    const deadline = await currentForkTimestamp(fork.rpc) + BigInt(config.policy.deadlineSeconds);
    const quoteBeforeBuy = await oracleBalanceOf(fork.rpc, pool.quoteAddress, ORACLE_ACTOR);
    const tokenBeforeBuy = await oracleBalanceOf(fork.rpc, pool.tokenAddress, ORACLE_ACTOR);
    const buyCall = buildGuardedSwapCall({ pool, direction: "buy", amountIn, amountOutMinimum: minimumBuy, deadline });
    await requireSuccessful(executor, transactions, { stage: "buy", to: buyCall.router, data: buyCall.data });
    const quoteAfterBuy = await oracleBalanceOf(fork.rpc, pool.quoteAddress, ORACLE_ACTOR);
    const tokenAfterBuy = await oracleBalanceOf(fork.rpc, pool.tokenAddress, ORACLE_ACTOR);
    const quoteSpent = quoteBeforeBuy - quoteAfterBuy;
    const tokenReceived = tokenAfterBuy - tokenBeforeBuy;
    if (quoteSpent <= 0n || quoteSpent > amountIn) throw new Error("Buy quote balance delta is invalid");
    if (tokenReceived < minimumBuy) throw new Error("Buy output is below the encoded minimum");

    await requireSuccessful(executor, transactions, {
      stage: "approve_token", to: pool.tokenAddress, data: buildExactApproval(router, tokenReceived),
    });
    const quotedSell = await quoteOracleSwap(fork.rpc, pool, "sell", tokenReceived);
    const minimumSell = minimumOutputForSlippage(quotedSell, config.policy.maximumSlippageBps, config.policy.maximumSlippageBps);
    const quoteBeforeSell = await oracleBalanceOf(fork.rpc, pool.quoteAddress, ORACLE_ACTOR);
    const sellCall = buildGuardedSwapCall({ pool, direction: "sell", amountIn: tokenReceived, amountOutMinimum: minimumSell, deadline });
    await requireSuccessful(executor, transactions, { stage: "sell", to: sellCall.router, data: sellCall.data });
    const quoteAfterSell = await oracleBalanceOf(fork.rpc, pool.quoteAddress, ORACLE_ACTOR);
    const tokenAfterSell = await oracleBalanceOf(fork.rpc, pool.tokenAddress, ORACLE_ACTOR);
    const sellProceeds = quoteAfterSell - quoteBeforeSell;
    if (sellProceeds < minimumSell) throw new Error("Sell output is below the encoded minimum");
    if (tokenAfterSell !== tokenBeforeBuy) throw new Error("Token inventory did not return to its pre-entry balance");
    scenarios.push({
      scenario: "happy_path_exact_router_buy_and_sell",
      passed: true,
      evidence: {
        forkUrl: "http://127.0.0.1:<ephemeral>",
        forkBlock: config.fixture.blockNumber,
        router,
        amountInRaw: amountIn.toString(),
        quotedBuyRaw: quotedBuy.toString(),
        minimumBuyRaw: minimumBuy.toString(),
        tokenReceivedRaw: tokenReceived.toString(),
        quotedSellRaw: quotedSell.toString(),
        minimumSellRaw: minimumSell.toString(),
        sellProceedsRaw: sellProceeds.toString(),
        finalQuoteBalanceRaw: quoteAfterSell.toString(),
      },
      error: null,
    });

    const snapshot = await executor.snapshot();
    try {
      const probeAmount = quoteAfterSell / 10n;
      if (probeAmount <= 0n) throw new Error("No WETH remains for mined-revert evidence");
      await requireSuccessful(executor, transactions, {
        stage: "approve_quote", to: pool.quoteAddress, data: buildExactApproval(router, probeAmount),
      });
      const probeQuote = await quoteOracleSwap(fork.rpc, pool, "buy", probeAmount);
      const probeMinimum = minimumOutputForSlippage(probeQuote, config.policy.maximumSlippageBps, config.policy.maximumSlippageBps);
      const probeCall = buildGuardedSwapCall({ pool, direction: "buy", amountIn: probeAmount, amountOutMinimum: probeMinimum, deadline });
      const prepared = await executor.prepare({ stage: "mined_revert_probe", to: probeCall.router, data: probeCall.data });
      const quoteBeforeProbe = await oracleBalanceOf(fork.rpc, pool.quoteAddress, ORACLE_ACTOR);
      const tokenBeforeProbe = await oracleBalanceOf(fork.rpc, pool.tokenAddress, ORACLE_ACTOR);
      await executor.replaceRouterCodeForRevertEvidence();
      const reverted = await executor.submit(prepared);
      transactions.push(reverted);
      const quoteAfterProbe = await oracleBalanceOf(fork.rpc, pool.quoteAddress, ORACLE_ACTOR);
      const tokenAfterProbe = await oracleBalanceOf(fork.rpc, pool.tokenAddress, ORACLE_ACTOR);
      if (!reverted.submitted || reverted.succeeded || reverted.error !== "transaction reverted") throw new Error("Mined router revert was not represented as a failed receipt");
      if (quoteAfterProbe !== quoteBeforeProbe || tokenAfterProbe !== tokenBeforeProbe) throw new Error("Reverted router call changed local balances");
      scenarios.push({
        scenario: "mined_router_revert_preserves_fail_closed_result",
        passed: true,
        evidence: { receiptStatus: "reverted", quoteBalanceUnchanged: true, tokenBalanceUnchanged: true },
        error: null,
      });
    } finally {
      await executor.revert(snapshot);
    }

    const passed = scenarios.filter((scenario) => scenario.passed).length;
    const report: DirectionalAnvilSmokeReport = {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: Date.now(),
      configPath: input.configPath,
      safetyBoundary: "Pinned isolated Anvil fork and fixed impersonated disposable identity only; no private key or live-chain transaction endpoint.",
      fixtureCaseId: config.fixture.caseId,
      scenarios,
      transactions,
      summary: { required: scenarios.length, passed, verdict: passed === scenarios.length ? "pass" : "fail" },
      interpretation: config.interpretation,
    };
    writeJsonAtomic(input.outputPath, report);
    return report;
  } catch (error) {
    scenarios.push({ scenario: "happy_path_exact_router_buy_and_sell", passed: false, evidence: {}, error: safeError(error) });
    const passed = scenarios.filter((scenario) => scenario.passed).length;
    const report: DirectionalAnvilSmokeReport = {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: Date.now(),
      configPath: input.configPath,
      safetyBoundary: "Pinned isolated Anvil fork and fixed impersonated disposable identity only; no private key or live-chain transaction endpoint.",
      fixtureCaseId: config.fixture.caseId,
      scenarios,
      transactions,
      summary: { required: scenarios.length, passed, verdict: "fail" },
      interpretation: config.interpretation,
    };
    writeJsonAtomic(input.outputPath, report);
    return report;
  } finally {
    await fork.stop();
  }
}

async function main(): Promise<void> {
  const configPath = resolve(process.argv[2] ?? "config/directional-anvil-execution-smoke-v1.json");
  const outputPath = resolve(process.argv[3] ?? "data/research/directional-anvil-execution-smoke-v1/report.json");
  const config = loadConfig();
  if (config.archiveRpcUrl === null) throw new Error("ALCHEMY_API_KEY is required as the read-only Anvil fork source");
  const report = await runDirectionalAnvilExecutionSmoke({
    configPath,
    outputPath,
    archiveRpcUrl: config.archiveRpcUrl,
    acknowledgement: process.env.DIRECTIONAL_ANVIL_SMOKE_ACK ?? "",
    ...(process.env.ORACLE_ANVIL_BIN === undefined ? {} : { anvilBin: process.env.ORACLE_ANVIL_BIN }),
  });
  console.log(JSON.stringify({ outputPath, summary: report.summary }, null, 2));
  if (report.summary.verdict !== "pass") process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
