import { decodeAbiParameters, type Address } from "viem";
import type { AmmLogEvent } from "../engine/events.js";

interface DecodedBase {
  readonly ammVersion: "v2" | "v3";
  readonly eventName: AmmLogEvent["payload"]["eventName"];
  readonly poolAddress: Address;
  readonly blockNumber: number;
  readonly observedAt: number;
}

export type DecodedAmmEvent =
  | (DecodedBase & { readonly ammVersion: "v2"; readonly eventName: "sync"; readonly reserve0: string; readonly reserve1: string })
  | (DecodedBase & { readonly ammVersion: "v2"; readonly eventName: "swap"; readonly amount0In: string; readonly amount1In: string; readonly amount0Out: string; readonly amount1Out: string })
  | (DecodedBase & { readonly ammVersion: "v2"; readonly eventName: "mint" | "burn"; readonly amount0: string; readonly amount1: string })
  | (DecodedBase & { readonly ammVersion: "v3"; readonly eventName: "initialize"; readonly sqrtPriceX96: string; readonly tick: number })
  | (DecodedBase & { readonly ammVersion: "v3"; readonly eventName: "swap"; readonly amount0: string; readonly amount1: string; readonly sqrtPriceX96: string; readonly liquidity: string; readonly tick: number })
  | (DecodedBase & { readonly ammVersion: "v3"; readonly eventName: "mint"; readonly amount: string; readonly amount0: string; readonly amount1: string })
  | (DecodedBase & { readonly ammVersion: "v3"; readonly eventName: "burn"; readonly amount: string; readonly amount0: string; readonly amount1: string });

function base(event: AmmLogEvent): DecodedBase {
  return {
    ammVersion: event.payload.ammVersion,
    eventName: event.payload.eventName,
    poolAddress: event.payload.poolAddress,
    blockNumber: event.payload.blockNumber,
    observedAt: event.observedAt,
  };
}

export function decodeAmmEvent(event: AmmLogEvent): DecodedAmmEvent {
  const { ammVersion, eventName, data } = event.payload;
  if (ammVersion === "v2") {
    if (eventName === "sync") {
      const [reserve0, reserve1] = decodeAbiParameters(
        [{ type: "uint112" }, { type: "uint112" }],
        data,
      );
      return { ...base(event), ammVersion, eventName, reserve0: reserve0.toString(), reserve1: reserve1.toString() };
    }
    if (eventName === "swap") {
      const [amount0In, amount1In, amount0Out, amount1Out] = decodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
        data,
      );
      return {
        ...base(event), ammVersion, eventName,
        amount0In: amount0In.toString(), amount1In: amount1In.toString(),
        amount0Out: amount0Out.toString(), amount1Out: amount1Out.toString(),
      };
    }
    if (eventName === "mint" || eventName === "burn") {
      const [amount0, amount1] = decodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }],
        data,
      );
      return { ...base(event), ammVersion, eventName, amount0: amount0.toString(), amount1: amount1.toString() };
    }
  } else {
    if (eventName === "initialize") {
      const [sqrtPriceX96, tick] = decodeAbiParameters(
        [{ type: "uint160" }, { type: "int24" }],
        data,
      );
      return { ...base(event), ammVersion, eventName, sqrtPriceX96: sqrtPriceX96.toString(), tick };
    }
    if (eventName === "swap") {
      const [amount0, amount1, sqrtPriceX96, liquidity, tick] = decodeAbiParameters(
        [{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }],
        data,
      );
      return {
        ...base(event), ammVersion, eventName,
        amount0: amount0.toString(), amount1: amount1.toString(),
        sqrtPriceX96: sqrtPriceX96.toString(), liquidity: liquidity.toString(), tick,
      };
    }
    if (eventName === "mint") {
      const [, amount, amount0, amount1] = decodeAbiParameters(
        [{ type: "address" }, { type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
        data,
      );
      return { ...base(event), ammVersion, eventName, amount: amount.toString(), amount0: amount0.toString(), amount1: amount1.toString() };
    }
    if (eventName === "burn") {
      const [amount, amount0, amount1] = decodeAbiParameters(
        [{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
        data,
      );
      return { ...base(event), ammVersion, eventName, amount: amount.toString(), amount0: amount0.toString(), amount1: amount1.toString() };
    }
  }
  throw new Error(`Unsupported ${ammVersion} event ${eventName}`);
}
