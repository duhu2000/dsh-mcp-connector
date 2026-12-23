import { test } from "node:test";
import assert from "node:assert/strict";
import { createTurnIdleGrant, readLiveTurn } from "../lib/turn-idle-grant.js";

const s = {};
const boundary = (lastTurn, openTurnStartSeq, session = s) => ({ session, lastTurn, openTurnStartSeq });
const move = (grant, type, turn, seq, next, tick, session = s) =>
  grant.observe(session, { type, data: { turn }, seq }, next, tick);

test("sixty minute cycles start at committed turn ends, not at activation or step completion", () => {
  const first = boundary(1, 0);
  const grant = createTurnIdleGrant(first, 60);
  assert.equal(grant.phase, "in-turn");
  assert.equal(grant.deadline, null);
  const endAt = 90 * 60000;
  assert.equal(grant.valid(first, endAt), true);
  assert.equal(move(grant, "step/end", 1, 5, first, endAt), false);
  assert.equal(grant.deadline, null);
  const idle = boundary(1, null);
  move(grant, "turn/end", 1, 6, idle, endAt);
  assert.equal(grant.deadline, endAt + 3600000);
  assert.equal(grant.valid(idle, endAt + 3599999), true);
  const next = boundary(2, 7);
  move(grant, "turn/start", 2, 7, next, endAt + 3599999);
  assert.equal(grant.deadline, null);
  assert.equal(grant.valid(next, endAt + 6000000), true);
  const end2 = boundary(2, null);
  move(grant, "turn/end", 2, 8, end2, endAt + 6000000);
  assert.equal(grant.valid(end2, endAt + 9600000), false);
});

test("out-of-turn activation waits, foreign end does not arm, and a late start does not revive", () => {
  const foreign = {};
  const waiting = boundary(0, null);
  const grant = createTurnIdleGrant(waiting, 1);
  assert.equal(grant.phase, "waiting-for-turn");
  assert.equal(grant.valid(waiting, 900000), true);
  const running = boundary(1, 0);
  move(grant, "turn/start", 1, 0, running, 900000);
  assert.equal(move(grant, "turn/end", 1, 2, boundary(1, null, foreign), 900001, foreign), false);
  assert.equal(grant.deadline, null);
  move(grant, "turn/end", 1, 2, boundary(1, null), 900002);
  const next = boundary(2, 3);
  move(grant, "turn/start", 2, 3, next, 960002);
  assert.equal(grant.valid(next, 960002), false);
});

test("projection mismatch and stale completion fail closed and cannot revive", () => {
  const current = boundary(3, 22);
  const more = createTurnIdleGrant(current, 2);
  assert.equal(more.valid(boundary(3, null), 5), false, "missing end notification");
  assert.equal(more.valid(current, 6), false);
  const grant = createTurnIdleGrant(current, 2);
  move(grant, "turn/end", 2, 20, current, 15);
  assert.equal(grant.valid(current, 16), false);
});

test("turn read rejects stale agent and inherited or unproven open turn", () => {
  const session = { id: "lead", seq: 5, firstLiveSeq: 4, isOwnSeq: (seq) => seq >= 2 };
  const live = { id: "lead", session };
  let seq = 2;
  const agents = { get: () => live, turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: seq }) };
  assert.equal(readLiveTurn(agents, { ...live }), null);
  assert.equal(readLiveTurn(agents, live), null);
  seq = 4;
  assert.deepEqual(readLiveTurn(agents, live), boundary(1, 4, session));
  session.firstLiveSeq = undefined;
  assert.equal(readLiveTurn(agents, live), null);
  seq = null;
  assert.equal(readLiveTurn(agents, live), null);
});
