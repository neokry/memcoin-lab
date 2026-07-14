import type { VerifiedConfirmatoryFreeze } from "./confirmatory-freeze.js";

export function confirmatoryEvidenceReadyAt(freeze: VerifiedConfirmatoryFreeze): number {
  const readyAt = freeze.protocol.testWindow.end +
    freeze.protocol.horizonMs + freeze.protocol.maxExitSchedulingDelayMs;
  if (!Number.isSafeInteger(readyAt)) throw new RangeError("Confirmatory evidence-ready time exceeds the safe integer range");
  return readyAt;
}

export function assertConfirmatoryEvidenceReady(
  freeze: VerifiedConfirmatoryFreeze,
  now = Date.now(),
): number {
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError("now must be a nonnegative safe integer");
  const readyAt = confirmatoryEvidenceReadyAt(freeze);
  if (now < readyAt) {
    throw new Error(`Confirmatory performance evidence is embargoed until ${readyAt}; now is ${now}`);
  }
  return readyAt;
}
