import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { createGunzip } from "node:zlib";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import type { ResearchDatasetRow } from "../research/audit-dataset.js";
import type { NormalizedAmmPoint } from "../research/types.js";
import type { OracleAmmVersion, OracleCase, OracleManifest } from "./types.js";

type Stratum = "extreme" | "high" | "ordinary" | "loss";

interface SelectedPool {
  readonly version: OracleAmmVersion;
  readonly stratum: Stratum;
  readonly poolAddress: ResearchDatasetRow["pool"]["address"];
  readonly feeBps: number | null;
  readonly entry: NormalizedAmmPoint;
  readonly finalReturn: number;
  readonly maxReturn: number;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function amounts(): string[] {
  const raw = (process.env.ORACLE_WETH_AMOUNTS_RAW ?? "10000000000000000,50000000000000000")
    .split(",")
    .map((value) => value.trim());
  if (raw.length === 0 || raw.some((value) => !/^\d+$/.test(value) || BigInt(value) <= 0n)) {
    throw new Error("ORACLE_WETH_AMOUNTS_RAW must contain positive comma-separated raw amounts");
  }
  return raw;
}

function stratum(finalReturn: number, maxReturn: number): Stratum {
  if (finalReturn <= -0.5) return "loss";
  if (maxReturn >= 1_000_000) return "extreme";
  if (maxReturn >= 1) return "high";
  return "ordinary";
}

function candidate(row: ResearchDatasetRow): SelectedPool | null {
  const lifecycle = row.lifecycle;
  if (lifecycle === null || !lifecycle.horizons.h6.complete) return null;
  if (row.pool.ammVersion === "v3" && row.pool.feeBps === null) return null;
  const finalReturn = lifecycle.horizons.h6.finalReturn;
  const maxReturn = lifecycle.horizons.h6.maxReturn;
  if (finalReturn === null || maxReturn === null || !Number.isFinite(finalReturn) || !Number.isFinite(maxReturn)) return null;
  const entry = row.points.find((point) =>
    point.blockNumber === lifecycle.entryBlock
    && point.observedAt === lifecycle.entryAt
    && point.priceQuoteRaw === lifecycle.entryPriceQuoteRaw,
  );
  if (entry === undefined || entry.quoteAddress.toLowerCase() !== QUOTE_TOKENS.weth.toLowerCase()) return null;
  return {
    version: row.pool.ammVersion,
    stratum: stratum(finalReturn, maxReturn),
    poolAddress: row.pool.address,
    feeBps: row.pool.feeBps,
    entry,
    finalReturn,
    maxReturn,
  };
}

async function streamRows(path: string, consume: (row: ResearchDatasetRow) => void): Promise<void> {
  const input = createReadStream(path);
  const gunzip = createGunzip();
  input.pipe(gunzip);
  const lines = createInterface({ input: gunzip, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line.trim().length > 0) consume(JSON.parse(line) as ResearchDatasetRow);
    }
  } finally {
    lines.close();
    input.destroy();
    gunzip.destroy();
  }
}

function comparison(left: SelectedPool, right: SelectedPool): number {
  if (left.stratum === "extreme") return right.maxReturn - left.maxReturn;
  if (left.stratum === "loss") return left.finalReturn - right.finalReturn;
  return left.poolAddress.localeCompare(right.poolAddress);
}

function retainCandidate(
  values: readonly SelectedPool[],
  candidateValue: SelectedPool,
  limit: number,
): SelectedPool[] {
  const byToken = new Map<string, SelectedPool>();
  for (const value of [...values, candidateValue].sort(comparison)) {
    const token = value.entry.tokenAddress.toLowerCase();
    if (!byToken.has(token)) byToken.set(token, value);
  }
  return [...byToken.values()].sort(comparison).slice(0, limit);
}

export async function selectOracleCases(input: {
  datasetRoot: string;
  outputPath: string;
  samplesPerStratum: number;
  amountsInRaw: readonly string[];
}): Promise<OracleManifest> {
  const selected: SelectedPool[] = [];
  for (const version of ["v2", "v3"] as const) {
    const directory = resolve(input.datasetRoot, version);
    const names = (await readdir(directory)).filter((name) => /^batch-.*\.jsonl\.gz$/.test(name)).sort();
    const byStratum = new Map<Stratum, SelectedPool[]>();
    for (const name of names) {
      await streamRows(resolve(directory, name), (row) => {
        const value = candidate(row);
        if (value === null || value.version !== version) return;
        const values = byStratum.get(value.stratum) ?? [];
        byStratum.set(
          value.stratum,
          retainCandidate(values, value, input.samplesPerStratum),
        );
      });
    }
    for (const name of ["extreme", "high", "ordinary", "loss"] as const) {
      selected.push(...(byStratum.get(name) ?? []));
    }
  }

  const cases: OracleCase[] = selected.flatMap((value) => input.amountsInRaw.map((amountInRaw, amountIndex) => ({
    caseId: `${value.version}-${value.stratum}-${value.poolAddress.slice(2, 10)}-${amountIndex + 1}`,
    ammVersion: value.version,
    blockNumber: value.entry.blockNumber,
    poolAddress: value.poolAddress,
    tokenAddress: value.entry.tokenAddress,
    quoteAddress: value.entry.quoteAddress,
    amountInRaw,
    ...(value.version === "v3" ? { feeTier: Math.round((value.feeBps as number) * 100) } : {}),
    selection: {
      stratum: value.stratum,
      entryAt: value.entry.observedAt,
      h6FinalReturn: value.finalReturn,
      h6MaxReturn: value.maxReturn,
    },
  })));
  if (cases.length === 0) throw new Error("No WETH-quoted complete-horizon oracle candidates were found");
  const manifest: OracleManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: Date.now(),
    cases,
  };
  await writeJsonAtomic(input.outputPath, manifest);
  return manifest;
}

async function main(): Promise<void> {
  const datasetRoot = resolve(process.argv[2] ?? "data/research/dataset");
  const outputPath = resolve(process.argv[3] ?? "data/oracle/cases.json");
  const manifest = await selectOracleCases({
    datasetRoot,
    outputPath,
    samplesPerStratum: positiveInteger(process.env.ORACLE_SAMPLES_PER_STRATUM, 1, "ORACLE_SAMPLES_PER_STRATUM"),
    amountsInRaw: amounts(),
  });
  console.log(JSON.stringify({ outputPath, cases: manifest.cases.length }, null, 2));
}

if (process.argv[1]?.endsWith("/oracle/select-cases.js")) await main();
