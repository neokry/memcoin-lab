import type { Address } from "viem";
import type { InternalEvent } from "./events.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

interface ActionEnvelope<TType extends string, TPayload> {
  readonly type: TType;
  readonly strategy: string;
  readonly eventSequence: number;
  readonly createdAt: number;
  readonly payload: TPayload;
}

export interface PaperTradeIntent {
  readonly pairAddress: Address;
  readonly side: "buy" | "sell";
  readonly notionalUsd: number;
  readonly reason: string;
  readonly maxPriceImpactBps?: number;
}

export interface AlertIntent {
  readonly severity: "info" | "warning" | "critical";
  readonly message: string;
  readonly details?: JsonValue;
}

export interface RecordIntent {
  readonly key: string;
  readonly value: JsonValue;
}

// Actions are inert, serializable data. Execution and signing capabilities are
// deliberately absent from this boundary.
export type Action =
  | ActionEnvelope<"paper.trade", Readonly<PaperTradeIntent>>
  | ActionEnvelope<"alert", Readonly<AlertIntent>>
  | ActionEnvelope<"record", Readonly<RecordIntent>>;

export interface StrategySyncContext {
  readonly mode: "live" | "replay";
}

export interface StrategyEventContext extends StrategySyncContext {
  readonly strategyName: string;
}

export interface Strategy {
  readonly name: string;
  syncState(context: StrategySyncContext): void | Promise<void>;
  processEvent(
    event: InternalEvent,
    context: StrategyEventContext,
  ): readonly Action[] | Promise<readonly Action[]>;
}

export function assertPaperSafeAction(action: Action): void {
  const visit = (value: unknown, path: string): void => {
    if (typeof value === "function" || typeof value === "symbol") {
      throw new TypeError(`Action contains non-serializable value at ${path}`);
    }
    if (typeof value === "bigint" || value === undefined) {
      throw new TypeError(`Action contains non-JSON value at ${path}`);
    }
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (/private.?key|signer|signtransaction/i.test(key)) {
        throw new TypeError(`Action contains forbidden capability at ${path}.${key}`);
      }
      visit(item, `${path}.${key}`);
    }
  };

  visit(action, "action");
}
