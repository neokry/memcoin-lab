import { getAddress, type Address, type Hex } from "viem";
import { CHAIN_ID, UNISWAP_DEPLOYMENTS } from "../constants.js";

export interface AuditedV3Locker {
  readonly chainId: number;
  readonly address: Address;
  readonly runtimeCodeHash: Hex;
  readonly factoryAddress: Address;
  readonly positionManagerAddress: Address;
  readonly auditThroughBlock: number;
  readonly principalPolicy: "permanent_lock";
  readonly administrativeCaveat: string;
}

// Runtime analysis found no principal-withdrawal, NFT approval/transfer, arbitrary-call,
// proxy, code-creation, or self-destruct path. Fee routing remains owner-controlled.
export const AUDITED_V3_LOCKERS: readonly AuditedV3Locker[] = [{
  chainId: CHAIN_ID,
  address: getAddress("0x7F03effbd7ceB22A3f80Dd468f67eF27826acD85"),
  runtimeCodeHash: "0x1cb00fd9946bc7db326a141b737c2e42262091c00025913c0ab58208381a2f1f",
  factoryAddress: getAddress("0xD9eC2db5f3D1b236843925949fe5bd8a3836FCcB"),
  positionManagerAddress: UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager,
  auditThroughBlock: 8_865_823,
  principalPolicy: "permanent_lock",
  administrativeCaveat: "Position principal is permanently locked; owner controls fee routing and the source is unverified.",
}] as const;

export function auditedPermanentV3Locker(
  controller: Address,
  positionManagerAddress: Address,
  chainId = CHAIN_ID,
): AuditedV3Locker | null {
  const controllerKey = controller.toLowerCase();
  const managerKey = positionManagerAddress.toLowerCase();
  return AUDITED_V3_LOCKERS.find((locker) =>
    locker.chainId === chainId &&
    locker.address.toLowerCase() === controllerKey &&
    locker.positionManagerAddress.toLowerCase() === managerKey) ?? null;
}
