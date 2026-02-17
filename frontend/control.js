// control.js (authority-driven; adjustable default 3:00; reset restores SESSION default; free pre-start adjust)
// UPDATED: dummy-proof duration UI (minutes + seconds + Apply), keeps hidden #timeInput for back-compat,
// and makes +/- when IDLE redefine session default + server duration.

const qs = new URLSearchParams(location.search);

// ===== ORIGINAL DEFAULT DURATION (3:00) =====
const DEFAULT_DURATION_MS = 180_000;

// ===== SESSION DEFAULT (per room, in-memory) =====
// Whatever the user last successfully set becomes the "default for this session" (for that room).
// Original default remains 3:00 (DEFAULT_DURATION_MS).
const sessionDefaults = new Map(); // roomId -> ms

function getSessionDefault(roomId) {
  const id = (roomId || "").toString().toUpperCase();
  const v = sessionDefaults.get(id);
  return Number.isFinite(v) ? v : DEFAULT_DURATION_MS;
}
function setSessionDefault(roomId, ms) {
  const id = (roomId || "").toString().toUpperCase();
  const n = Number(ms);
  if (!id) return;
  if (!Number.isFinite(n) || n < 1000) return;
  sessionDefaults.set(id, n);
}

// ===== Dummy-proof duration bounds =====
const MIN_DURATION_MS = 5_000; // 0:05
const MAX_DURATION_MS = (59 * 60 + 59) * 1000; // 59:59

function clampDurationMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return null;
  const clamped = Math.max(MIN_DURATION_MS, Math.min(MAX_DURATION_MS, n));
  return Math.floor(clamped / 1000) * 1000; // second-aligned
}

// DOM
const roomInput = document.getElementById("room");
const joinBtn = document.getElementById("join");
const openDisplay = document.getElementById("openDisplay");
const statusEl = document.getElementById("status");
const preview = document.getElementById("preview");
const startBtn = document.getElementById("start");
const pauseBtn = document.getElementById("pause");
const resetBtn = document.getElementById("reset");
const copyBtn = document.getElementById("copyLink");

// Back-compat hidden input (kept in control.html, but hidden)
const timeInput = document.getElementById("timeInput");
// Hint line in panel
const timeHint = document.getElementById("timeHint");

// NEW dummy-proof duration controls
const minutesInput = document.getElementById("minutesInput");
const secondsSelect = document.getElementById("secondsSelect");
const applyDurationBtn = document.getElementById("applyDuration");
const durationError = document.getElementById("durationError");

const presets = {
  preset30: 30_000,
  preset60: 60_000,
  preset120: 120_000,
  preset180: 180_000,
  preset600: 600_000,
};

let ws;

// Track the *currently intended* room + socket identity (prevents reconnect to old room)
let currentRoom = "DEMO";
let wsToken = 0; // increments each time we create a brand-new socket

// Reconnect guard (prevents stacking reconnect timers)
let reconnectTimer = null;

// Track rooms we've already "default-pushed" to avoid clobbering existing running rooms
const initializedRooms = new Set();

let state = {
  roomId: "DEMO",
  status: "idle",
  durationMs: DEFAULT_DURATION_MS,
  deadlineMs: null,
  remainingMs: DEFAULT_DURATION_MS,
  serverNow: Date.now(),
  yellowAtMs: undefined,
  redAtMs: undefined,
};

let syncedBaseRemainingMs = state.remainingMs;
let syncedReceivedAt = performance.now();
let lastInputEcho = "";
let pushedOnce = false;
let lastPhase = null; // track control preview phase

// Prevent "server snapshot echo" from immediately undoing a user change.
// When user applies a duration, we mark it pending until the server reflects it.
let pendingDurationMs = null;

// ---------- Utils ----------
function randomRoom() {
  return Math.random().toString(36).slice(2, 6).toUpperCase();
}

function fmt(ms) {
  ms = Math.max(0, Math.abs(ms));
  const totalSeconds = Math.floor(ms / 1000);
  const m = Math.floor(totalSeconds / 60);
  const r = totalSeconds % 60;
  const mm = m >= 10 ? String(m).padStart(2, "0") : String(m);
  const rr = String(r).padStart(2, "0");
  return `${mm}:${rr}`;
}

function parseMmSsToMs(raw) {
  const s = (raw || "").trim();
  if (!s) return null;

  // Allow "m:ss" or "mm:ss"
  const m = s.match(/^(\d{1,2})\s*:\s*([0-5]\d)$/);
  if (!m) return null;

  const mins = Number(m[1]);
  const secs = Number(m[2]);
  if (!Number.isFinite(mins) || !Number.isFinite(secs)) return null;

  const total = mins * 60 + secs;
  if (total < 5) return null;
  if (total > 59 * 60 + 59) return null;

  return total * 1000;
}

// NEW: format -> {mins, secs2}
function msToParts(ms) {
  const clamped = clampDurationMs(ms ?? DEFAULT_DURATION_MS) ?? DEFAULT_DURATION_MS;
  const totalSec = Math.floor(clamped / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return { mins, secs2: String(secs).padStart(2, "0") };
}

// NEW: read minutes/seconds UI -> ms (null if invalid)
function partsToMs() {
  if (!minutesInput || !secondsSelect) return null;

  const rawMin = minutesInput.value;
  const mins = Number(rawMin);

  // allow empty while typing
  if (rawMin === "" || rawMin == null) return null;

  if (!Number.isFinite(mins)) return null;

  const minClamped = Math.max(0, Math.min(59, Math.floor(mins)));
  const secs = Number(secondsSelect.value);
  if (!Number.isFinite(secs) || secs < 0 || secs > 59) return null;

  const total = minClamped * 60 + secs;
  if (total < 5) return null;

  return clampDurationMs(total * 1000);
}

function displayUrlFor(room) {
  const u = new URL(location.origin + "/display");
  u.searchParams.set("room", room);
  return u.toString();
}

function liveRemainingMs() {
  const nowMono = performance.now();
  if (state.status === "running") {
    const dt = nowMono - syncedReceivedAt;
    return Math.max(0, syncedBaseRemainingMs - dt);
  }
  return Math.max(0, syncedBaseRemainingMs);
}

// mirror display.js phase logic
function computePhase(remMs) {
  const yellowAt = typeof state.yellowAtMs === "number" ? state.yellowAtMs : 60_000;
  const redAt = typeof state.redAtMs === "number" ? state.redAtMs : 30_000;
  if (remMs <= 0) return "red";
  if (remMs <= redAt) return "red";
  if (remMs <= yellowAt) return "yellow";
  return "green";
}

function applyPhase(phase) {
  if (!preview) return;
  if (phase === lastPhase) return;
  lastPhase = phase;

  preview.classList.remove("phase-green", "phase-yellow", "phase-red", "overtime", "pulse");
  if (phase === "green") preview.classList.add("phase-green");
  else if (phase === "yellow") preview.classList.add("phase-yellow");
  else if (phase === "red") preview.classList.add("phase-red");
}

/**
 * Hotkey guard:
 * Don't trigger global hotkeys while the user is typing in an input/textarea/select
 * or any contenteditable element (prevents room code "H" conflict).
 */
function isTypingContext(e) {
  if (e?.metaKey || e?.ctrlKey || e?.altKey) return true;

  const el = document.activeElement;
  if (!el) return false;

  if (el.isContentEditable) return true;

  const tag = (el.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;

  if (el.closest && el.closest('[contenteditable="true"]')) return true;

  return false;
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

// ---------- Dummy-proof duration UI helpers ----------
function setDurationError(on, msg) {
  if (!durationError) return;
  durationError.style.display = on ? "block" : "none";
  if (on && msg) durationError.textContent = msg;
}

function setDurationControlsEnabled(enabled) {
  if (minutesInput) minutesInput.disabled = !enabled;
  if (secondsSelect) secondsSelect.disabled = !enabled;
  if (applyDurationBtn) applyDurationBtn.disabled = !enabled;
}

function echoDurationControlsIfNeeded() {
  // Keep old #timeInput in sync (even though hidden) for back-compat + any legacy logic.
  const fallback = getSessionDefault(state.roomId || currentRoom);
  const ms = state.remainingMs ?? fallback;

  const { mins, secs2 } = msToParts(ms);

  // When user is actively editing, don’t fight them.
  const active = document.activeElement;
  const editingParts = active === minutesInput || active === secondsSelect;

  if (!editingParts) {
    if (minutesInput) minutesInput.value = String(mins);
    if (secondsSelect) secondsSelect.value = secs2;
  }

  if (timeInput) {
    const desired = fmt(ms);
    if (desired !== lastInputEcho) {
      timeInput.value = desired;
      lastInputEcho = desired;
    }
  }
}

function applyDurationMs(ms) {
  const roomId = state.roomId || currentRoom;
  const next = clampDurationMs(ms);
  if (next == null) return false;

  setSessionDefault(roomId, next);
  pendingDurationMs = next;

  // Update local view immediately (snappy)
  syncedBaseRemainingMs = next;
  syncedReceivedAt = performance.now();
  state.durationMs = next;
  state.remainingMs = next;
  lastPhase = null;

  setDurationError(false);

  updateUI();
  setDuration(next);
  return true;
}

function applyDurationFromPartsUI() {
  if (state.status !== "idle") {
    // Safety: ignore if locked
    echoDurationControlsIfNeeded();
    return;
  }

  const ms = partsToMs();

  if (ms == null) {
    setDurationError(true, "Enter a valid duration (0:05 to 59:59).");
    echoDurationControlsIfNeeded();
    return;
  }

  applyDurationMs(ms);
}

// ---------- UI ----------
function setStatusPill(status) {
  if (!statusEl) return;
  statusEl.classList.remove("status-running", "status-paused", "status-finished");
  statusEl.classList.add("status-pill");
  statusEl.textContent = String(status || "").toUpperCase();
  if (status === "running") statusEl.classList.add("status-running");
  if (status === "paused") statusEl.classList.add("status-paused");
  if (status === "finished") statusEl.classList.add("status-finished");
}

function setButtonsByStatus(status) {
  if (startBtn) startBtn.textContent = status === "paused" ? "Resume" : "Start";
  if (pauseBtn) pauseBtn.disabled = status !== "running";

  // Duration editable ONLY when idle
  const editable = status === "idle";
  setDurationControlsEnabled(editable);

  // Keep hidden input also non-interactive
  if (timeInput) {
    timeInput.disabled = !editable;
    timeInput.readOnly = !editable;
  }

  if (timeHint) {
    timeHint.style.visibility = "visible";
    timeHint.textContent = editable ? "Duration. Apply before Start." : "Duration locked (Reset to change).";
  }

  if (!editable) setDurationError(false);
}

function updateDisplayLink(room) {
  if (!openDisplay) return;
  const href = displayUrlFor(room);
  openDisplay.href = href;
  openDisplay.textContent = "Open Display";
  openDisplay.target = "_blank";
  if (copyBtn) copyBtn.dataset.href = href;
}

function updateUI() {
  const rem = liveRemainingMs();

  if (preview) {
    const floored = Math.floor(rem / 1000) * 1000;
    preview.textContent = fmt(floored);
    applyPhase(computePhase(floored));
  }

  setStatusPill(state.status);
  setButtonsByStatus(state.status);

  // Keep duration UI consistent with current remaining/default
  echoDurationControlsIfNeeded();
}

// ---------- SESSION DEFAULT HELPERS (for +/- buttons) ----------
// When idle, +/- should redefine the session default (and server duration).
function applyIdleDeltaAsSessionDefault(deltaMs) {
  const roomId = state.roomId || currentRoom;

  if (state.status !== "idle") {
    // running/paused/finished keep behavior as "adjust current remaining"
    send("adjustTime", { deltaMs });
    return;
  }

  const base = Number.isFinite(state.remainingMs) ? state.remainingMs : getSessionDefault(roomId);
  const next = clampDurationMs(base + deltaMs);
  if (next == null) return;

  applyDurationMs(next);
}

// ---------- WebSocket ----------
function wsUrlFor(room) {
  const url = new URL(location.origin.replace(/^http/, "ws") + "/ws");
  url.searchParams.set("room", room);
  url.searchParams.set("role", "control");
  return url.toString();
}

function resetLocalViewForRoom(room) {
  if (!sessionDefaults.has(room)) setSessionDefault(room, DEFAULT_DURATION_MS);
  const sessionDefault = getSessionDefault(room);

  state.roomId = room;
  state.status = "idle";
  state.durationMs = sessionDefault;
  state.deadlineMs = null;
  state.remainingMs = sessionDefault;
  state.serverNow = Date.now();
  state.yellowAtMs = undefined;
  state.redAtMs = undefined;

  syncedBaseRemainingMs = sessionDefault;
  syncedReceivedAt = performance.now();
  lastPhase = null;
  pendingDurationMs = null;

  setDurationError(false);
  updateUI();
}

function connect(room) {
  room = (room || "DEMO").toUpperCase().slice(0, 8) || "DEMO";
  currentRoom = room;

  clearReconnect();

  updateDisplayLink(room);
  resetLocalViewForRoom(room);

  // If we already have an OPEN socket, do NOT create a second connection.
  // Instead, switch rooms on the same socket (server supports type:"join").
  if (ws && ws.readyState === WebSocket.OPEN) {
    setStatusPill("connecting");
    try {
      ws.send(JSON.stringify({ type: "join", payload: { roomId: room, role: "control" } }));
      ws.send(JSON.stringify({ type: "requestSnapshot" }));
    } catch {}
    return;
  }

  try {
    ws?.close();
  } catch {}

  setStatusPill("connecting");

  const myToken = ++wsToken;
  ws = new WebSocket(wsUrlFor(room));

  ws.onopen = () => {
    if (myToken !== wsToken) return;

    try {
      ws.send(JSON.stringify({ type: "join", payload: { roomId: currentRoom, role: "control" } }));
      ws.send(JSON.stringify({ type: "requestSnapshot" }));
    } catch {}

    if (!pushedOnce) {
      setTimeout(() => {
        if (myToken !== wsToken) return;
        pushedOnce = true;
      }, 50);
    }
  };

  ws.onerror = (err) => console.warn("[control] WebSocket error:", err);

  ws.onmessage = (ev) => {
    let parsed;
    try {
      parsed = JSON.parse(ev.data);
    } catch {
      return;
    }
    const { type, payload } = parsed || {};
    if (type !== "snapshot" || !payload) return;

    const snapRoom = (payload.roomId || "").toUpperCase();
    if (snapRoom && snapRoom !== currentRoom) return;

    state.roomId = snapRoom || currentRoom;
    state.status = payload.status ?? state.status;
    state.durationMs = payload.durationMs ?? state.durationMs;
    state.serverNow = typeof payload.serverNow === "number" ? payload.serverNow : Date.now();

    state.yellowAtMs = typeof payload.yellowAtMs === "number" ? payload.yellowAtMs : state.yellowAtMs;
    state.redAtMs = typeof payload.redAtMs === "number" ? payload.redAtMs : state.redAtMs;

    // If we're idle and not applying a new duration, treat server duration as session default.
    if (state.status === "idle" && pendingDurationMs == null && typeof payload.durationMs === "number") {
      const normalized = clampDurationMs(payload.durationMs);
      if (normalized != null) setSessionDefault(state.roomId, normalized);
    }

    const nowMono = performance.now();
    if (state.status === "running" && typeof payload.deadlineMs === "number") {
      const base = payload.deadlineMs - state.serverNow;
      syncedBaseRemainingMs = Math.max(0, base);
      syncedReceivedAt = nowMono;
      state.deadlineMs = payload.deadlineMs;
      state.remainingMs = undefined;

      pendingDurationMs = null; // once running, ignore pending
    } else {
      const rem = typeof payload.remainingMs === "number" ? payload.remainingMs : state.remainingMs;
      syncedBaseRemainingMs = Math.max(0, rem ?? 0);
      syncedReceivedAt = nowMono;
      state.deadlineMs = null;
      state.remainingMs = rem ?? 0;
    }

    // ---- DEFAULT PUSH (SESSION default) ----
    if (!initializedRooms.has(state.roomId) && state.status === "idle") {
      initializedRooms.add(state.roomId);

      const serverDur = typeof payload.durationMs === "number" ? payload.durationMs : null;
      const sessionDefault = getSessionDefault(state.roomId);

      const shouldDefaultPush =
        pendingDurationMs == null &&
        (serverDur == null || serverDur === DEFAULT_DURATION_MS) &&
        sessionDefault != null;

      if (shouldDefaultPush) {
        setTimeout(() => {
          if (ws?.readyState === WebSocket.OPEN && state.roomId === currentRoom && state.status === "idle") {
            setDuration(sessionDefault);
          }
        }, 75);
      }
    }

    // If the server reflected our pending duration while idle, clear it.
    if (pendingDurationMs != null && state.status === "idle" && typeof payload.durationMs === "number") {
      const closeEnough = Math.abs(payload.durationMs - pendingDurationMs) < 25;
      if (closeEnough) pendingDurationMs = null;
    }

    lastPhase = null;
    updateUI();
  };

  ws.onclose = () => {
    const stillActiveSocket = myToken === wsToken;
    const intendedRoom = currentRoom;

    setStatusPill("connecting");
    if (!stillActiveSocket) return;

    clearReconnect();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (myToken !== wsToken) return;
      connect(intendedRoom);
    }, 2500);
  };
};

function send(type, payload = {}) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, payload }));
}

// ---------- Commands ----------
function setDuration(ms) {
  send("setDuration", { durationMs: ms });
}
function start() {
  const sessionDefault = getSessionDefault(state.roomId || currentRoom);
  send("start", { durationMs: state.remainingMs ?? sessionDefault });
}
function pause() {
  send("pause");
}
function resume() {
  send("resume");
}
function resetToDefault() {
  pendingDurationMs = null;

  const roomId = state.roomId || currentRoom;
  const sessionDefault = getSessionDefault(roomId);

  // Update local view immediately
  syncedBaseRemainingMs = sessionDefault;
  syncedReceivedAt = performance.now();
  state.remainingMs = sessionDefault;
  state.durationMs = sessionDefault;
  lastPhase = null;

  setDurationError(false);
  updateUI();

  setDuration(sessionDefault);
  send("reset");
}

// ---------- Bindings ----------
// ✅ +/- when IDLE redefine session default + server duration
document.getElementById("minus30")?.addEventListener("click", () => applyIdleDeltaAsSessionDefault(-30_000));
document.getElementById("plus30")?.addEventListener("click", () => applyIdleDeltaAsSessionDefault(30_000));
document.getElementById("minus10")?.addEventListener("click", () => applyIdleDeltaAsSessionDefault(-10_000));
document.getElementById("plus10")?.addEventListener("click", () => applyIdleDeltaAsSessionDefault(10_000));

Object.keys(presets).forEach((id) => {
  const el = document.getElementById(id);
  if (el) {
    el.setAttribute("aria-hidden", "true");
    el.tabIndex = -1;
    el.style.display = "none";
  }
});

// Duration bindings (dummy-proof UI)
if (minutesInput) {
  minutesInput.addEventListener("input", () => {
    // normalize on the fly: digits only, clamp 0-59
    const v = minutesInput.value;
    if (v === "") {
      setDurationError(false);
      return;
    }
    const n = Math.max(0, Math.min(59, Math.floor(Number(v))));
    if (Number.isFinite(n) && String(n) !== v) minutesInput.value = String(n);
    setDurationError(false);
  });

  minutesInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      applyDurationFromPartsUI();
      minutesInput.blur();
    }
  });

  minutesInput.addEventListener("blur", () => {
    // If empty, snap back to current
    if (minutesInput.value === "") {
      echoDurationControlsIfNeeded();
      return;
    }
    applyDurationFromPartsUI();
  });
}

if (secondsSelect) {
  secondsSelect.addEventListener("change", () => {
    setDurationError(false);
  });
  secondsSelect.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      applyDurationFromPartsUI();
      secondsSelect.blur();
    }
  });
  secondsSelect.addEventListener("blur", () => {
    applyDurationFromPartsUI();
  });
}

applyDurationBtn?.addEventListener("click", () => applyDurationFromPartsUI());

// (Hidden) legacy input bindings kept harmless (in case old markup sneaks back)
if (timeInput) {
  timeInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      // Allow pasting mm:ss into hidden field (debug/backdoor). Still safe.
      if (state.status === "idle") {
        const ms = clampDurationMs(parseMmSsToMs(timeInput.value));
        if (ms != null) applyDurationMs(ms);
      }
      timeInput.blur();
    }
  });
}

// ✅ Start / resume / restart-from-zero flow
startBtn?.addEventListener("click", () => {
  const rem = liveRemainingMs();
  const roomId = state.roomId || currentRoom;
  const sessionDefault = getSessionDefault(roomId);

  // If effectively at 0, Start = new session-default round
  if (rem <= 1000) {
    syncedBaseRemainingMs = sessionDefault;
    syncedReceivedAt = performance.now();
    state.remainingMs = sessionDefault;
    state.durationMs = sessionDefault;

    pendingDurationMs = null;
    setDurationError(false);

    setDuration(sessionDefault);
    send("start", { durationMs: sessionDefault });
    return;
  }

  if (state.status === "paused") {
    resume();
    return;
  }

  if (state.status === "idle" || state.status === "finished") {
    start();
  }
});

pauseBtn?.addEventListener("click", () => pause());
resetBtn?.addEventListener("click", () => resetToDefault());

// Copy display link
copyBtn?.addEventListener("click", async () => {
  const href = copyBtn.dataset.href || openDisplay?.href || "";
  if (!href) return;
  try {
    await navigator.clipboard.writeText(href);
    const prev = copyBtn.textContent;
    copyBtn.textContent = "Copied!";
    setTimeout(() => (copyBtn.textContent = prev), 1200);
  } catch {}
});

// Join flow
joinBtn.onclick = () => {
  const room = roomInput.value.trim().toUpperCase() || randomRoom();
  roomInput.value = room;
  history.replaceState(null, "", `?room=${room}`);
  updateDisplayLink(room);

  if (!sessionDefaults.has(room)) setSessionDefault(room, DEFAULT_DURATION_MS);

  connect(room);
  updateUI();
};

// Button color classes
document.getElementById("minus30")?.classList.add("btn-red");
document.getElementById("plus30")?.classList.add("btn-light-green");
startBtn?.classList.add("btn-dark-green");
pauseBtn?.classList.add("btn-yellow");

// Dropdown panel
const PANEL_LS_KEY = "controlRoomPanelOpen";
const panelToggle = document.getElementById("panelToggle");
const roomPanel = document.getElementById("roomPanel");

function isPanelOpen() {
  return roomPanel?.classList.contains("is-open");
}
function openPanel() {
  if (!roomPanel || !panelToggle) return;
  roomPanel.classList.add("is-open");
  roomPanel.classList.remove("is-closed");
  roomPanel.setAttribute("aria-hidden", "false");
  panelToggle.setAttribute("aria-expanded", "true");
  try {
    localStorage.setItem(PANEL_LS_KEY, "1");
  } catch {}
}
function closePanel() {
  if (!roomPanel || !panelToggle) return;
  roomPanel.classList.remove("is-open");
  roomPanel.classList.add("is-closed");
  roomPanel.setAttribute("aria-hidden", "true");
  panelToggle.setAttribute("aria-expanded", "false");
  try {
    localStorage.setItem(PANEL_LS_KEY, "0");
  } catch {}
}
function togglePanel() {
  isPanelOpen() ? closePanel() : openPanel();
}

panelToggle?.addEventListener("click", (e) => {
  e.stopPropagation();
  togglePanel();
});
document.addEventListener("click", (e) => {
  if (!roomPanel || !panelToggle || !isPanelOpen()) return;
  const inside = roomPanel.contains(e.target) || panelToggle.contains(e.target);
  if (!inside) closePanel();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && isPanelOpen()) closePanel();
});

// Optional: keep H (help) or other hotkeys safe around inputs if you add them later.
window.addEventListener("keydown", (e) => {
  if (isTypingContext(e)) return;
});

// Loop
function tick() {
  updateUI();
  requestAnimationFrame(tick);
}

// Init
(function init() {
  const room = (qs.get("room") || randomRoom()).toUpperCase();
  roomInput.value = room;
  updateDisplayLink(room);

  if (!sessionDefaults.has(room)) setSessionDefault(room, DEFAULT_DURATION_MS);

  joinBtn.click();

  syncedBaseRemainingMs = getSessionDefault(room);
  syncedReceivedAt = performance.now();

  if (roomPanel && panelToggle) {
    const saved = (() => {
      try {
        return localStorage.getItem(PANEL_LS_KEY);
      } catch {
        return null;
      }
    })();
    saved === "1" ? openPanel() : closePanel();
  }

  // Ensure duration controls start sane even before first snapshot
  const { mins, secs2 } = msToParts(getSessionDefault(room));
  if (minutesInput) minutesInput.value = String(mins);
  if (secondsSelect) secondsSelect.value = secs2;
  if (timeInput) timeInput.value = fmt(getSessionDefault(room));

  setDurationError(false);

  tick();
})();
