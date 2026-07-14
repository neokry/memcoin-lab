import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { CHAIN_ID } from "../constants.js";
import { RpcClient } from "../sources/rpc.js";

export interface AnvilFork {
  readonly rpc: RpcClient;
  readonly url: string;
  stop(): Promise<void>;
}

async function availablePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Unable to allocate an Anvil port"));
        return;
      }
      server.close((error) => error ? reject(error) : resolvePort(address.port));
    });
  });
}

function sanitizedOutput(value: string): string {
  return value
    .replace(/https?:\/\/[^\s]+/gu, "<rpc-url>")
    .replace(/[A-Za-z0-9_-]{24,}/gu, "<redacted>")
    .trim()
    .slice(-2_000);
}

async function waitForReady(process: ChildProcess, rpc: RpcClient): Promise<void> {
  const startedAt = Date.now();
  let lastError = "Anvil did not respond";
  while (Date.now() - startedAt < 30_000) {
    if (process.exitCode !== null) throw new Error(`Anvil exited before startup with code ${process.exitCode}`);
    try {
      const chainIdHex = await rpc.request<string>("eth_chainId", []);
      const chainId = Number.parseInt(chainIdHex, 16);
      if (chainId !== CHAIN_ID) throw new Error(`Fork chain ID ${chainId} does not match ${CHAIN_ID}`);
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  }
  throw new Error(`Timed out waiting for Anvil: ${lastError}`);
}

export async function startAnvilFork(input: {
  archiveRpcUrl: string;
  blockNumber: number;
  anvilBin?: string;
}): Promise<AnvilFork> {
  const port = await availablePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(input.anvilBin ?? `${process.env.HOME ?? ""}/.foundry/bin/anvil`, [
    "--quiet",
    "--host", "127.0.0.1",
    "--port", String(port),
    "--accounts", "0",
    "--fork-url", input.archiveRpcUrl,
    "--fork-block-number", String(input.blockNumber),
    "--compute-units-per-second", "120",
    "--retries", "5",
    "--timeout", "30000",
  ], { stdio: ["ignore", "pipe", "pipe"] });

  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  const rpc = new RpcClient(url);
  try {
    await waitForReady(child, rpc);
  } catch (error) {
    child.kill("SIGTERM");
    const detail = sanitizedOutput(output);
    throw new Error(`${error instanceof Error ? error.message : String(error)}${detail ? `: ${detail}` : ""}`);
  }

  let stopped = false;
  return {
    rpc,
    url,
    async stop(): Promise<void> {
      if (stopped || child.exitCode !== null) return;
      stopped = true;
      child.kill("SIGTERM");
      await Promise.race([
        new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
        new Promise<void>((resolveTimeout) => setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
          resolveTimeout();
        }, 5_000)),
      ]);
    },
  };
}
