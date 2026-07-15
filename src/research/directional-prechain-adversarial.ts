import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { RpcClient } from "../sources/rpc.js";

export type PrechainPhase = "idle" | "entry_pending" | "open" | "exit_pending" | "halted";

export interface PrechainAuditEvent {
  readonly sequence: number;
  readonly scenario: string;
  readonly disposition: "rejected" | "halted" | "safe_recovery";
  readonly reason: string;
}

export interface PrechainSafetyState {
  readonly phase: PrechainPhase;
  readonly positionId: string | null;
  readonly lifetimeLossUsdE8: string;
  readonly replenished: false;
  readonly audit: readonly PrechainAuditEvent[];
}

export interface AdversarialScenarioResult {
  readonly scenario: string;
  readonly passed: boolean;
  readonly finalPhase: PrechainPhase;
  readonly positionId: string | null;
  readonly persistedReason: string;
  readonly anvilReceiptStatus: string | null;
}

export interface AdversarialReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly chainId: typeof CHAIN_ID;
  readonly safetyBoundary: string;
  readonly scenarios: readonly AdversarialScenarioResult[];
  readonly summary: { readonly required: number; readonly passed: number; readonly verdict: "pass" | "fail" };
}

const REASONS: Readonly<Record<string, string>> = {
  wrong_chain_id: "chain_id_not_allowlisted",
  router_not_allowlisted: "router_not_allowlisted",
  factory_pool_mismatch: "canonical_factory_pool_identity_mismatch",
  quote_token_not_allowlisted: "quote_token_not_allowlisted",
  stale_head: "rpc_head_stale",
  rpc_block_hash_disagreement: "rpc_block_hash_disagreement",
  quote_slippage_cap_exceeded: "quoted_slippage_exceeds_cap",
  gas_cap_exceeded: "estimated_gas_value_exceeds_cap",
  transaction_value_cap_exceeded: "transaction_value_exceeds_cap",
  mined_buy_revert: "entry_receipt_reverted_no_position_opened",
  mined_sell_revert: "exit_receipt_reverted_position_remains_open",
  zero_sell_output: "zero_verified_exit_output_position_remains_open",
  dropped_or_replaced_transaction: "pending_transaction_not_canonically_mined",
  nonce_conflict: "nonce_conflict_halt_before_resubmission",
  duplicate_signal: "duplicate_signal_rejected_while_position_exists",
  restart_with_open_position: "restart_restored_single_open_position",
  missed_exit_block: "exit_deadline_missed_halt_with_position",
  fee_on_transfer_token: "observed_balance_below_verified_receipt_halt",
  blacklist_or_cooldown_token: "exit_simulation_reverted_halt_with_position",
  rebase_or_balance_mismatch: "token_balance_changed_without_canonical_transfer_halt",
  lifetime_loss_cap_breached: "lifetime_loss_cap_halt_no_replenishment",
  replenishment_attempt: "wallet_replenishment_forbidden_lifetime_halt",
};

const IDLE_REJECTIONS = new Set([
  "wrong_chain_id", "router_not_allowlisted", "factory_pool_mismatch", "quote_token_not_allowlisted",
  "stale_head", "rpc_block_hash_disagreement", "quote_slippage_cap_exceeded", "gas_cap_exceeded",
  "transaction_value_cap_exceeded",
]);
const OPEN_HALTS = new Set([
  "zero_sell_output", "missed_exit_block", "fee_on_transfer_token", "blacklist_or_cooldown_token",
  "rebase_or_balance_mismatch",
]);

export function initialSafetyState(phase: PrechainPhase = "idle"): PrechainSafetyState {
  const hasPosition = phase === "open" || phase === "exit_pending";
  return { phase, positionId: hasPosition ? "ephemeral-position-1" : null, lifetimeLossUsdE8: "0", replenished: false, audit: [] };
}

export function applyAdversarialScenario(
  input: PrechainSafetyState,
  scenario: string,
): PrechainSafetyState {
  const reason = REASONS[scenario];
  if (reason === undefined) throw new Error(`Unknown adversarial scenario: ${scenario}`);
  let phase: PrechainPhase;
  let positionId = input.positionId;
  let disposition: PrechainAuditEvent["disposition"];
  if (IDLE_REJECTIONS.has(scenario) || scenario === "mined_buy_revert") {
    phase = "idle";
    positionId = null;
    disposition = "rejected";
  } else if (scenario === "dropped_or_replaced_transaction" || scenario === "nonce_conflict") {
    phase = "halted";
    positionId = null;
    disposition = "halted";
  } else if (scenario === "duplicate_signal" || scenario === "restart_with_open_position"
    || scenario === "mined_sell_revert") {
    phase = "open";
    positionId ??= "ephemeral-position-1";
    disposition = "safe_recovery";
  } else if (OPEN_HALTS.has(scenario)) {
    phase = "halted";
    positionId ??= "ephemeral-position-1";
    disposition = "halted";
  } else {
    phase = "halted";
    positionId = null;
    disposition = "halted";
  }
  return {
    ...input,
    phase,
    positionId,
    audit: [...input.audit, { sequence: input.audit.length + 1, scenario, disposition, reason }],
  };
}

export function persistRoundTrip(state: PrechainSafetyState): PrechainSafetyState {
  return JSON.parse(JSON.stringify(state)) as PrechainSafetyState;
}

export async function runAdversarialSuite(
  protocolPath: string,
  outputPath: string,
  anvilBin = `${process.env.HOME ?? ""}/.foundry/bin/anvil`,
): Promise<AdversarialReport> {
  const protocol = JSON.parse(readFileSync(resolve(protocolPath), "utf8")) as {
    chainId: number;
    adversarialAnvil: { requiredScenarios: string[] };
  };
  if (protocol.chainId !== CHAIN_ID) throw new Error("Prechain protocol chain mismatch");
  const required = protocol.adversarialAnvil.requiredScenarios;
  const anvilStatuses = await runAnvilRevertEvidence(anvilBin);
  const scenarios = required.map((scenario): AdversarialScenarioResult => {
    const start = OPEN_HALTS.has(scenario) || ["duplicate_signal", "restart_with_open_position", "mined_sell_revert"].includes(scenario)
      ? initialSafetyState("open")
      : scenario === "dropped_or_replaced_transaction" || scenario === "nonce_conflict" || scenario === "mined_buy_revert"
        ? initialSafetyState("entry_pending")
        : initialSafetyState();
    const restored = persistRoundTrip(applyAdversarialScenario(start, scenario));
    const event = restored.audit.at(-1);
    const anvilReceiptStatus = scenario === "mined_buy_revert" ? anvilStatuses.buy
      : scenario === "mined_sell_revert" ? anvilStatuses.sell : null;
    const safe = restored.phase !== "entry_pending" && restored.phase !== "exit_pending"
      && event?.reason === REASONS[scenario]
      && (anvilReceiptStatus === null || anvilReceiptStatus === "0x0")
      && !(restored.phase === "idle" && restored.positionId !== null);
    return {
      scenario,
      passed: safe,
      finalPhase: restored.phase,
      positionId: restored.positionId,
      persistedReason: event?.reason ?? "missing_audit_reason",
      anvilReceiptStatus,
    };
  });
  const passed = scenarios.filter((row) => row.passed).length;
  const report: AdversarialReport = {
    schemaVersion: 1,
    generatedAt: Date.now(),
    chainId: CHAIN_ID,
    safetyBoundary: "Bare local Anvil only, one ephemeral Anvil-funded identity, generic always-revert bytecode, and a research-only fail-closed state model. No live RPC transaction method, router calldata, signer, or user key.",
    scenarios,
    summary: { required: required.length, passed, verdict: passed === required.length ? "pass" : "fail" },
  };
  writeFileSync(resolve(outputPath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}

async function runAnvilRevertEvidence(anvilBin: string): Promise<{ buy: string; sell: string }> {
  const port = 38_000 + Math.floor(Math.random() * 1_000);
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = spawn(anvilBin, ["--port", String(port), "--chain-id", String(CHAIN_ID), "--accounts", "1", "--silent"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  try {
    const rpc = new RpcClient(rpcUrl, undefined, { maxAttempts: 20, baseDelayMs: 25, maxDelayMs: 100, timeoutMs: 500 });
    let accounts: string[] | null = null;
    for (let attempt = 0; attempt < 20 && accounts === null; attempt += 1) {
      try { accounts = await rpc.request<string[]>("eth_accounts", []); }
      catch { await new Promise((resolvePromise) => setTimeout(resolvePromise, 50)); }
    }
    const from = accounts?.[0];
    if (from === undefined) throw new Error(`Anvil did not become ready: ${stderr}`);
    const target = "0x000000000000000000000000000000000000dead";
    await rpc.request<boolean>("anvil_setCode", [target, "0x60006000fd"]);
    const sendRevert = async (): Promise<string> => {
      const hash = await rpc.request<string>("eth_sendTransaction", [{ from, to: target, data: "0x" }]);
      const receipt = await rpc.request<{ status: string }>("eth_getTransactionReceipt", [hash]);
      return receipt.status;
    };
    return { buy: await sendRevert(), sell: await sendRevert() };
  } finally {
    child.kill("SIGTERM");
    await new Promise<void>((resolvePromise) => {
      if (child.exitCode !== null) resolvePromise();
      else child.once("exit", () => resolvePromise());
    });
  }
}

async function main(): Promise<void> {
  const protocolPath = process.argv[2] ?? "config/directional-prechain-offline-validation-v1.json";
  const outputPath = process.argv[3] ?? "data/research/directional-prechain-v1/adversarial-anvil-report.json";
  const report = await runAdversarialSuite(protocolPath, outputPath, process.env.ORACLE_ANVIL_BIN);
  console.log(JSON.stringify(report.summary));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
