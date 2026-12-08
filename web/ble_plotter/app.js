import {
  CHANNELS,
  RATE_HIGH_HZ,
  RATE_LIVE_HZ,
  RATE_LOG_HZ,
  RATE_LOG_MAX_HZ,
  SESSION_ABORT,
  SESSION_DRAIN,
  SESSION_FINALIZE,
  SESSION_PREPARE,
  SESSION_START,
  SESSION_STOP,
  captureBatchFrames,
} from "./protocol.js";
import { MultiPlot } from "./plot.js";
import {
  LabAttitudeTracker,
  OrientationCube,
  attitudeFromSensors,
} from "./orientation.js";
import { CsvLogger } from "./csv_log.js";
import { MagCalibrationStore } from "./mag_calibration.js";
import { HyroxSession, HYROX_PROFILE } from "./hyrox.js";
import { BLE_REMEMBER_HINT, PodRegistry, shelfLogCsv, shelfLogRows } from "./pod_registry.js?v=16.13";
import { StatusLogger } from "./status_log.js";

const statusEl = document.getElementById("status");
const rateEl = document.getElementById("rate");
const gapsEl = document.getElementById("gaps");
const metaEl = document.getElementById("meta");
const podCountEl = document.getElementById("podCount");
const healthyCountEl = document.getElementById("healthyCount");
const fleetRateEl = document.getElementById("fleetRate");
const fleetBatteryEl = document.getElementById("fleetBattery");
const podListEl = document.getElementById("podList");
const btnAddPod = document.getElementById("btnAddPod");
const btnReconnect = document.getElementById("btnReconnect");
const btnDisconnect = document.getElementById("btnDisconnect");
const togglesEl = document.getElementById("toggles");
const logRowsEl = document.getElementById("logRows");
const logStateEl = document.getElementById("logState");
const btnLogStart = document.getElementById("btnLogStart");
const btnLogStop = document.getElementById("btnLogStop");
const btnMagCal = document.getElementById("btnMagCal");
const btnLogDownload = document.getElementById("btnLogDownload");
const btnLogClear = document.getElementById("btnLogClear");
const hyroxStationEl = document.getElementById("hyroxStation");
const btnHyroxStart = document.getElementById("btnHyroxStart");
const btnHyroxStop = document.getElementById("btnHyroxStop");
const hyroxStateEl = document.getElementById("hyroxState");
const hyroxElapsedEl = document.getElementById("hyroxElapsed");
const hyroxRepsEl = document.getElementById("hyroxReps");
const hyroxCadenceEl = document.getElementById("hyroxCadence");
const hyroxEffortEl = document.getElementById("hyroxEffort");
const hyroxWorkEl = document.getElementById("hyroxWork");
const hyroxQualityEl = document.getElementById("hyroxQuality");
const testLabelEl = document.getElementById("testLabel");
const testIntervalEl = document.getElementById("testInterval");
const btnTestStart = document.getElementById("btnTestStart");
const btnTestStop = document.getElementById("btnTestStop");
const btnTestDownload = document.getElementById("btnTestDownload");
const btnShelfDownload = document.getElementById("btnShelfDownload");
const btnTestClear = document.getElementById("btnTestClear");
const testElapsedEl = document.getElementById("testElapsed");
const testRowsEl = document.getElementById("testRows");
const testStateEl = document.getElementById("testState");
const testLatestEl = document.getElementById("testLatest");

function setStatus(text, cls = "") {
  if (!statusEl) return;
  statusEl.textContent = text;
  statusEl.className = `status ${cls || ""}`;
}

try {
  if (!btnAddPod || !podListEl || !btnMagCal || !btnHyroxStart ||
      !btnTestStart || !btnTestStop || !btnTestDownload || !btnTestClear ||
      !testLabelEl || !testIntervalEl || !testElapsedEl || !testRowsEl ||
      !testStateEl || !testLatestEl || !document.getElementById("captureIntegrity")) {
    throw new Error("Lab HTML outdated — hard-refresh (Ctrl+Shift+R) and open lab.html?v=16.13");
  }

  const plotAccel = new MultiPlot(document.getElementById("plotAccel"), ["ax", "ay", "az"], {
    unit: "g",
    tickCount: 5,
  });
  const plotGyro = new MultiPlot(document.getElementById("plotGyro"), ["gx", "gy", "gz"], {
    unit: "dps",
    tickCount: 5,
  });
  const plotMag = new MultiPlot(document.getElementById("plotMag"), ["mx", "my", "mz"], {
    unit: "G",
    tickCount: 5,
  });
  const plots = [plotAccel, plotGyro, plotMag];
  const cube = new OrientationCube(document.getElementById("plotCube"), { smooth: 0.12 });
  const labAttitudes = new Map();
  let lastCubePodId = null;
  const logger = new CsvLogger();
  const magCal = new MagCalibrationStore();
  const registry = new PodRegistry();
  const hyrox = new HyroxSession();
  const statusLogger = new StatusLogger();
  let magCalRunning = false;
  let stopPending = false;
  let activeCaptureId = 0;
  let activeLogHz = 0;
  let captureState = "idle";
  let statusTestTimer = null;
  let statusCapturePending = false;

  for (const ch of CHANNELS) {
    const label = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = true;
    cb.addEventListener("change", () => {
      for (const p of plots) p.setChannelEnabled(ch.key, cb.checked);
    });
    label.append(cb, document.createTextNode(ch.label));
    togglesEl.append(label);
  }

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const name = tab.dataset.tab;
      document.querySelectorAll(".tab").forEach((t) => {
        t.classList.toggle("active", t === tab);
        t.setAttribute("aria-selected", t === tab ? "true" : "false");
      });
      document.querySelectorAll(".tab-panel").forEach((panel) => {
        const on = panel.id === `panel-${name}`;
        panel.hidden = !on;
        panel.classList.toggle("active", on);
      });
    });
  });

  function chooseLogRateHz() {
    const n = registry.list().filter((s) => s.status === "connected").length;
    /* 1 pod 448 Hz, several pods 224 Hz. The firmware packs 4 frames per
     * notify at these rates; startCapture() probes that and falls back to
     * 112 Hz if a link drops the larger packet. */
    return n <= 1 ? RATE_LOG_MAX_HZ : RATE_HIGH_HZ;
  }

  function newCaptureId() {
    const value = new Uint32Array(1);
    crypto.getRandomValues(value);
    return value[0] || (Date.now() >>> 0);
  }

  function capturePods() {
    return registry.list().map((s) => ({
      id: s.id,
      position: s.position,
      podId: s.podId,
      sync: s.sync,
      magCalibration: magCal.get(s.id),
      protocolVersion: s.protocolVersion,
      caps: s.caps || s.client.caps,
    }));
  }

  function requireSessionProtocol() {
    const missing = registry.list()
      .filter((s) => s.status === "connected")
      .filter((s) =>
        !(s.client.sessionV16Char || s.client.sessionChar) ||
        !(s.client.statusV16Char || s.client.statusChar)
      );
    if (missing.length) {
      throw new Error(
        `Session/status protocol unavailable on ${missing.map((s) => s.position).join(", ")}`
      );
    }
  }

  function rateMatches(status, logHz) {
    if (!status) return false;
    const applied = status.appliedRateHz ?? status.rateHz;
    const requested = status.requestedRateHz ?? status.rateHz;
    return applied === logHz || requested === logHz;
  }

  function updateIntegrityPanel() {
    const el = document.getElementById("captureIntegrity");
    if (!el) return;
    const sessions = registry.list().filter((s) => s.status === "connected");
    if (!sessions.length) {
      el.textContent = "Connect a pod to inspect capture integrity.";
      return;
    }
    el.replaceChildren();
    for (const s of sessions) {
      const status = s.sessionStatus || {};
      const line = document.createElement("div");
      line.className = "integrity-row";
      const mtu = status.attMtu || s.caps?.attMtu || "—";
      const hostHint = s.caps?.hostAttMtuHint;
      const applied = status.appliedRateHz ?? status.rateHz ?? s.client.meta.rate_hz;
      const requested = status.requestedRateHz ?? applied;
      const mtuNote =
        mtu === 23
          ? hostHint && hostHint > 23
            ? ` · MTU ${mtu} (host hint ${hostHint})`
            : ` · MTU ${mtu} (OS/WebBT often sticks here → motion v1)`
          : ` · MTU ${mtu}`;
        line.textContent =
        `${s.position}: proto v${s.protocolVersion || 1}` +
        ` · motion ${
          s.client.usesFusedMotion ? "fused" : s.client.usesV16Motion ? "v16" : "v1"
        } · ` +
        `${s.rate || 0}/${applied} Hz (req ${requested}) · ` +
        `gaps ${s.gaps || 0} · missing ${s.missingFrames || 0} · ` +
        `q ${status.queueDepth ?? 0}/${status.queueHighWater ?? 0} · ` +
        `drop s/t/n ${status.sensorDropped ?? 0}/` +
        `${status.transportDropped ?? 0}/${status.notifyFailures ?? 0}` +
        mtuNote +
        (status.drainDone ? " · drain✓" : "");
      el.append(line);
    }
  }

  /**
   * Start a capture. Batched rates are probed after PREPARE; if any link
   * drops the batched packet, fall back to 112 Hz with one frame per notify.
   */
  async function startCapture(logHz, extra = {}) {
    try {
      return await startCaptureAt(logHz, extra, captureBatchFrames(logHz));
    } catch (error) {
      if (!error.probeFailed) throw error;
      setStatus(`${error.message} — falling back to ${RATE_LOG_HZ} Hz`, "err");
      return startCaptureAt(RATE_LOG_HZ, extra, 1);
    }
  }

  async function startCaptureAt(logHz, extra, batch) {
    requireSessionProtocol();
    const preflight = registry.capturePreflightAll(logHz, batch);
    if (!preflight.ok) {
      const detail = preflight.warnings.join("; ");
      const proceed = window.confirm(
        `Capture preflight warnings at ${logHz} Hz:\n${detail}\n\nContinue anyway?`
      );
      if (!proceed) {
        throw new Error(`capture preflight blocked: ${detail}`);
      }
    }
    /* One sync before the capture, then no periodic writes until FINALIZE. */
    await registry.resyncAllQuiet();
    registry.quiet = true;
    const captureId = newCaptureId();
    activeCaptureId = captureId;
    activeLogHz = logHz;
    captureState = "prepare";
    try {
      const prepared = await registry.sessionCommandAll(
        SESSION_PREPARE,
        captureId,
        logHz,
        batch
      );
      if (prepared.some((s) => !s || !rateMatches(s, logHz) ||
          s.stateName !== "prepared")) {
        throw new Error("pod rejected the requested capture rate or prepare state");
      }
      if (batch > 1) {
        const failed = await registry.probeMotionBatch(batch);
        if (failed.length) {
          const probe = new Error(
            `${failed.join(", ")} did not deliver ${batch}-frame packets at ${logHz} Hz`
          );
          probe.probeFailed = true;
          throw probe;
        }
      }
      captureState = "configure";
      logger.start({
        liveRateHz: RATE_LIVE_HZ,
        logRateHz: logHz,
        batchFrames: batch,
        captureId,
        stillnessMs: 2000,
        preflightSummary: preflight.ok
          ? "ok"
          : preflight.warnings.join("; "),
        ...extra,
        pods: capturePods(),
      });
      const started = await registry.sessionCommandAll(
        SESSION_START,
        captureId,
        logHz
      );
      if (started.some((s) => !s || s.stateName !== "recording")) {
        throw new Error("pod did not enter recording state");
      }
      captureState = "bias_start";
      updateIntegrityPanel();
      return captureId;
    } catch (error) {
      try {
        await registry.sessionCommandAll(SESSION_ABORT, captureId);
      } catch (_) {
        /* Best-effort rollback when a pod rejected the lifecycle command. */
      }
      logger.stop();
      activeCaptureId = 0;
      activeLogHz = 0;
      captureState = "idle";
      registry.quiet = false;
      throw error;
    }
  }

  async function stopCapture({ restoreProfile = false } = {}) {
    if (!logger.recording || !activeCaptureId) return;
    const captureId = activeCaptureId;
    let failure = null;
    stopPending = true;
    captureState = "stop_requested";
    updateLogUi();
    try {
      /* Acknowledge STOP before labeling bias_end — otherwise a hung Write
       * Request leaves the logger in stop_requested forever while firmware
       * is still recording (seen with 2 pods @ 112 Hz). */
      const stopped = await registry.sessionCommandAll(SESSION_STOP, captureId);
      if (stopped.some((s) => !s || s.stateName !== "stop_requested")) {
        throw new Error("pod did not acknowledge stop request");
      }
      logger.beginEndStillness();
      updateLogUi();
      await new Promise((resolve) => setTimeout(resolve, 2000));
      captureState = "draining";
      logger.beginDrain();
      updateLogUi();
      const draining = await registry.sessionCommandAll(SESSION_DRAIN, captureId);
      if (draining.some((s) => !s || s.stateName !== "draining")) {
        throw new Error("pod did not enter draining state");
      }
      await registry.waitForDrain(captureId, { timeoutMs: 8000, pollMs: 100 });
      updateIntegrityPanel();
      const finalized = await registry.sessionCommandAll(
        SESSION_FINALIZE,
        captureId
      );
      if (finalized.some((s) => !s || s.stateName !== "finalized")) {
        throw new Error("pod did not finalize capture");
      }
      if (finalized.some((s) => s.errorReason)) {
        throw new Error("pod reported a finalize error");
      }
      logger.finalize();
    } catch (error) {
      failure = error;
      try {
        await registry.sessionCommandAll(SESSION_ABORT, captureId);
      } catch (_) {
        /* Keep the original failure; the link may already be unavailable. */
      }
    } finally {
      logger.stop();
      activeCaptureId = 0;
      activeLogHz = 0;
      captureState = "idle";
      try {
        if (restoreProfile) await registry.setWorkoutProfileAll(0);
        await registry.setRateAll(RATE_LIVE_HZ);
      } catch (error) {
        failure ||= error;
      }
      registry.quiet = false;
      await registry.resyncAllQuiet().catch(() => {});
      registry.clearIntegrityCounters();
      stopPending = false;
      updateLogUi();
      updateIntegrityPanel();
    }
    if (failure) throw failure;
  }

  function updateLogUi() {
    const n = registry.list().filter((s) => s.status === "connected").length;
    const drop = logger.droppedCount ? ` · dropped ${logger.droppedCount}` : "";
    logRowsEl.textContent = String(logger.rowCount);
    logStateEl.textContent = logger.recording
      ? `${logger.state} @ ${activeLogHz || chooseLogRateHz()} Hz${drop}`
      : `idle (live ${RATE_LIVE_HZ} Hz)${drop}`;
    btnLogStart.disabled = n < 1 || logger.recording || stopPending;
    btnLogStop.disabled = n < 1 || !logger.recording || stopPending;
    const selCaps = registry.selected?.caps || registry.selected?.client?.caps;
    btnMagCal.disabled =
      n < 1 || !selCaps?.hasMag || logger.recording || magCalRunning || stopPending;
    btnHyroxStart.disabled = n < 1 || hyrox.active || logger.recording;
    btnHyroxStop.disabled = !hyrox.active;
    btnLogDownload.disabled = logger.rowCount < 1;
    btnLogClear.disabled = logger.rowCount < 1 && !logger.recording;
    btnDisconnect.disabled = registry.list().length < 1;
  }

  function updateHyroxUi(now = performance.now()) {
    const stats = hyrox.snapshot(now);
    hyroxStateEl.textContent = stats.active
      ? `${stats.stationLabel} · ${stats.working ? "working" : "rest"}`
      : "Idle";
    hyroxElapsedEl.textContent = `${Math.floor(stats.elapsedMs / 60000)}:` +
      `${String(Math.floor(stats.elapsedMs / 1000) % 60).padStart(2, "0")}`;
    hyroxRepsEl.textContent = String(stats.reps);
    hyroxCadenceEl.textContent = stats.cadence
      ? `${Math.round(stats.cadence)} /min`
      : "—";
    hyroxEffortEl.textContent = stats.active
      ? `${Math.round(stats.effort * 100)}%`
      : "—";
    hyroxWorkEl.textContent = `${(stats.workMs / 1000).toFixed(1)} s`;
    hyroxQualityEl.textContent = stats.active
      ? "Use reps as candidate counts; validate each station against your own movement."
      : "Connect a pod and choose a station.";
  }

  function formatElapsed(seconds) {
    const whole = Math.max(0, Math.floor(seconds));
    return `${Math.floor(whole / 3600)}:` +
      `${String(Math.floor(whole / 60) % 60).padStart(2, "0")}:` +
      `${String(whole % 60).padStart(2, "0")}`;
  }

  function statusTestSnapshots() {
    return registry.list().map((session) => {
      const health = sensorHealth(session);
      return {
        id: session.id,
        podId: session.podId,
        position: session.position,
        status: session.status,
        sensorState: session.sensorStatus,
        health: health.text,
        expectedRateHz: session.client.meta.rate_hz || 0,
        observedRateHz: session.rate || 0,
        gaps: session.gaps || 0,
        missingFrames: session.missingFrames || 0,
        outliers: session.outliers || 0,
        totalFrames: session.totalFrames || 0,
        battery: session.battery,
        batteryReadError: session.batteryReadError,
        sessionStatus: session.sessionStatus,
        protocolVersion: session.protocolVersion,
        caps: session.caps || session.client.caps,
      };
    });
  }

  function renderLatestStatusRows() {
    testLatestEl.replaceChildren();
    for (const row of statusLogger.latestByDevice()) {
      const tr = document.createElement("tr");
      const battery = row.batteryValid
        ? `${row.batteryPercent}% (${(row.batteryMv / 1000).toFixed(2)} V)`
        : row.batteryReadError ? "read failed" : "unavailable";
      const values = [
        row.position,
        formatElapsed(row.elapsedSeconds),
        battery,
        `${row.connectionState} / ${row.sensorState}`,
        `${row.observedRateHz}/${row.expectedRateHz} Hz`,
        row.gaps,
        row.outliers,
      ];
      for (const value of values) {
        const td = document.createElement("td");
        td.textContent = String(value);
        tr.append(td);
      }
      testLatestEl.append(tr);
    }
  }

  function updateStatusTestUi() {
    const connected = registry.list().filter((s) => s.status === "connected").length;
    testElapsedEl.textContent = formatElapsed(statusLogger.elapsedSeconds);
    testRowsEl.textContent = String(statusLogger.rowCount);
    testStateEl.textContent = statusLogger.recording
      ? `${statusLogger.label || "unnamed"} · every ${statusLogger.intervalSeconds}s`
      : statusLogger.rowCount ? "stopped" : "idle";
    btnTestStart.disabled = connected < 1 || statusLogger.recording;
    btnTestStop.disabled = !statusLogger.recording;
    btnTestDownload.disabled = statusLogger.rowCount < 1;
    btnTestClear.disabled = statusLogger.rowCount < 1 && !statusLogger.recording;
    testLabelEl.disabled = statusLogger.recording;
    testIntervalEl.disabled = statusLogger.recording;
    renderLatestStatusRows();
  }

  async function captureStatusTest() {
    if (!statusLogger.recording || statusCapturePending) return;
    statusCapturePending = true;
    try {
      await registry.refreshAllBatteries();
      await registry.refreshAllSessionStatus();
    } catch (error) {
      console.warn("status-test battery refresh failed", error);
    } finally {
      statusLogger.capture(statusTestSnapshots(), document.visibilityState);
      statusCapturePending = false;
    }
  }

  logger.onChange = updateLogUi;
  statusLogger.onChange = updateStatusTestUi;

  function battLabel(b) {
    if (!b || !b.valid) return "batt —";
    return `batt ${b.percent}% (${(b.millivolts / 1000).toFixed(2)} V)`;
  }

  function podStatsText(s) {
    const capture = s.sessionStatus?.stateName
      ? ` · ${s.sessionStatus.stateName}`
      : "";
    const proto = s.protocolVersion ? ` · v${s.protocolVersion}` : "";
    return `${s.status} · ${s.rate || 0} Hz · gaps ${s.gaps}` +
      ` · miss ${s.missingFrames || 0}` +
      ` · sync ${s.sync.ok ? Math.round(s.sync.rttMs) + " ms RTT" : "off"}` +
      ` · ${battLabel(s.battery)} · outliers ${s.outliers || 0}${proto}${capture}`;
  }

  function sensorHealth(s) {
    if (s.status !== "connected") return { text: "disconnected", cls: "bad" };
    if (s.sensorStatus === "paused") {
      return { text: "peer connect hold", cls: "warn" };
    }
    if (performance.now() - s.lastFrameAt > 1500) {
      return { text: "stale stream", cls: "bad" };
    }
    /* Lifetime gaps stay in the integrity panel; health uses recent misses. */
    if ((s.recentMissingFrames || 0) > 0 || s.outliers) {
      return { text: "degraded", cls: "warn" };
    }
    return { text: "stream healthy", cls: "good" };
  }

  function updateFleetSummary(sessions) {
    const connected = sessions.filter((s) => s.status === "connected");
    const healthy = connected.filter((s) => sensorHealth(s).cls === "good");
    const rates = connected.map((s) => s.rate).filter((n) => n > 0);
    const batteries = connected
      .map((s) => s.battery)
      .filter((b) => b && b.valid);
    podCountEl.textContent = String(sessions.length);
    healthyCountEl.textContent = `${healthy.length}/${connected.length}`;
    fleetRateEl.textContent = rates.length
      ? String(Math.round(rates.reduce((a, b) => a + b, 0) / rates.length))
      : "—";
    fleetBatteryEl.textContent = batteries.length
      ? `${Math.round(batteries.reduce((a, b) => a + b.percent, 0) / batteries.length)}%`
      : "—";
  }

  /** Rate/battery ticks — update text only so rename inputs keep focus. */
  function updatePodCardStats(sessions, selectedId) {
    updateFleetSummary(sessions);
    for (const card of podListEl.querySelectorAll(".pod-card")) {
      const id = card.dataset.podId;
      const s = sessions.find((x) => x.id === id);
      if (!s) continue;
      card.classList.toggle("selected", s.id === selectedId);
      const muted = card.querySelector(".muted");
      if (muted) muted.textContent = podStatsText(s);
      const titleStrong = card.querySelector(".pod-title strong");
      const input = card.querySelector("input[data-pod-id]");
      const healthEl = card.querySelector("[data-role=health]");
      const batteryEl = card.querySelector("[data-role=battery]");
      const batteryMeter = card.querySelector("[data-role=battery-meter]");
      const metricEl = card.querySelector("[data-role=metric]");
      const health = sensorHealth(s);
      if (titleStrong && !(input && document.activeElement === input)) {
        titleStrong.textContent = s.position;
      }
      if (healthEl) {
        healthEl.textContent = health.text;
        healthEl.className = `health ${health.cls}`;
      }
      if (batteryEl) batteryEl.textContent = battLabel(s.battery);
      if (batteryMeter) {
        batteryMeter.value = s.battery?.valid ? s.battery.percent : 0;
      }
      if (metricEl) {
        metricEl.textContent =
          `activity ${Math.round((s.activity || 0) * 100)}% · ` +
          `frames ${s.totalFrames || 0} · missing ${s.missingFrames || 0} · ` +
          `outliers ${s.outliers || 0}`;
      }
    }
    updateSelectedStats();
    updateIntegrityPanel();
  }

  function renderPods(sessions, selectedId) {
    const drafts = {};
    let focusId = null;
    let selStart = 0;
    let selEnd = 0;
    for (const input of podListEl.querySelectorAll("input[data-pod-id]")) {
      drafts[input.dataset.podId] = input.value;
      if (document.activeElement === input) {
        focusId = input.dataset.podId;
        selStart = input.selectionStart ?? 0;
        selEnd = input.selectionEnd ?? 0;
      }
    }

    podCountEl.textContent = String(sessions.length);
    updateFleetSummary(sessions);
    podListEl.innerHTML = "";
    for (const s of sessions) {
      const card = document.createElement("article");
      card.className = `pod-card${s.id === selectedId ? " selected" : ""}`;
      card.dataset.podId = s.id;
      card.style.borderColor = s.color;

      const title = document.createElement("div");
      title.className = "pod-title";
      title.innerHTML = `<span class="swatch" style="background:${s.color}"></span>
        <strong>${s.position}</strong>
        <span class="muted">${podStatsText(s)}</span>`;

      const health = sensorHealth(s);
      const healthRow = document.createElement("div");
      healthRow.className = "pod-health";
      healthRow.innerHTML =
        `<span data-role="health" class="health ${health.cls}">${health.text}</span>` +
        `<span data-role="battery">${battLabel(s.battery)}</span>` +
        `<meter data-role="battery-meter" min="0" max="100" value="${s.battery?.valid ? s.battery.percent : 0}"></meter>`;

      const liveFigure = document.createElement("figure");
      liveFigure.className = "mini-plot-wrap";
      liveFigure.innerHTML = "<figcaption>Live activity · gyro norm / accel norm</figcaption>";
      const liveCanvas = document.createElement("canvas");
      liveCanvas.className = "mini-plot";
      liveCanvas.width = 360;
      liveCanvas.height = 76;
      liveCanvas.dataset.podId = s.id;
      liveFigure.append(liveCanvas);

      const metric = document.createElement("div");
      metric.className = "pod-metric";
      metric.dataset.role = "metric";
      metric.textContent =
        `activity ${Math.round((s.activity || 0) * 100)}% · outliers ${s.outliers || 0}`;

      const actions = document.createElement("div");
      actions.className = "pod-actions";

      const nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.maxLength = 20;
      nameInput.dataset.podId = s.id;
      nameInput.value = drafts[s.id] ?? s.position;
      nameInput.placeholder = "position name";
      nameInput.title = "Written to the pod NVS and used as BLE advertised name";

      const btnSave = document.createElement("button");
      btnSave.type = "button";
      btnSave.textContent = "Rename";
      btnSave.addEventListener("click", async () => {
        try {
          await registry.rename(s.id, nameInput.value);
          setStatus(`Renamed pod to "${nameInput.value}"`, "ok");
        } catch (e) {
          setStatus(String(e.message || e), "err");
        }
      });

      const btnSelect = document.createElement("button");
      btnSelect.type = "button";
      btnSelect.textContent = "Select";
      btnSelect.addEventListener("click", () => registry.select(s.id));

      const btnSync = document.createElement("button");
      btnSync.type = "button";
      btnSync.textContent = "Sync";
      btnSync.addEventListener("click", async () => {
        try {
          await registry.resync(s.id);
          setStatus(`Synced ${s.position}`, "ok");
        } catch (e) {
          setStatus(String(e.message || e), "err");
        }
      });

      const btnDrop = document.createElement("button");
      btnDrop.type = "button";
      btnDrop.textContent = "Remove";
      btnDrop.addEventListener("click", async () => {
        for (const p of plots) p.removeSeries(s.id);
        await registry.disconnect(s.id);
        updateSelectedStats();
        updateLogUi();
      });

      const btnForget = document.createElement("button");
      btnForget.type = "button";
      btnForget.textContent = "Forget";
      btnForget.title = "Disconnect and stop auto-reconnect for this pod";
      btnForget.addEventListener("click", async () => {
        for (const p of plots) p.removeSeries(s.id);
        const forgot = await registry.forget(s.id);
        updateSelectedStats();
        updateLogUi();
        setStatus(
          forgot
            ? `Forgot ${s.position}. It will not auto-reconnect until Add pod.`
            : `Removed ${s.position}. This Chrome cannot forget it — revoke Bluetooth for this site, then reload.`,
          forgot ? "ok" : "err"
        );
      });

      actions.append(nameInput, btnSave, btnSelect, btnSync, btnDrop, btnForget);
      card.append(title, healthRow, liveFigure, metric, actions);
      podListEl.append(card);

      if (focusId === s.id) {
        nameInput.focus();
        nameInput.setSelectionRange(selStart, selEnd);
      }
    }
    updateSelectedStats();
    updateLogUi();
  }

  function updateSelectedStats() {
    const sel = registry.selected;
    if (!sel) {
      rateEl.textContent = "—";
      gapsEl.textContent = "0";
      metaEl.textContent = "—";
      setStatus(registry.list().length ? "Select a pod" : "No pods connected");
      return;
    }
    rateEl.textContent = String(sel.rate || 0);
    gapsEl.textContent = String(sel.gaps || 0);
    const m = sel.client.meta;
    const batt = battLabel(sel.battery);
    const caps = sel.caps || sel.client.caps;
    const hasMag = Boolean(caps?.hasMag);
    const magState = hasMag
      ? magCal.get(sel.id) ? "mag=calibrated" : "mag=RAW"
      : "mag=none";
    const hw = caps?.hwRev ? `hw=v${caps.hwRev} · ` : "";
    metaEl.textContent =
      `${sel.position} · mode=${sel.mode ? "multi" : "single"} · ${batt} · ` +
      `${hw}${magState} · a=${m.accel_lsb_per_g} LSB/g  ` +
      `g=${m.gyro_lsb_per_dps} LSB/dps  m=${m.mag_lsb_per_gauss} LSB/G`;
  }

  registry.onChange = (sessions, selectedId) => {
    const ids = new Set(sessions.map((s) => s.id));
    for (const id of [...labAttitudes.keys()]) {
      if (!ids.has(id)) labAttitudes.delete(id);
    }
    if (selectedId !== lastCubePodId) {
      cube.reset();
      lastCubePodId = selectedId;
    }
    for (const p of plots) {
      for (const id of [...p.series.keys()]) {
        if (!ids.has(id)) p.removeSeries(id);
      }
      for (const s of sessions) p.ensureSeries(s.id, s.color);
    }
    renderPods(sessions, selectedId);
    updateStatusTestUi();
    updateIntegrityPanel();
  };
  registry.onStats = (sessions, selectedId) => {
    updatePodCardStats(sessions, selectedId);
    updateStatusTestUi();
  };

  function sessionHasMag(session) {
    const caps = session?.caps || session?.client?.caps;
    return Boolean(caps?.hasMag);
  }

  registry.onFrame = (session, frame, syncedMs, quality) => {
    const hasMag = sessionHasMag(session);
    if (hasMag) magCal.observe(session.id, frame.eng);
    const cleanFrame = { ...frame, eng: quality?.eng || frame.eng };
    hyrox.update(session, cleanFrame.eng);
    /* Keep plot density near live rate even while the pod streams at log rate. */
    const deviceHz = session.client.meta.rate_hz || RATE_LIVE_HZ;
    const keepEvery = Math.max(1, Math.round(deviceHz / RATE_LIVE_HZ));
    session._plotTick = (session._plotTick || 0) + 1;
    if (session._plotTick % keepEvery === 0) {
      plotAccel.pushSeries(session.id, cleanFrame.eng);
      plotGyro.pushSeries(session.id, cleanFrame.eng);
      if (hasMag) plotMag.pushSeries(session.id, cleanFrame.eng);
    }

    if (!cleanFrame.quat && !hasMag) {
      let att = labAttitudes.get(session.id);
      if (!att) {
        att = new LabAttitudeTracker();
        labAttitudes.set(session.id, att);
      }
      const q = att.update(cleanFrame.eng, syncedMs);
      if (registry.selectedId === session.id) {
        cube.setQuaternion(q.qw, q.qx, q.qy, q.qz);
      }
    }

    if (registry.selectedId === session.id) {
      if (cleanFrame.quat) {
        cube.setQuaternion(
          cleanFrame.quat.qw,
          cleanFrame.quat.qx,
          cleanFrame.quat.qy,
          cleanFrame.quat.qz
        );
      } else if (hasMag) {
        const { ax, ay, az } = cleanFrame.eng;
        const { mx, my, mz } = magCal.apply(session.id, cleanFrame.eng);
        const att = attitudeFromSensors(ax, ay, az, mx, my, mz);
        cube.setAttitude(att.roll, att.pitch, att.yaw);
      }
      rateEl.textContent = String(session.rate || 0);
      gapsEl.textContent = String(session.gaps || 0);
    }

    logger.push(frame, {
      position: session.position,
      deviceId: session.id,
      podId: session.podId,
      rateHz: session.client.meta.rate_hz,
      hasMag,
      fused: Boolean(session.client.usesFusedMotion),
      sessionStatus: session.sessionStatus,
      missingFrames: session.missingFrames || 0,
      gapEvents: session.gaps || 0,
    });
    updateHyroxUi();
  };

  btnHyroxStart.addEventListener("click", async () => {
    const selected = registry.selected;
    if (!selected || hyrox.active) return;
    const station = hyroxStationEl.value;
    const logHz = chooseLogRateHz();
    try {
      setStatus(`Preparing HYROX ${station} at ${logHz} Hz…`);
      await registry.setWorkoutProfileAll(HYROX_PROFILE);
      hyrox.start(station, selected.id);
      await startCapture(logHz, {
        trainingProfile: HYROX_PROFILE,
        trainingStation: station,
      });
      setStatus("Hold still for 2 s, then start the station", "ok");
      updateLogUi();
    } catch (e) {
      hyrox.stop();
      setStatus(String(e.message || e), "err");
    }
  });

  btnHyroxStop.addEventListener("click", async () => {
    if (!hyrox.active) return;
    hyroxStateEl.textContent = "End stillness";
    setStatus("Hold still for 2 s to close the HYROX set", "ok");
    try {
      await stopCapture({ restoreProfile: true });
      hyrox.stop();
      setStatus("HYROX set saved — live monitor restored", "ok");
    } catch (e) {
      setStatus(String(e.message || e), "err");
    }
    updateLogUi();
  });

  btnTestStart.addEventListener("click", async () => {
    const connected = registry.list().filter((s) => s.status === "connected").length;
    if (!connected || statusLogger.recording) return;
    const intervalSeconds = Number(testIntervalEl.value);
    statusLogger.start({
      intervalSeconds,
      label: testLabelEl.value,
    });
    await captureStatusTest();
    statusTestTimer = setInterval(captureStatusTest, intervalSeconds * 1000);
    setStatus(
      `Status test started for ${connected} pod${connected === 1 ? "" : "s"} ` +
      `— sample every ${intervalSeconds}s`,
      "ok"
    );
  });

  btnTestStop.addEventListener("click", () => {
    if (statusTestTimer) clearInterval(statusTestTimer);
    statusTestTimer = null;
    statusLogger.stop();
    setStatus("Status test stopped — download the CSV before clearing", "ok");
  });

  btnTestDownload.addEventListener("click", () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    statusLogger.download(`c3_tracker_status_${stamp}.csv`);
  });

  if (btnShelfDownload) {
    btnShelfDownload.addEventListener("click", () => {
      const rows = shelfLogRows();
      if (!rows.length) {
        setStatus("Shelf log is empty — connect a pod once", "err");
        return;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const blob = new Blob([shelfLogCsv()], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `c3_shelf_${stamp}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  btnTestClear.addEventListener("click", () => {
    if (statusTestTimer) clearInterval(statusTestTimer);
    statusTestTimer = null;
    statusLogger.clear();
  });

  let reconnecting = false;
  async function reconnectPods() {
    if (reconnecting) return;
    if (!navigator.bluetooth?.getDevices) {
      setStatus(BLE_REMEMBER_HINT, "err");
      return;
    }
    reconnecting = true;
    if (btnReconnect) btnReconnect.disabled = true;
    try {
      setStatus("Reconnecting known pods…");
      const { connected, missing, unavailable } = await registry.reconnectKnown({
        onProgress: (label) => setStatus(`Looking for ${label}…`),
      });
      if (unavailable) {
        setStatus(BLE_REMEMBER_HINT, "err");
        return;
      }
      const who = missing.length ? ` · ${missing.join(", ")} asleep or out of range` : "";
      setStatus(
        `Reconnected ${connected.length} of ${connected.length + missing.length}${who}`,
        missing.length ? "err" : "ok"
      );
    } catch (e) {
      setStatus(String(e.message || e), "err");
    } finally {
      reconnecting = false;
      if (btnReconnect) btnReconnect.disabled = false;
    }
  }

  if (btnReconnect) btnReconnect.addEventListener("click", () => reconnectPods());

  btnAddPod.addEventListener("click", async () => {
    if (btnAddPod.disabled) return;
    btnAddPod.disabled = true;
    const prev = btnAddPod.textContent;
    btnAddPod.textContent = "Waiting…";
    try {
      setStatus("Opening Bluetooth picker…");
      const session = await registry.addPod();
      setStatus(`Added ${session.position}`, "ok");
    } catch (e) {
      console.error(e);
      const msg = String(e.message || e);
      if (/cancel|choos/i.test(msg)) {
        setStatus("Add pod cancelled");
      } else {
        setStatus(msg, "err");
      }
    } finally {
      btnAddPod.disabled = false;
      btnAddPod.textContent = prev;
    }
  });

  btnDisconnect.addEventListener("click", async () => {
    if (logger.recording && activeCaptureId) {
      await registry.sessionCommandAll(SESSION_ABORT, activeCaptureId).catch(() => {});
      logger.stop();
      activeCaptureId = 0;
      activeLogHz = 0;
      captureState = "idle";
      registry.quiet = false;
    }
    for (const p of plots) {
      for (const id of [...p.series.keys()]) p.removeSeries(id);
    }
    await registry.disconnectAll();
    updateLogUi();
    setStatus("Disconnected all pods");
  });

  btnLogStart.addEventListener("click", async () => {
    const logHz = chooseLogRateHz();
    try {
      setStatus(`Preparing capture at ${logHz} Hz…`);
      await startCapture(logHz);
      setStatus(`Hold completely still for 2 s — bias start`, "ok");
      setTimeout(() => {
        if (logger.recording && logger.phase === "motion" && !stopPending) {
          setStatus(`Move now — logging @ ${activeLogHz || logHz} Hz`, "ok");
        }
      }, 2200);
    } catch (e) {
      setStatus(String(e.message || e), "err");
    }
  });
  btnLogStop.addEventListener("click", async () => {
    setStatus("Hold completely still for 2 s — bias end", "ok");
    try {
      await stopCapture();
      setStatus(`Log stopped — live monitor @ ${RATE_LIVE_HZ} Hz`);
    } catch (e) {
      setStatus(String(e.message || e), "err");
    }
    updateLogUi();
  });
  btnMagCal.addEventListener("click", async () => {
    const sel = registry.selected;
    if (!sel || magCalRunning) return;
    if (!sessionHasMag(sel)) {
      setStatus("This pod has no magnetometer", "err");
      return;
    }
    magCalRunning = true;
    magCal.start(sel.id);
    updateLogUi();
    try {
      /* 30 s: full sphere / figure-8 needs more than yaw spins on a table. */
      for (let remaining = 30; remaining > 0; remaining--) {
        const p = magCal.progress();
        const cov = p
          ? `X ${p.half[0].toFixed(2)}${p.ok[0] ? "✓" : "·"} ` +
            `Y ${p.half[1].toFixed(2)}${p.ok[1] ? "✓" : "·"} ` +
            `Z ${p.half[2].toFixed(2)}${p.ok[2] ? "✓" : "·"} G · n=${p.samples}`
          : "waiting for samples";
        setStatus(
          `Figure-8 + tumble ${sel.position} (not table-spin) · ${remaining}s · ${cov}`
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      const cal = magCal.finish();
      updateSelectedStats();
      setStatus(
        `Mag calibrated from ${cal.samples} samples ` +
          `(half-range X/Y/Z=${cal.halfRangeG.map((v) => v.toFixed(2)).join("/")} G)`,
        "ok"
      );
    } catch (e) {
      setStatus(String(e.message || e), "err");
    } finally {
      magCalRunning = false;
      updateLogUi();
    }
  });
  btnLogClear.addEventListener("click", () => logger.clear());
  btnLogDownload.addEventListener("click", () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    logger.download(`c3_tracker_${stamp}.csv`);
  });

  setInterval(() => {
    /* Battery and status reads compete with capture notifies on every link. */
    if (registry.list().length && !statusLogger.recording && !logger.recording) {
      registry.refreshAllBatteries().catch(() => {});
      registry.refreshAllSessionStatus().catch(() => {});
      updatePodCardStats(registry.list(), registry.selectedId);
    }
  }, 15000);
  setInterval(() => {
    if (registry.list().length) {
      updatePodCardStats(registry.list(), registry.selectedId);
    }
    if (statusLogger.recording) updateStatusTestUi();
  }, 1000);

  function drawMiniPlot(canvas, history) {
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = "#655862";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h - 1);
    ctx.lineTo(w, h - 1);
    ctx.stroke();
    if (history.length < 2) return;
    const draw = (key, color, scale) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      history.forEach((sample, i) => {
        const x = (i / (history.length - 1)) * w;
        const y = h - 3 - Math.min(1, sample[key] / scale) * (h - 6);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    };
    draw("gyro", "#f0a030", 360);
    draw("activity", "#3d9cf0", 1);
  }

  function drawFleetMiniPlots() {
    for (const canvas of podListEl.querySelectorAll("canvas[data-pod-id]")) {
      const session = registry.get(canvas.dataset.podId);
      if (session) drawMiniPlot(canvas, session.history);
    }
  }

  function raf() {
    for (const p of plots) p.draw();
    cube.draw();
    drawFleetMiniPlots();
    updateHyroxUi();
    requestAnimationFrame(raf);
  }
  requestAnimationFrame(raf);
  updateLogUi();
  updateStatusTestUi();
  updateIntegrityPanel();
  setStatus("Ready — click Add pod, or wait for known pods");
  reconnectPods();
} catch (e) {
  console.error(e);
  setStatus(String(e.message || e), "err");
}
