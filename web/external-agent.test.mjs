import assert from "node:assert/strict";
import test from "node:test";
import {
  externalSessionCost, externalSessionStatus, instructionRefusal, isExternalSession, planReservation, runsExternally,
} from "./src/external-agent.ts";
import { catalogExternalSession as session } from "./src/fixtures/external-session.ts";

test("a session is accepted only with exact costs and known states", () => {
  assert.ok(isExternalSession(session));
  for (const change of [{ modelCostNanoUsd: 1 }, { step: "paused" }, { outcome: "done" }, { capabilities: {} }, { backend: "other" }]) {
    assert.ok(!isExternalSession({ ...session, ...change }), JSON.stringify(change));
  }
});

test("overdue cleanup is shown before the step and the outcome", () => {
  assert.equal(externalSessionStatus(session).label, "Running");
  assert.equal(externalSessionStatus({ ...session, step: "cleaning", outcome: "candidate" }).label, "Cleaning up");
  assert.deepEqual(externalSessionStatus({ ...session, step: "cleaning", cleanupIncomplete: true }),
    { phase: "failed", label: "Cleanup incomplete" });
  assert.equal(externalSessionStatus({ ...session, step: "released", outcome: "lost" }).label, "Connection lost");
});

test("the cost stays an upper bound until both parts are settled", () => {
  assert.equal(planReservation(session), "$6.00");
  assert.equal(externalSessionCost({ ...session, modelCostNanoUsd: null }), "$6.00 reserved");
  assert.equal(externalSessionCost(session), "$1.24 of $6.00");
  assert.equal(externalSessionCost({ ...session, settled: true, sandboxCostNanoUsd: "60000000" }), "$1.30");
});

test("an instruction needs a running agent, a service that accepts it and no earlier one in transit", () => {
  const sent = (state) => [{ requestId: "one", message: "Keep it.", state, createdAtMs: 1 }];
  const unsupported = { followUp: { support: "unsupported", reason: "The service cannot steer." } };
  assert.equal(instructionRefusal(session, sent("steered")), undefined);
  assert.deepEqual(instructionRefusal(session, sent("pending")), { kind: "message_pending" });
  assert.deepEqual(instructionRefusal({ ...session, step: "collecting" }, []), { kind: "not_running" });
  assert.deepEqual(instructionRefusal({ ...session, capabilities: unsupported }, []),
    { kind: "unsupported", reason: "The service cannot steer." });
});

test("a cloud session is matched to its own execution attempt", () => {
  assert.ok(runsExternally([session], `task-one-implementation-${session.id}`));
  assert.ok(!runsExternally([session], `task-one-correctness-${session.id}`));
  assert.ok(!runsExternally(undefined, `task-one-implementation-${session.id}`));
});
