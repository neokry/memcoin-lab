import assert from "node:assert/strict";
import test from "node:test";
import {
  applyAdversarialScenario,
  initialSafetyState,
  persistRoundTrip,
} from "../src/research/directional-prechain-adversarial.js";

test("prechain safety model rejects unsafe candidate evidence without opening a position", () => {
  for (const scenario of ["wrong_chain_id", "router_not_allowlisted", "stale_head", "gas_cap_exceeded"]) {
    const state = persistRoundTrip(applyAdversarialScenario(initialSafetyState(), scenario));
    assert.equal(state.phase, "idle");
    assert.equal(state.positionId, null);
    assert.equal(state.audit.length, 1);
    assert.match(state.audit[0]!.reason, /.+/u);
  }
});

test("prechain safety model preserves custody state across exit faults and restart", () => {
  for (const scenario of ["mined_sell_revert", "restart_with_open_position", "zero_sell_output", "fee_on_transfer_token"]) {
    const state = persistRoundTrip(applyAdversarialScenario(initialSafetyState("open"), scenario));
    assert.notEqual(state.positionId, null);
    assert.ok(state.phase === "open" || state.phase === "halted");
    assert.equal(state.audit[0]!.scenario, scenario);
  }
});

test("loss and replenishment controls halt without silently resetting the bankroll", () => {
  for (const scenario of ["lifetime_loss_cap_breached", "replenishment_attempt"]) {
    const state = persistRoundTrip(applyAdversarialScenario(initialSafetyState(), scenario));
    assert.equal(state.phase, "halted");
    assert.equal(state.replenished, false);
  }
});
