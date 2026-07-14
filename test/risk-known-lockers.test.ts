import assert from "node:assert/strict";
import test from "node:test";
import { getAddress } from "viem";
import { CHAIN_ID, UNISWAP_DEPLOYMENTS } from "../src/constants.js";
import { auditedPermanentV3Locker } from "../src/risk/known-lockers.js";

const LOCKER = getAddress("0x7F03effbd7ceB22A3f80Dd468f67eF27826acD85");

test("recognizes the audited NOXA locker only for its canonical manager and chain", () => {
  const match = auditedPermanentV3Locker(LOCKER, UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager);
  assert.equal(match?.chainId, CHAIN_ID);
  assert.equal(match?.runtimeCodeHash, "0x1cb00fd9946bc7db326a141b737c2e42262091c00025913c0ab58208381a2f1f");
  assert.equal(match?.principalPolicy, "permanent_lock");

  assert.equal(auditedPermanentV3Locker(LOCKER, getAddress("0x0000000000000000000000000000000000000001")), null);
  assert.equal(auditedPermanentV3Locker(LOCKER, UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager, CHAIN_ID + 1), null);
});

test("does not generalize the audit to an unknown controller", () => {
  assert.equal(
    auditedPermanentV3Locker(getAddress("0x0000000000000000000000000000000000000002"), UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager),
    null,
  );
});
