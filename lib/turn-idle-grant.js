/** Conversation-scoped timing only. Never controls the MCP connection/process. */
export const MAX_TURN_IDLE_MINUTES = Math.floor((2 ** 31 - 2) / 60_000);

export function readLiveTurn(agents, agent) {
  try {
    const session = agent?.session;
    if (!session || typeof agent.id !== "string" || !agent.id || session.id !== agent.id
        || agents?.get(agent.id) !== agent || typeof session.isOwnSeq !== "function"
        || !Number.isSafeInteger(session.firstLiveSeq) || session.firstLiveSeq < 0
        || !Number.isSafeInteger(session.seq) || session.seq < session.firstLiveSeq) return null;
    const { lastTurn, openTurnStartSeq } = agents.turnBoundaryOf(session);
    if (!Number.isSafeInteger(lastTurn) || lastTurn < 0) return null;
    if (openTurnStartSeq !== null && (!Number.isSafeInteger(openTurnStartSeq)
        || lastTurn < 1 || !session.isOwnSeq(openTurnStartSeq)
        || openTurnStartSeq < session.firstLiveSeq || openTurnStartSeq >= session.seq)) return null;
    return { session, lastTurn, openTurnStartSeq };
  } catch { return null; }
}

function sameTurn(a, b) {
  return Boolean(b && a.session === b.session && a.lastTurn === b.lastTurn
    && a.openTurnStartSeq === b.openTurnStartSeq);
}

export function createTurnIdleGrant(initial, idleMinutes) {
  if (!initial || typeof idleMinutes !== "number" || !Number.isFinite(idleMinutes)
      || idleMinutes <= 0 || idleMinutes > MAX_TURN_IDLE_MINUTES) {
    throw new RangeError("invalid turn-idle grant");
  }
  const idleMs = idleMinutes * 60_000;
  let current = initial;
  let stopped = false;
  let deadline = null;
  const drop = () => { stopped = true; deadline = null; };
  return {
    get deadline() { return deadline; },
    get phase() {
      if (stopped) return "inactive";
      if (current.openTurnStartSeq !== null) return "in-turn";
      return deadline === null ? "waiting-for-turn" : "idle";
    },
    valid(boundary, monotonic) {
      if (!sameTurn(current, boundary) || (deadline !== null && monotonic >= deadline)) drop();
      return !stopped;
    },
    observe(session, event, boundary, monotonic) {
      if (stopped || session !== current.session) return false;
      if (event.type !== "turn/start" && event.type !== "turn/end") return false;
      const turn = event.data?.turn;
      if (Number.isSafeInteger(event.seq) && Number.isSafeInteger(turn)) {
        if (event.type === "turn/start" && current.openTurnStartSeq === null
            && turn === current.lastTurn + 1
            && sameTurn({ session, lastTurn: turn, openTurnStartSeq: event.seq }, boundary)
            && (deadline === null || monotonic < deadline)) {
          current = boundary;
          deadline = null;
          return true;
        }
        if (event.type === "turn/end" && current.openTurnStartSeq !== null
            && event.seq > current.openTurnStartSeq && turn === current.lastTurn
            && sameTurn({ session, lastTurn: turn, openTurnStartSeq: null }, boundary)) {
          current = boundary;
          deadline = monotonic + idleMs;
          return true;
        }
      }
      drop();
      return true;
    },
  };
}
