// control.js (authority-driven; adjustable default 3:00; reset restores SESSION default; free pre-start adjust)
// UPDATED: dummy-proof duration UI (single MM:SS input + Apply)
// - Users type MM:SS directly (auto-sanitized + validated).
// - Duration only editable when IDLE.
// - +/- when IDLE redefine session default + server duration.
// - Keeps hidden minutesInput/secondsSelect in DOM (from control.html) for back-compat, but this file no longer depends on them.

const qs = new URLSearchParams(location.search);

// ===== ORIGINAL DEFAULT DURATION (3:00) =====
const DEFAULT_DURATION_MS = 180_000;

// ===== SESSION DEFAULT (per room, in-memory) =====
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

// Duration input (VISIBLE in your updated control.html)
const timeInput = document.getElementById("timeInput");
const applyDurationBtn = document.getElementById("applyDuration");
const durationError = document.getElementById("durationError");
const timeHint = document.getElementById("timeHint");

// Hidden back-compat placeholders (present but not required)
const minutesInput = document.getElementById("minutesInput");
const secondsSelect = document.getElementById("secondsSelect");

// WebSocket
let ws;

// Track the *currently intended* room + socket identity
let currentRoom = "DEMO";
let wsToken = 0;

// Reconnect guard
let reconnectTimer = null;

// Track rooms we've already "default-pushed"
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
let lastPhase = null;

// Prevent "server snapshot echo" from immediately undoing a user change.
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
  const mm = String(m).padStart(2, "0");
  const rr = String(r).padStart(2, "0");
  return `${mm}:${rr}`;
}

/**
 * Parse duration text into ms.
 * Accepts:
 * - "m:ss", "mm:ss"
 * - "mmss" (digits only) => "mm:ss"
 * - "m" (digits only) => minutes with :00 (e.g., "3" => "03:00")
 * Returns null if invalid/out of range.
 */
function parseDurationToMs(raw) {
  const s0 = (raw || "").trim();
  if (!s0) return null;

  // keep only digits and colon
  const s = s0.replace(/[^\d:]/g, "");

  // digits only cases
  if (/^\d+$/.test(s)) {
    if (s.length <= 2) {
      const mins = Number(s);
      if (!Number.isFinite(mins)) return null;
      const total = mins * 60;
      if (total < 5) return null;
      if (total > 59 * 60 + 59) return null;
      return total * 1000;
    }
    if (s.length === 3) {
      // "mss" => m:ss (last 2 are seconds)
      const mins = Number(s.slice(0, 1));
      const secs = Number(s.slice(1));
      if (!Number.isFinite(mins) || !Number.isFinite(secs)) return null;
      if (secs > 59) return null;
      const total = mins * 60 + secs;
      if (total < 5) return null;
      if (total > 59 * 60 + 59) return null;
      return total * 1000;
    }
    // take last 2 as seconds, rest as minutes (cap minutes later)
    const mins = Number(s.slice(0, -2));
    const secs = Number(s.slice(-2));
    if (!Number.isFinite(mins) || !Number.isFinite(secs)) return null;
    if (secs > 59) return null;
    const total = mins * 60 + secs;
    if (total < 5) return null;
    if (total > 59 * 60 + 59) return null;
    return total * 1000;
  }

  // colon format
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

/**
 * Sanitize + gently auto-format the input while typing.
 * - Allows only digits + a single colon
 * - Auto-inserts colon after 2 digits if user types 3-4 digits
 * - Caps minutes to 59 and seconds to 59 visually (but final validation still enforced)
 */
function normalizeDurationText(raw) {
  let s = String(raw || "").replace(/[^\d:]/g, "");

  // keep only first colon
  const firstColon = s.indexOf(":");
  if (firstColon !== -1) {
    s = s.slice(0, firstColon + 1) + s.slice(firstColon + 1).replace(/:/g, "");
  }

  // If no colon and >=3 digits, interpret as mmss-ish and insert colon before last 2
  if (!s.includes(":")) {
    const digits = s.replace(/\D/g, "");
    if (digits.length >= 3) {
      const mm = digits.slice(0, -2).slice(0, 2); // keep at most 2
      const ss = digits.slice(-2);
      s = `${mm}:${ss}`;
    } else {
      s = digits.slice(0, 2);
    }
  } else {
    // has colon, clamp parts length
    const [a, b = ""] = s.split(":");
    const mm = a.replace(/\D/g, "").slice(0, 2);
    const ss = b.replace(/\D/g, "").slice(0, 2);
    s = ss.length ? `${mm}:${ss}` : `${mm}:`;
  }

  // Visual clamping (don’t force when user is mid-second typing like "03:")
  const parts = s.split(":");
  if (parts.length === 2) {
    const mmRaw = parts[0];
    const ssRaw = parts[1];

    if (mmRaw.length) {
      const mmNum = Math.max(0, Math.min(59, Number(mmRaw)));
      if (Number.isFinite(mmNum)) parts[0] = String(mmNum).padStart(mmRaw.length === 2 ? 2 : 1, "0");
    }

    if (ssRaw.length === 2) {
      const ssNum = Math.max(0, Math.min(59, Number(ssRaw)));
      if (Number.isFinite(ssNum)) parts[1] = String(ssNum).padStart(2, "0");
    }

    s = parts.join(":");
  }

  return s;
}

function msToParts(ms) {
  const clamped = clampDurationMs(ms ?? DEFAULT_DURATION_MS) ?? DEFAULT_DURATION_MS;
  const totalSec = Math.floor(clamped / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return { mins, secs2: String(secs).padStart(2, "0") };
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
 * Don't trigger global hotkeys while user is typing
 */
function isTypingContext(e) {
  if (e?.metaKey || e?.ctrlKey || e?.altKey) return true;

  const el = document.activeElement;
  if (!el) return false;
  if (el.isContentEditable) return true;

  const tag = (el.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select" || tag === "button") return true;
  if (el.closest && el.closest('[contenteditable="true"]')) return true;

  return false;
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

// ---------- Duration UI helpers ----------
function setDurationError(on, msg) {
  if (!durationError) return;
  durationError.style.display = on ? "block" : "none";
  if (on && msg) durationError.textContent = msg;
}

function setDurationControlsEnabled(enabled) {
  if (timeInput) timeInput.disabled = !enabled;
  if (applyDurationBtn) applyDurationBtn.disabled = !enabled;
}

function echoDurationControlsIfNeeded() {
  const fallback = getSessionDefault(state.roomId || currentRoom);
  const ms = state.remainingMs ?? fallback;

  // Don’t fight the user while they’re typing in the duration box
  const editing = document.activeElement === timeInput;

  if (timeInput && !editing) {
    const desired = fmt(ms);
    if (desired !== lastInputEcho) {
      timeInput.value = desired;
      lastInputEcho = desired;
    }
  }

  // keep hidden placeholders synced (harmless)
  const { mins, secs2 } = msToParts(ms);
  if (minutesInput && !minutesInput.disabled) minutesInput.value = String(mins);
  if (secondsSelect && !secondsSelect.disabled) secondsSelect.value = secs2;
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

function applyDurationFromTextUI() {
  if (state.status !== "idle") {
    echoDurationControlsIfNeeded();
    return;
  }

  const raw = timeInput?.value || "";
  const ms = clampDurationMs(parseDurationToMs(raw));

  if (ms == null) {
    setDurationError(true, "Enter a valid duration (MM:SS, 0:05 to 59:59).");
    // snap back to current server/session value so user sees what’s “real”
    echoDurationControlsIfNeeded();
    return;
  }

  // normalize display text to canonical MM:SS
  if (timeInput) timeInput.value = fmt(ms);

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

  const editable = status === "idle";
  setDurationControlsEnabled(editable);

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
  echoDurationControlsIfNeeded();
}

// ---------- SESSION DEFAULT HELPERS (for +/- buttons) ----------
function applyIdleDeltaAsSessionDefault(deltaMs) {
  const roomId = state.roomId || currentRoom;

  if (state.status !== "idle") {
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

      pendingDurationMs = null;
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
}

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
document.getElementById("minus30")?.addEventListener("click", () => applyIdleDeltaAsSessionDefault(-30_000));
document.getElementById("plus30")?.addEventListener("click", () => applyIdleDeltaAsSessionDefault(30_000));
document.getElementById("minus10")?.addEventListener("click", () => applyIdleDeltaAsSessionDefault(-10_000));
document.getElementById("plus10")?.addEventListener("click", () => applyIdleDeltaAsSessionDefault(10_000));

// Duration input behaviors (dummy-proof)
if (timeInput) {
  timeInput.addEventListener("input", () => {
    if (state.status !== "idle") return;
    const normalized = normalizeDurationText(timeInput.value);
    if (normalized !== timeInput.value) timeInput.value = normalized;
    setDurationError(false);
  });

  timeInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      applyDurationFromTextUI();
      timeInput.blur();
    }
  });

  timeInput.addEventListener("blur", () => {
    if (state.status !== "idle") return;

    // If empty, snap back
    if (!timeInput.value.trim()) {
      echoDurationControlsIfNeeded();
      return;
    }

    // On blur, either apply (if valid) or snap back + show error
    const ms = clampDurationMs(parseDurationToMs(timeInput.value));
    if (ms == null) {
      setDurationError(true, "Enter a valid duration (MM:SS, 0:05 to 59:59).");
      echoDurationControlsIfNeeded();
      return;
    }
    timeInput.value = fmt(ms);
    setDurationError(false);
  });
}

applyDurationBtn?.addEventListener("click", () => applyDurationFromTextUI());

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

// hotkey safe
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

  // Ensure duration input starts sane even before first snapshot
  if (timeInput) timeInput.value = fmt(getSessionDefault(room));
  lastInputEcho = timeInput?.value || "";

  setDurationError(false);

  tick();
})();
