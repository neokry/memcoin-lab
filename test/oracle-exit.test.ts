import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, getAddress, type Hex } from "viem";
import {
  EXIT_TRANSFERABILITY_CAVEAT,
  UnsupportedBalanceLayoutError,
  erc20BalanceStorageKey,
  exitSaleAccounting,
  seedStandardErc20Balance,
} from "../src/oracle/exit.js";
import { RpcClient } from "../src/sources/rpc.js";

const TOKEN = getAddress("0x0000000000000000000000000000000000000010");
const OWNER = getAddress("0x0000000000000000000000000000000000000020");

function uint256Result(value: bigint): Hex {
  return encodeAbiParameters([{ type: "uint256" }], [value]);
}

class BalanceSlotRpc extends RpcClient {
  readonly targetStorageKey: Hex;
  readonly snapshots = new Map<Hex, Map<Hex, Hex>>();
  storage = new Map<Hex, Hex>();
  snapshotCount = 0;
  revertCount = 0;

  constructor(mappingSlotIndex: number, originalBalance: bigint) {
    super("http://mock.invalid");
    this.targetStorageKey = erc20BalanceStorageKey(OWNER, mappingSlotIndex);
    this.storage.set(this.targetStorageKey, uint256Result(originalBalance));
  }

  override async request<T>(method: string, params: unknown[]): Promise<T> {
    if (method === "eth_call") {
      return uint256Result(BigInt(this.storage.get(this.targetStorageKey) ?? "0x0")) as T;
    }
    if (method === "evm_snapshot") {
      const id = `0x${(++this.snapshotCount).toString(16)}` as Hex;
      this.snapshots.set(id, new Map(this.storage));
      return id as T;
    }
    if (method === "evm_revert") {
      const [id] = params as [Hex];
      const snapshot = this.snapshots.get(id);
      if (snapshot === undefined) return false as T;
      this.storage = new Map(snapshot);
      this.snapshots.delete(id);
      this.revertCount += 1;
      return true as T;
    }
    if (method === "anvil_setStorageAt") {
      const [, key, value] = params as [typeof TOKEN, Hex, Hex];
      this.storage.set(key, value);
      return undefined as T;
    }
    if (method === "eth_getStorageAt") {
      const [, key] = params as [typeof TOKEN, Hex];
      return (this.storage.get(key) ?? uint256Result(0n)) as T;
    }
    throw new Error(`Unexpected mock RPC method: ${method}`);
  }

  balance(): bigint {
    return BigInt(this.storage.get(this.targetStorageKey) ?? "0x0");
  }
}

test("finds and validates a standard ERC20 balance mapping without leaking probes", async () => {
  const rpc = new BalanceSlotRpc(3, 17n);
  const evidence = await seedStandardErc20Balance({
    rpc,
    token: TOKEN,
    owner: OWNER,
    amount: 999n,
    maxSlots: 8,
  });

  assert.equal(evidence.mappingSlotIndex, 3);
  assert.equal(evidence.originalBalanceRaw, "17");
  assert.equal(evidence.seededBalanceRaw, "999");
  assert.equal(evidence.probesAttempted, 5);
  assert.equal(evidence.validatedByBalanceOf, true);
  assert.equal(evidence.caveat, EXIT_TRANSFERABILITY_CAVEAT);
  assert.equal(rpc.snapshotCount, 5);
  assert.equal(rpc.revertCount, 5);
  assert.equal(rpc.balance(), 999n);
});

test("fails unsupported balance layouts explicitly and restores all probes", async () => {
  const rpc = new BalanceSlotRpc(9, 23n);
  await assert.rejects(
    seedStandardErc20Balance({
      rpc,
      token: TOKEN,
      owner: OWNER,
      amount: 500n,
      maxSlots: 3,
    }),
    UnsupportedBalanceLayoutError,
  );
  assert.equal(rpc.snapshotCount, 3);
  assert.equal(rpc.revertCount, 3);
  assert.equal(rpc.balance(), 23n);
});

test("computes partial-sale balance deltas without treating unspent tokens as sold", () => {
  assert.deepEqual(exitSaleAccounting({
    tokenBefore: 1_000n,
    tokenAfter: 250n,
    quoteBefore: 20n,
    quoteAfter: 620n,
  }), {
    tokenSold: 750n,
    tokenRemaining: 250n,
    quoteRecovered: 600n,
  });
  assert.throws(() => exitSaleAccounting({
    tokenBefore: 100n,
    tokenAfter: 101n,
    quoteBefore: 10n,
    quoteAfter: 11n,
  }), /increased/u);
  assert.throws(() => exitSaleAccounting({
    tokenBefore: 100n,
    tokenAfter: 0n,
    quoteBefore: 10n,
    quoteAfter: 9n,
  }), /decreased/u);
});

test("rejects invalid mapping-slot bounds before touching RPC", async () => {
  const rpc = new BalanceSlotRpc(0, 0n);
  await assert.rejects(seedStandardErc20Balance({
    rpc,
    token: TOKEN,
    owner: OWNER,
    amount: 1n,
    maxSlots: 0,
  }), /maxSlots/u);
  assert.equal(rpc.snapshotCount, 0);
});
