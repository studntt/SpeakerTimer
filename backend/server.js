import express from "express";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const FRONT = path.join(ROOT, "frontend");

const app = express();
app.get("/healthz", (_req, res) => res.status(200).send("ok"));
app.use(express.static(FRONT, { extensions: ["html"] }));

// Default route -> Control screen
app.get("/", (_req, res) => res.redirect("/control"));

// Convenience routes
app.get("/control", (_req, res) => res.sendFile(path.join(FRONT, "control.html")));
app.get("/display", (_req, res) => res.sendFile(path.join(FRONT, "display.html")));

// HTTP + WS
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

/**
 * Room state model:
 * - status: "idle" | "running" | "paused" | "finished"
 * - durationMs: configured duration (default 3:00)
 * - deadlineMs: epoch ms when timer will hit 0 (authoritative when running)
 * - remainingMs: remaining time snapshot when paused/idle/finished
 *
 * Snapshot contract additions (computed server-side):
 * - serverNow: epoch ms (set right before send)
 * - yellowAtMs / redAtMs: FIXED absolute thresholds:
 *     yellowAtMs = 60_000 (1:00)
 *     redAtMs    = 30_000 (0:30)
 *
 * Dummy-proof duration rules (server-side enforcement):
 * - Duration is always clamped to 0:05 .. 59:59
 * - Duration is always second-aligned
 * - Remaining time is always clamped to 0 .. 59:59
 */
const rooms = new Map();

const now = () => Date.now();

// ws readyState constants (don’t rely on instance.OPEN)
const WS_OPEN = 1;

// ===== ORIGINAL DEFAULT DURATION (3:00) =====
const DEFAULT_DURATION_MS = 180_000;

// ===== DUMMY-PROOF BOUNDS =====
const MIN_DURATION_MS = 5_000; // 0:05
const MAX_DURATION_MS = (59 * 60 + 59) * 1000; // 59:59

// ===== FIXED THRESHOLDS =====
const FIXED_YELLOW_AT_MS = 60_000;
const FIXED_RED_AT_MS = 30_000;

function normalizeRoomId(v) {
  const id = (v || "").toString().toUpperCase().slice(0, 8);
  return id || "DEMO";
}

function normalizeRole(v) {
  const r = (v || "display").toString().toLowerCase();
  return r === "control" ? "control" : "display";
}

function clampNonNeg(n) {
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function clampRange(n, min, max) {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

// Duration: min..max, second-aligned
function normalizeDurationMs(ms, fallback = DEFAULT_DURATION_MS) {
  const raw = Number(ms);
  const base = Number.isFinite(raw) ? raw : fallback;
  const clamped = clampRange(base, MIN_DURATION_MS, MAX_DURATION_MS);
  return Math.floor(clamped / 1000) * 1000;
}

// Remaining: 0..max, second-aligned
function normalizeRemainingMs(ms, fallback = 0) {
  const raw = Number(ms);
  const base = Number.isFinite(raw) ? raw : fallback;
  const clamped = clampRange(base, 0, MAX_DURATION_MS);
  return Math.floor(clamped / 1000) * 1000;
}

function ensureRoom(roomId) {
  if (!rooms.has(roomId)) {
    const dur = normalizeDurationMs(DEFAULT_DURATION_MS);
    rooms.set(roomId, {
      state: {
        roomId,
        status: "idle",
        durationMs: dur,
        deadlineMs: null,
        remainingMs: dur,

        // legacy/back-compat fields
        t0: null, // epoch ms start time when running, else null
        elapsedPausedMs: 0,

        // kept for back-compat; NOT used for display thresholds anymore
        thresholds: { yellowFrac: 0.5, redFrac: 0.1 },

        updatedAt: now(),
      },
      clients: new Set(),
      _lastMsg: null,
      _lastMsgAt: 0,
    });
  }
  return rooms.get(roomId);
}

function remainingFromAuthoritative(s, at = now()) {
  if (s.status === "running" && typeof s.deadlineMs === "number") {
    return normalizeRemainingMs(s.deadlineMs - at, 0);
  }
  return normalizeRemainingMs(s.remainingMs, 0);
}

function syncLegacyFields(s, at = now()) {
  const rem = remainingFromAuthoritative(s, at);
  const dur = normalizeDurationMs(s.durationMs, DEFAULT_DURATION_MS);

  s.durationMs = dur;
  s.remainingMs = s.status === "running" ? rem : normalizeRemainingMs(s.remainingMs, dur);

  s.elapsedPausedMs = clampNonNeg(dur - rem);

  if (s.status === "running" && typeof s.deadlineMs === "number") {
    // stable start time for this run
    s.t0 = s.deadlineMs - dur;
  } else {
    s.t0 = null;
  }
}

/**
 * Finalize immediately when elapsed
 */
function finalizeIfElapsed(roomId, at = now()) {
  const room = rooms.get(roomId);
  if (!room) return false;
  const s = room.state;
  if (s.status !== "running") return false;

  if (remainingFromAuthoritative(s, at) <= 0) {
    s.status = "finished";
    s.deadlineMs = null;
    s.remainingMs = 0;
    s.updatedAt = at;
    syncLegacyFields(s, at);
    return true;
  }
  return false;
}

function makeSnapshotPayload(s, serverNowMs) {
  return {
    ...s,
    yellowAtMs: FIXED_YELLOW_AT_MS,
    redAtMs: FIXED_RED_AT_MS,
    serverNow: serverNowMs,
  };
}

function buildSnapshotMessage(room) {
  const serverNowMs = now();

  finalizeIfElapsed(room.state.roomId, serverNowMs);
  syncLegacyFields(room.state, serverNowMs);

  return JSON.stringify({
    type: "snapshot",
    payload: makeSnapshotPayload(room.state, serverNowMs),
  });
}

function sendSnapshot(ws, roomId) {
  const room = rooms.get(roomId);
  if (!room) return;

  const msg = buildSnapshotMessage(room);
  try {
    ws.send(msg);
  } catch {}
}

function broadcast(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;

  const msg = buildSnapshotMessage(room);
  room.clients.forEach((ws) => {
    if (ws.readyState === WS_OPEN) {
      try {
        ws.send(msg);
      } catch {}
    }
  });
}

/**
 * High-frequency "authoritative heartbeat" snapshots
 */
const SNAPSHOT_TICK_MS = 100;

setInterval(() => {
  const t = now();

  for (const [roomId, room] of rooms.entries()) {
    if (!room || room.clients.size === 0) continue;

    const s = room.state;
    const active =
      s.status === "running" || s.status === "paused" || s.status === "finished";
    if (!active) continue;

    const changed = finalizeIfElapsed(roomId, t);

    const msg = (() => {
      if (room._lastMsg && room._lastMsgAt === t) return room._lastMsg;
      const m = JSON.stringify({
        type: "snapshot",
        payload: makeSnapshotPayload(
          (() => {
            syncLegacyFields(s, t);
            return s;
          })(),
          t
        ),
      });
      room._lastMsg = m;
      room._lastMsgAt = t;
      return m;
    })();

    room.clients.forEach((ws) => {
      if (ws.readyState === WS_OPEN) {
        try {
          ws.send(msg);
        } catch {}
      }
    });

    void changed;
  }
}, SNAPSHOT_TICK_MS);

function detachFromRoom(ws) {
  const prevRoomId = ws._roomId;
  if (!prevRoomId) return;

  const prevRoom = rooms.get(prevRoomId);
  if (prevRoom) prevRoom.clients.delete(ws);

  ws._roomId = null;
}

function attachToRoom(ws, roomId) {
  const id = normalizeRoomId(roomId);
  const room = ensureRoom(id);
  room.clients.add(ws);
  ws._roomId = id;
  return id;
}

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // Initial bind from URL
  const initialRoomId = normalizeRoomId(url.searchParams.get("room"));
  const initialRole = normalizeRole(url.searchParams.get("role"));

  ws._role = initialRole;
  attachToRoom(ws, initialRoomId);

  // Send initial snapshot immediately
  sendSnapshot(ws, ws._roomId);

  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }

    const { type, payload } = msg || {};

    // Allow dynamic room switching / leaving
    if (type === "join") {
      const nextRoomId = normalizeRoomId(payload?.roomId);
      const nextRole = normalizeRole(payload?.role ?? ws._role);

      ws._role = nextRole;

      const prevRoomId = ws._roomId;
      if (prevRoomId !== nextRoomId) {
        detachFromRoom(ws);
        attachToRoom(ws, nextRoomId);
      }

      sendSnapshot(ws, ws._roomId);
      return;
    }

    if (type === "leave") {
      detachFromRoom(ws);
      return;
    }

    // From here on, all actions apply to the socket's CURRENT room
    const roomId = ws._roomId;
    if (!roomId) return;

    const room = rooms.get(roomId);
    if (!room) return;

    const role = ws._role || "display";

    const mutating =
      type === "start" ||
      type === "pause" ||
      type === "resume" ||
      type === "reset" ||
      type === "adjustTime" ||
      type === "setDuration" ||
      type === "setThresholds" ||
      type === "finish";

    if (mutating && role !== "control") return;

    // Finalize BEFORE applying any new command.
    const n = now();
    finalizeIfElapsed(roomId, n);

    const s = room.state;

    switch (type) {
      case "start": {
        const durationMs = normalizeDurationMs(payload?.durationMs ?? s.durationMs, s.durationMs);

        s.status = "running";
        s.durationMs = durationMs;
        s.remainingMs = durationMs;
        s.deadlineMs = n + durationMs;
        s.updatedAt = n;

        syncLegacyFields(s, n);
        break;
      }

      case "pause": {
        if (s.status !== "running") break;
        const rem = remainingFromAuthoritative(s, n);

        s.status = "paused";
        s.remainingMs = rem;
        s.deadlineMs = null;
        s.updatedAt = n;

        syncLegacyFields(s, n);
        break;
      }

      case "resume": {
        if (s.status !== "paused") break;

        const rem = normalizeRemainingMs(s.remainingMs, 0);

        // If already at 0, resume should just stay finished-ish; we’ll finalize below.
        s.status = "running";
        s.deadlineMs = n + rem;
        s.updatedAt = n;

        syncLegacyFields(s, n);
        break;
      }

      case "reset": {
        // Resets to the room's current durationMs
        const dur = normalizeDurationMs(s.durationMs, DEFAULT_DURATION_MS);

        s.status = "idle";
        s.durationMs = dur;
        s.remainingMs = dur;
        s.deadlineMs = null;
        s.updatedAt = n;

        syncLegacyFields(s, n);
        break;
      }

      case "setDuration": {
        // idle/paused/finished adopt the new duration as remaining.
        // running preserves elapsed, and clamps to bounds.
        const newDur = normalizeDurationMs(payload?.durationMs ?? s.durationMs, s.durationMs);
        const oldDur = normalizeDurationMs(s.durationMs, DEFAULT_DURATION_MS);

        if (s.status === "running") {
          const currentRem = remainingFromAuthoritative(s, n);
          const elapsed = clampNonNeg(oldDur - currentRem);

          s.durationMs = newDur;

          const newRem = normalizeRemainingMs(newDur - elapsed, 0);
          s.remainingMs = newRem;
          s.deadlineMs = n + newRem;
        } else {
          s.durationMs = newDur;
          s.remainingMs = newDur;
          s.deadlineMs = null;
        }

        s.updatedAt = n;
        syncLegacyFields(s, n);
        break;
      }

      case "adjustTime": {
        const delta = Number(payload?.deltaMs ?? 0);
        if (!Number.isFinite(delta) || delta === 0) break;

        if (s.status === "running" && typeof s.deadlineMs === "number") {
          // Apply delta to remaining, then rebuild deadline from "now" to avoid drift weirdness.
          const curRem = remainingFromAuthoritative(s, n);
          const nextRem = normalizeRemainingMs(curRem + delta, curRem);

          s.remainingMs = nextRem;
          s.deadlineMs = n + nextRem;

          // If they extend past duration, you can optionally expand duration,
          // but still clamp to MAX so it can’t become insane.
          if (nextRem > s.durationMs) s.durationMs = normalizeDurationMs(nextRem, s.durationMs);

          s.updatedAt = n;
          syncLegacyFields(s, n);
        } else {
          const curRem = normalizeRemainingMs(s.remainingMs, 0);
          const nextRem = normalizeRemainingMs(curRem + delta, curRem);

          s.remainingMs = nextRem;

          // If remaining exceeds duration, bump duration up (clamped).
          if (nextRem > s.durationMs) s.durationMs = normalizeDurationMs(nextRem, s.durationMs);

          // Keep duration within bounds even when decreasing remaining.
          s.durationMs = normalizeDurationMs(s.durationMs, DEFAULT_DURATION_MS);

          s.deadlineMs = null;
          s.updatedAt = n;
          syncLegacyFields(s, n);
        }
        break;
      }

      case "setThresholds": {
        // thresholds are fixed server-side; keep for backwards compat
        if (payload && typeof payload === "object") {
          const yf = Number(payload?.yellowFrac);
          const rf = Number(payload?.redFrac);
          if (Number.isFinite(yf) || Number.isFinite(rf)) {
            s.thresholds = {
              yellowFrac: Number.isFinite(yf) ? yf : s.thresholds?.yellowFrac ?? 0.5,
              redFrac: Number.isFinite(rf) ? rf : s.thresholds?.redFrac ?? 0.1,
            };
          }
        }
        s.updatedAt = n;
        break;
      }

      case "finish": {
        s.status = "finished";
        s.deadlineMs = null;
        s.remainingMs = 0;
        s.updatedAt = n;
        syncLegacyFields(s, n);
        break;
      }

      case "requestSnapshot": {
        sendSnapshot(ws, roomId);
        return;
      }

      default:
        return;
    }

    // If something drove remaining to 0 while running, finalize.
    finalizeIfElapsed(roomId, now());
    broadcast(roomId);
  });

  ws.on("close", () => {
    detachFromRoom(ws);
  });
});

// ---- Cleanup inactive rooms ----
const ROOM_TTL_MS = 4 * 60 * 60_000; // 4 hours
const SWEEP_INTERVAL_MS = 5 * 60_000;

setInterval(() => {
  const nowMs = Date.now();
  for (const [roomId, room] of rooms.entries()) {
    if (room.clients.size === 0 && nowMs - room.state.updatedAt > ROOM_TTL_MS) {
      rooms.delete(roomId);
    }
  }
}, SWEEP_INTERVAL_MS);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Speaker Timer running on http://localhost:${PORT}`);
});
