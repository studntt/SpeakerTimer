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
 * - durationMs: DEFAULT duration (ONLY changed by setDuration)
 * - deadlineMs: epoch ms when timer will hit 0 (authoritative when running)
 * - remainingMs: remaining time snapshot when paused/idle/finished (can be adjusted)
 *
 * IMPORTANT RULES:
 * - setDuration is the ONLY command that changes durationMs (default).
 * - start uses a one-off start time (startMs) and MUST NOT rewrite durationMs.
 * - adjustTime MUST NEVER mutate durationMs.
 */
const rooms = new Map();
const now = () => Date.now();
const WS_OPEN = 1;

// ===== DEFAULT DURATION (3:00) =====
const DEFAULT_DURATION_MS = 180_000;

// ===== BOUNDS =====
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

// Default duration (0:05..59:59, second-aligned)
function normalizeDurationMs(ms, fallback = DEFAULT_DURATION_MS) {
  const raw = Number(ms);
  const base = Number.isFinite(raw) ? raw : fallback;
  const clamped = clampRange(base, MIN_DURATION_MS, MAX_DURATION_MS);
  return Math.floor(clamped / 1000) * 1000;
}

// Remaining (0..59:59, second-aligned)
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
        t0: null,
        elapsedPausedMs: 0,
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
    s.t0 = s.deadlineMs - dur; // legacy
  } else {
    s.t0 = null;
  }
}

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
  try { ws.send(msg); } catch {}
}

function broadcast(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;

  const msg = buildSnapshotMessage(room);
  room.clients.forEach((ws) => {
    if (ws.readyState === WS_OPEN) {
      try { ws.send(msg); } catch {}
    }
  });
}

// Heartbeat snapshots
const SNAPSHOT_TICK_MS = 100;

setInterval(() => {
  const t = now();

  for (const [roomId, room] of rooms.entries()) {
    if (!room || room.clients.size === 0) continue;

    const s = room.state;
    const active = s.status === "running" || s.status === "paused" || s.status === "finished";
    if (!active) continue;

    finalizeIfElapsed(roomId, t);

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
        try { ws.send(msg); } catch {}
      }
    });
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

  const initialRoomId = normalizeRoomId(url.searchParams.get("room"));
  const initialRole = normalizeRole(url.searchParams.get("role"));

  ws._role = initialRole;
  attachToRoom(ws, initialRoomId);

  sendSnapshot(ws, ws._roomId);

  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }

    const { type, payload } = msg || {};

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

    const n = now();
    finalizeIfElapsed(roomId, n);

    const s = room.state;

    switch (type) {
      case "start": {
        // One-off start time:
        // - Prefer payload.startMs
        // - IMPORTANT: ignore payload.durationMs (old clients can accidentally override current remaining)
        // - Default to current remaining, then default duration
        const defaultDur = normalizeDurationMs(s.durationMs, DEFAULT_DURATION_MS);
        const startMsRaw =
          payload?.startMs ??
          s.remainingMs ??
          defaultDur;

        const startMs = normalizeRemainingMs(startMsRaw, defaultDur);

        s.status = "running";
        // IMPORTANT: do NOT change s.durationMs here
        s.remainingMs = startMs;
        s.deadlineMs = n + startMs;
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

        s.status = "running";
        s.deadlineMs = n + rem;
        s.updatedAt = n;

        syncLegacyFields(s, n);
        break;
      }

      case "reset": {
        const dur = normalizeDurationMs(s.durationMs, DEFAULT_DURATION_MS);

        s.status = "idle";
        // IMPORTANT: do NOT change s.durationMs here (it already IS the default)
        s.remainingMs = dur;
        s.deadlineMs = null;
        s.updatedAt = n;

        syncLegacyFields(s, n);
        break;
      }

      case "setDuration": {
        const newDur = normalizeDurationMs(payload?.durationMs ?? s.durationMs, s.durationMs);
        const oldDur = normalizeDurationMs(s.durationMs, DEFAULT_DURATION_MS);

        if (s.status === "running") {
          const currentRem = remainingFromAuthoritative(s, n);
          const elapsed = clampNonNeg(oldDur - currentRem);

          // DEFAULT changes only here.
          s.durationMs = newDur;

          const newRem = normalizeRemainingMs(newDur - elapsed, 0);
          s.remainingMs = newRem;
          s.deadlineMs = n + newRem;
        } else {
          // DEFAULT changes only here.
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

        // IMPORTANT: adjustTime MUST NEVER change s.durationMs (default).

        if (s.status === "running" && typeof s.deadlineMs === "number") {
          const curRem = remainingFromAuthoritative(s, n);
          const nextRem = normalizeRemainingMs(curRem + delta, curRem);

          s.remainingMs = nextRem;
          s.deadlineMs = n + nextRem;

          s.updatedAt = n;
          syncLegacyFields(s, n);
        } else if (s.status === "paused" || s.status === "idle" || s.status === "finished") {
          const curRem = normalizeRemainingMs(s.remainingMs, 0);
          const nextRem = normalizeRemainingMs(curRem + delta, curRem);

          s.remainingMs = nextRem;
          s.deadlineMs = null;

          s.updatedAt = n;
          syncLegacyFields(s, n);
        }
        break;
      }

      case "setThresholds": {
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

    finalizeIfElapsed(roomId, now());
    broadcast(roomId);
  });

  ws.on("close", () => {
    detachFromRoom(ws);
  });
});

// Cleanup inactive rooms
const ROOM_TTL_MS = 4 * 60 * 60_000;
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