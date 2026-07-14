import type { InternalEvent } from "./events.js";
import {
  assertPaperSafeAction,
  type Action,
  type Strategy,
} from "./strategy.js";

export interface EngineOptions {
  readonly mode: "live" | "replay";
  readonly onAction?: (action: Action) => void | Promise<void>;
}

export interface EngineResult {
  readonly eventsProcessed: number;
  readonly actionsProduced: number;
}

export class EventEngine {
  readonly #strategies: readonly Strategy[];

  constructor(strategies: readonly Strategy[]) {
    const names = new Set<string>();
    for (const strategy of strategies) {
      if (!strategy.name || names.has(strategy.name)) {
        throw new Error(`Strategy name must be non-empty and unique: ${strategy.name}`);
      }
      names.add(strategy.name);
    }
    this.#strategies = [...strategies];
  }

  async run(
    events: AsyncIterable<InternalEvent> | Iterable<InternalEvent>,
    options: EngineOptions,
  ): Promise<EngineResult> {
    for (const strategy of this.#strategies) {
      await strategy.syncState({ mode: options.mode });
    }

    let eventsProcessed = 0;
    let actionsProduced = 0;
    let previousSequence = -1;

    for await (const event of events) {
      if (!Number.isSafeInteger(event.sequence) || event.sequence <= previousSequence) {
        throw new Error(
          `Event sequence must increase monotonically: ${event.sequence} after ${previousSequence}`,
        );
      }
      previousSequence = event.sequence;

      // Sequential dispatch guarantees deterministic strategy and action order.
      for (const strategy of this.#strategies) {
        const actions = await strategy.processEvent(event, {
          mode: options.mode,
          strategyName: strategy.name,
        });
        for (const action of actions) {
          assertPaperSafeAction(action);
          if (action.strategy !== strategy.name) {
            throw new Error(
              `Action strategy ${action.strategy} does not match ${strategy.name}`,
            );
          }
          if (action.eventSequence !== event.sequence) {
            throw new Error("Action eventSequence does not match its source event");
          }
          await options.onAction?.(action);
          actionsProduced += 1;
        }
      }
      eventsProcessed += 1;
    }

    return { eventsProcessed, actionsProduced };
  }
}
