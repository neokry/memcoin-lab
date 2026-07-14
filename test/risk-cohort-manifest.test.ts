import assert from "node:assert/strict";
import test from "node:test";
import { getAddress, type Address, type Hex } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import type { OracleCase, OracleCaseResult, OracleReport } from "../src/oracle/types.js";
import {
  buildCohortRiskArtifacts,
  parseContractCreationResponse,
  parseRpcContractCreationProof,
  type ContractCreation,
} from "../src/risk/generate-cohort-manifest.js";
import { assessRiskCase } from "../src/risk/report.js";

const address = (suffix: string): Address => `0x${suffix.padStart(40, "0")}` as Address;
const hash = (suffix: string): Hex => `0x${suffix.padStart(64, "0")}` as Hex;

function candidate(caseId: string, ammVersion: "v2" | "v3", blockNumber: number): OracleCase {
  return {
    caseId,
    ammVersion,
    blockNumber,
    poolAddress: address(`${caseId === "a" ? "1" : "2"}1`),
    tokenAddress: address("99"),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "1",
    ...(ammVersion === "v3" ? { feeTier: 10_000 } : {}),
  };
}

function report(cases: readonly OracleCase[]): OracleReport {
  const results = cases.map((input): OracleCaseResult => ({
    input,
    status: "complete",
    actorAddress: address("a11c"),
    amountInRaw: input.amountInRaw,
    quoteSpentRaw: input.amountInRaw,
    entryFillBps: 10_000,
    expectedBuyAmountRaw: "1",
    tokenReceivedRaw: "1",
    buyOutputVsExpectedBps: 10_000,
    expectedSellAmountRaw: "1",
    sellProceedsRaw: "1",
    sellOutputVsExpectedBps: 10_000,
    quoteRecoveredRaw: "1",
    roundTripReturnBps: 10_000,
    roundTripLossBps: 0,
    transactions: [],
    error: null,
  }));
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1,
    sourceManifestSha256: manifestCasesSha256(cases),
    methodology: "test",
    results,
    summary: {} as OracleReport["summary"],
  };
}

function creation(contractAddress: Address, contractCreator: Address, blockNumber: number, factory: Address | null): ContractCreation {
  return { contractAddress, contractCreator, contractFactory: factory, transactionHash: hash("1"), blockNumber, timestamp: 10 };
}

test("parses Blockscout creation rows and normalizes provenance", () => {
  const parsed = parseContractCreationResponse({
    status: "1",
    message: "OK",
    result: [{
      contractAddress: address("aa").toLowerCase(),
      contractCreator: address("bb").toLowerCase(),
      contractFactory: "",
      txHash: hash("cc").toUpperCase().replace("0X", "0x"),
      blockNumber: "12",
      timestamp: "34",
      creationBytecode: "0xdeadbeef",
    }],
  });
  assert.deepEqual(parsed, [{
    contractAddress: getAddress(address("aa")),
    contractCreator: getAddress(address("bb")),
    contractFactory: null,
    transactionHash: hash("cc"),
    blockNumber: 12,
    timestamp: 34,
  }]);
});

function word(value: Address): Hex {
  return `0x${value.slice(2).padStart(64, "0")}` as Hex;
}

function rpcCreationProof(): Record<string, unknown> {
  const contract = address("aa");
  const creator = address("bb");
  const factory = address("cc");
  const transaction = hash("dd");
  const blockHash = hash("ee");
  const previousBlockHash = hash("ed");
  const base = {
    address: contract,
    blockNumber: "0xc",
    blockHash,
    transactionHash: transaction,
  };
  const ownership = {
    ...base,
    logIndex: "0x1",
    topics: [
      "0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0",
      hash("0"),
      word(factory),
    ],
    data: "0x",
  };
  const mint = {
    ...base,
    logIndex: "0x2",
    topics: [
      "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
      hash("0"),
      word(factory),
    ],
    data: word(address("1")),
  };
  const factoryLog = {
    ...base,
    address: factory,
    logIndex: "0x3",
    topics: ["0x504e7f360b2e5fe33cbaaae4c593bc55305328341bf79009e43e0e3b7f699603"],
    data: `0x${"0".repeat(64)}${word(creator).slice(2)}${"0".repeat(64)}${word(contract).slice(2)}`,
  };
  return {
    requestedAddress: contract,
    lastAbsentBlock: 11,
    firstCodeBlock: 12,
    chainIdResponse: { jsonrpc: "2.0", id: 0, result: "0x1237" },
    previousBlockResponse: { jsonrpc: "2.0", id: 1, result: {
      number: "0xb",
      hash: previousBlockHash,
    } },
    previousCodeResponse: { jsonrpc: "2.0", id: 1, result: "0x" },
    creationCodeResponse: { jsonrpc: "2.0", id: 2,
      result: `0x363d3d373d3d3d363d73${address("123").slice(2)}5af43d82803e903d91602b57fd5bf3` },
    logsResponse: { jsonrpc: "2.0", id: 3, result: [ownership, mint] },
    transactionResponse: { jsonrpc: "2.0", id: 4, result: {
      hash: transaction,
      from: creator,
      to: factory,
      blockNumber: "0xc",
      blockHash,
    } },
    receiptResponse: { jsonrpc: "2.0", id: 5, result: {
      transactionHash: transaction,
      from: creator,
      to: factory,
      blockNumber: "0xc",
      blockHash,
      status: "0x1",
      logs: [ownership, mint, factoryLog],
    } },
    blockResponse: { jsonrpc: "2.0", id: 6, result: {
      number: "0xc",
      hash: blockHash,
      parentHash: previousBlockHash,
      timestamp: "0x22",
      transactions: [transaction],
    } },
  };
}

test("parses an adjacent-state RPC proof for an internally created launchpad clone", () => {
  assert.deepEqual(parseRpcContractCreationProof(rpcCreationProof()), {
    contractAddress: getAddress(address("aa")),
    contractCreator: getAddress(address("bb")),
    contractFactory: getAddress(address("cc")),
    transactionHash: hash("dd"),
    blockNumber: 12,
    timestamp: 34,
  });
});

test("rejects RPC creation evidence without exact code birth or factory linkage", () => {
  const nonAdjacent = rpcCreationProof();
  nonAdjacent.lastAbsentBlock = 10;
  assert.throws(() => parseRpcContractCreationProof(nonAdjacent), /blocks must be adjacent/u);

  const noFactoryLink = rpcCreationProof();
  const receipt = (noFactoryLink.receiptResponse as { result: { logs: unknown[] } }).result;
  receipt.logs = receipt.logs.slice(0, 2);
  assert.throws(() => parseRpcContractCreationProof(noFactoryLink), /launchpad-clone initialization/u);
});

test("vetoes unsupported creation provenance without reading indexed risk state", () => {
  const never = (): never => { throw new Error("risk state must not be read"); };
  const assessment = assessRiskCase({ getSubject: never, getReplay: never }, {
    caseId: "unsupported",
    ammVersion: "v2",
    tokenAddress: address("aa"),
    tokenCreationBlock: 0,
    poolAddress: address("bb"),
    poolCreationBlock: 0,
    decisionBlock: 12,
    creatorAddresses: [],
    unsupportedCreationRoles: ["token"],
  }, {
    maxHolderTop1Bps: 2_000n,
    maxHolderTop5Bps: 5_000n,
    minV2BurnedLpBps: 8_000n,
    maxV2CreatorLinkedLpBps: 1_000n,
  });
  assert.equal(assessment.holders.status, "unknown");
  assert.equal(assessment.liquidity.status, "unknown");
  assert.match(assessment.holders.reasons[0]!, /Unsupported creation provenance/u);
});

test("builds decision-time risk cases, keeps only token creator linkage, and merges repeated token coverage", () => {
  const cases = [candidate("a", "v2", 20), candidate("b", "v3", 30)];
  const creator = address("c1");
  const factory = address("fa");
  const creations = new Map<string, ContractCreation>([
    [cases[0]!.tokenAddress.toLowerCase(), creation(cases[0]!.tokenAddress, creator, 10, factory)],
    [cases[0]!.poolAddress.toLowerCase(), creation(cases[0]!.poolAddress, address("c2"), 12, factory)],
    [cases[1]!.poolAddress.toLowerCase(), creation(cases[1]!.poolAddress, address("c3"), 13, factory)],
    ["0x73991a25c818bf1f1128deaab1492d45638de0d3", creation(
      "0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3",
      address("c4"),
      1,
      null,
    )],
  ]);
  const artifacts = buildCohortRiskArtifacts({ manifestCases: cases, entryReport: report(cases), creationByAddress: creations });
  assert.equal(artifacts.assessmentManifest.cases.length, 2);
  assert.deepEqual(artifacts.assessmentManifest.cases.map((value) => value.creatorAddresses), [[creator], [creator]]);
  assert.equal(artifacts.riskManifest.subjects.length, 4);
  const token = artifacts.riskManifest.subjects.find((subject) => subject.kind === "token_transfer");
  assert.deepEqual(token, { kind: "token_transfer", address: cases[0]!.tokenAddress, fromBlock: 10, throughBlock: 30 });
  assert.ok(!artifacts.assessmentManifest.cases.flatMap((value) => value.creatorAddresses).includes(factory));
});

test("rejects report drift and creation evidence from after the decision", () => {
  const cases = [candidate("a", "v2", 20)];
  const creations = new Map<string, ContractCreation>([
    [cases[0]!.tokenAddress.toLowerCase(), creation(cases[0]!.tokenAddress, address("c1"), 21, null)],
    [cases[0]!.poolAddress.toLowerCase(), creation(cases[0]!.poolAddress, address("c2"), 12, null)],
  ]);
  assert.throws(() => buildCohortRiskArtifacts({ manifestCases: cases, entryReport: report(cases), creationByAddress: creations }), /created after decision/u);
  assert.throws(() => buildCohortRiskArtifacts({
    manifestCases: cases,
    entryReport: { ...report(cases), sourceManifestSha256: "wrong" },
    creationByAddress: creations,
  }), /does not match/u);
});

test("keeps unresolved entry executions in the decision-time risk denominator", () => {
  const cases = [candidate("a", "v2", 20), candidate("b", "v2", 30)];
  const entryReport = report(cases);
  const failed = {
    ...entryReport.results[1]!,
    status: "setup_failed" as const,
    tokenReceivedRaw: null,
    error: "historical quote timed out",
  };
  const creations = new Map<string, ContractCreation>([
    [cases[0]!.tokenAddress.toLowerCase(), creation(cases[0]!.tokenAddress, address("c1"), 10, null)],
    [cases[0]!.poolAddress.toLowerCase(), creation(cases[0]!.poolAddress, address("c2"), 12, null)],
    [cases[1]!.tokenAddress.toLowerCase(), creation(cases[1]!.tokenAddress, address("c3"), 20, null)],
    [cases[1]!.poolAddress.toLowerCase(), creation(cases[1]!.poolAddress, address("c4"), 22, null)],
  ]);
  const artifacts = buildCohortRiskArtifacts({
    manifestCases: cases,
    entryReport: { ...entryReport, results: [entryReport.results[0]!, failed] },
    creationByAddress: creations,
  });
  assert.deepEqual(artifacts.assessmentManifest.cases.map((value) => value.caseId), ["a", "b"]);
});
