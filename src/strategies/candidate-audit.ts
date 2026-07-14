import type { Action, Strategy } from "../engine/strategy.js";
import type { InternalEvent } from "../engine/events.js";

export class CandidateAuditStrategy implements Strategy {
  readonly name = "candidate-audit";

  syncState(): void {
    // Stateless by design so live and replay runs produce the same records.
  }

  processEvent(event: InternalEvent): readonly Action[] {
    if (event.type !== "market.snapshot" || !event.payload.eligible) return [];

    return [
      {
        type: "record",
        strategy: this.name,
        eventSequence: event.sequence,
        createdAt: event.observedAt,
        payload: {
          key: `candidate:${event.payload.pairAddress.toLowerCase()}:${event.observedAt}`,
          value: {
            pairAddress: event.payload.pairAddress,
            baseSymbol: event.payload.baseSymbol,
            quoteSymbol: event.payload.quoteSymbol,
            liquidityUsd: event.payload.liquidityUsd,
            fdvLiquidityRatio: event.payload.fdvLiquidityRatio,
            observedAt: event.observedAt,
            status: "market_prefilter_only",
          },
        },
      },
    ];
  }
}
