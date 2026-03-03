// control.js (authority-driven; adjustable default 3:00; reset restores DEFAULT duration; free pre-start adjust)
// UPDATED: dummy-proof duration UI (single MM:SS input + Apply)
// - Users type MM:SS directly (auto-sanitized + validated).
// - Duration only editable when IDLE.
// - +/- buttons adjust CURRENT remaining time (even in IDLE) but NEVER change the default duration.
// - Reset restores remaining back to DEFAULT (durationMs). Reset MUST NOT call setDuration.
// - Start uses "startMs" (one-off start) so server doesn't treat it as default.

const qs = new URLSearchParams(location.search);

// ===== ORIGINAL DEFAULT DURATION (3:00) =====
const DEFAULT_DURATION_MS = 180_000;

// ===== SESSION DEFAULT (per room, in-memory mirror of server default) =====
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

// Remaining can be 0..59:59 (buttons can take it to 0)
function clampRemainingMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return null;
  const clamped = Math.max(0, Math.min(MAX_DURATION_MS, n));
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
  durationMs: DEFAULT_DURATION_MS, // DEFAULT (only Apply changes this)
  deadlineMs: null,
  remainingMs: DEFAULT_DURATION_MS, // CURRENT remaining (buttons can change this)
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
 */
function parseDurationToMs(raw) {
  const s0 = (raw || "").trim();
  if (!s0) return null;

  const s = s0.replace(/[^\d:]/g, "");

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
      const mins = Number(s.slice(0, 1));
      const secs = Number(s.slice(1));
      if (!Number.isFinite(mins) || !Number.isFinite(secs)) return null;
      if (secs > 59) return null;
      const total = mins * 60 + secs;
      if (total < 5) return null;
      if (total > 59 * 60 + 59) return null;
      return total * 1000;
    }
    const mins = Number(s.slice(0, -2));
    const secs = Number(s.slice(-2));
    if (!Number.isFinite(mins) || !Number.isFinite(secs)) return null;
    if (secs > 59) return null;
    const total = mins * 60 + secs;
    if (total < 5) return null;
    if (total > 59 * 60 + 59) return null;
    return total * 1000;
  }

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

function normalizeDurationText(raw) {
  let s = String(raw || "").replace(/[^\d:]/g, "");
  const firstColon = s.indexOf(":");
  if (firstColon !== -1) {
    s = s.slice(0, firstColon + 1) + s.slice(firstColon + 1).replace(/:/g, "");
  }

  if (!s.includes(":")) {
    const digits = s.replace(/\D/g, "");
    if (digits.length >= 3) {
      const mm = digits.slice(0, -2).slice(0, 2);
      const ss = digits.slice(-2);
      s = `${mm}:${ss}`;
    } else {
      s = digits.slice(0, 2);
    }
  } else {
    const [a, b = ""] = s.split(":");
    const mm = a.replace(/\D/g, "").slice(0, 2);
    const ss = b.replace(/\D/g, "").slice(0, 2);
    s = ss.length ? `${mm}:${ss}` : `${mm}:`;
  }

  const parts = s.split(":");
  if (parts.length === 2) {
    const mmRaw = parts[0];
    const ssRaw = parts[1];

    if (mmRaw.length) {
      const mmNum = Math.max(0, Math.min(59, Number(mmRaw)));
      if (Number.isFinite(mmNum))
        parts[0] = String(mmNum).padStart(mmRaw.length === 2 ? 2 : 1, "0");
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
  const clamped = clampRemainingMs(ms ?? DEFAULT_DURATION_MS) ?? DEFAULT_DURATION_MS;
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

/**
 * IMPORTANT: start must use the SAME value the UI shows.
 * This returns a second-aligned snapshot of the live remaining time,
 * with a safe fallback to the room default.
 */
function getStartSnapshotMs() {
  const roomId = state.roomId || currentRoom;
  const fallbackDefault =
    clampDurationMs(state.durationMs ?? getSessionDefault(roomId)) ?? getSessionDefault(roomId);

  const live = liveRemainingMs();
  const snap = Math.floor(live / 1000) * 1000;
  const clamped = clampRemainingMs(snap);

  return clamped == null ? fallbackDefault : clamped;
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

// Duration input reflects DEFAULT only (durationMs), not remaining.
function echoDurationControlsIfNeeded() {
  const fallbackDefault = getSessionDefault(state.roomId || currentRoom);
  const defaultMs = clampDurationMs(state.durationMs ?? fallbackDefault) ?? fallbackDefault;

  const editing = document.activeElement === timeInput;

  if (timeInput && !editing) {
    const desired = fmt(defaultMs);
    if (desired !== lastInputEcho) {
      timeInput.value = desired;
      lastInputEcho = desired;
    }
  }

  const { mins, secs2 } = msToParts(defaultMs);
  if (minutesInput && !minutesInput.disabled) minutesInput.value = String(mins);
  if (secondsSelect && !secondsSelect.disabled) secondsSelect.value = secs2;
}

function applyDurationMs(ms) {
  const roomId = state.roomId || currentRoom;
  const next = clampDurationMs(ms);
  if (next == null) return false;

  setSessionDefault(roomId, next);
  pendingDurationMs = next;

  // When default changes, align remaining to it.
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
    echoDurationControlsIfNeeded();
    return;
  }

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
    timeHint.textContent = editable ? "Default duration. Apply before Start." : "Default locked (Reset to change).";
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

// ---------- +/- Buttons: adjust REMAINING ONLY (never default) ----------
function applyDeltaToRemaining(deltaMs) {
  const delta = Number(deltaMs);
  if (!Number.isFinite(delta) || delta === 0) return;

  send("adjustTime", { deltaMs: delta });

  if (state.status !== "running") {
    const base = clampRemainingMs(state.remainingMs ?? syncedBaseRemainingMs ?? 0) ?? 0;
    const next = clampRemainingMs(base + delta);
    if (next == null) return;

    syncedBaseRemainingMs = next;
    syncedReceivedAt = performance.now();
    state.remainingMs = next;
    lastPhase = null;
    updateUI();
  }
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

  try { ws?.close(); } catch {}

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
    try { parsed = JSON.parse(ev.data); } catch { return; }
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

    // Mirror server default into sessionDefaults.
    if (pendingDurationMs == null && typeof payload.durationMs === "number") {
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
  // Use the SAME value the preview is showing (second-aligned snapshot).
  const startMs = getStartSnapshotMs();

  // Keep local state aligned to avoid preview/start drift.
  syncedBaseRemainingMs = startMs;
  syncedReceivedAt = performance.now();
  state.remainingMs = startMs;
  lastPhase = null;
  updateUI();

  // IMPORTANT: send startMs so server doesn't treat it as default.
  send("start", { startMs });
}

function pause() {
  send("pause");
}

function resume() {
  send("resume");
}

function resetToDefault() {
  pendingDurationMs = null;

  // Default comes from server; use local state.durationMs (with fallback) for instant UI
  const roomId = state.roomId || currentRoom;
  const defaultMs = clampDurationMs(state.durationMs ?? getSessionDefault(roomId)) ?? getSessionDefault(roomId);

  syncedBaseRemainingMs = defaultMs;
  syncedReceivedAt = performance.now();
  state.remainingMs = defaultMs;
  lastPhase = null;

  setDurationError(false);
  updateUI();

  // IMPORTANT: no setDuration here. Reset must NOT rewrite default.
  send("reset");
}

// ---------- Bindings ----------
document.getElementById("minus30")?.addEventListener("click", () => applyDeltaToRemaining(-30_000));
document.getElementById("plus30")?.addEventListener("click", () => applyDeltaToRemaining(30_000));
document.getElementById("minus10")?.addEventListener("click", () => applyDeltaToRemaining(-10_000));
document.getElementById("plus10")?.addEventListener("click", () => applyDeltaToRemaining(10_000));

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

    if (!timeInput.value.trim()) {
      echoDurationControlsIfNeeded();
      return;
    }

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

  if (state.status === "paused") {
    resume();
    return;
  }

  if (state.status === "idle" || state.status === "finished") {
    // If it’s basically 0, reset remaining to default before starting
    if (rem <= 1000) {
      const roomId = state.roomId || currentRoom;
      const defaultMs = clampDurationMs(state.durationMs ?? getSessionDefault(roomId)) ?? getSessionDefault(roomId);

      syncedBaseRemainingMs = defaultMs;
      syncedReceivedAt = performance.now();
      state.remainingMs = defaultMs;
      lastPhase = null;

      updateUI();
      send("start", { startMs: defaultMs });
      return;
    }

    // Start from the same snapshot the UI shows.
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
  try { localStorage.setItem(PANEL_LS_KEY, "1"); } catch {}
}
function closePanel() {
  if (!roomPanel || !panelToggle) return;
  roomPanel.classList.remove("is-open");
  roomPanel.classList.add("is-closed");
  roomPanel.setAttribute("aria-hidden", "true");
  panelToggle.setAttribute("aria-expanded", "false");
  try { localStorage.setItem(PANEL_LS_KEY, "0"); } catch {}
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
      try { return localStorage.getItem(PANEL_LS_KEY); } catch { return null; }
    })();
    saved === "1" ? openPanel() : closePanel();
  }

  if (timeInput) timeInput.value = fmt(getSessionDefault(room));
  lastInputEcho = timeInput?.value || "";

  setDurationError(false);

  tick();
})();