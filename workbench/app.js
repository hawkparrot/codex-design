(() => {
  "use strict";

  const state = {
    mode: "browse",
    inspectorAction: "comment",
    leftDrawer: null,
    rightOpen: false,
    selectedTarget: null,
    adjustOpen: false,
    inspectorTab: "simple",
    breakpoint: "desktop",
    theme: "dark",
    zoom: 100,
    hoveredTarget: null,
    proposedAdjustments: [],
    comments: [],
    snapshots: [],
    saving: false,
    tweakView: "simple",
    tweakCommitted: new Map(),
    tweakPreview: new Map(),
    tweakBaseValues: {},
    tweakDirty: false,
    tweakSaving: false,
    rollbackSelection: null,
    rollbackConfirming: false,
    revision: 0,
    project: null,
    generateReadiness: null,
    verificationRequesting: false,
    generating: false,
    directions: [],
    selectedDirectionId: null,
    canvasUrl: null,
    collaboration: null,
    activity: [],
    activityDetailId: null,
    commentContext: null,
    anchorGeometry: { nodes: new Map(), document: null },
    resolvingCommentId: null,
  };

  const token = new URLSearchParams(location.search).get("token")
    ?? document.querySelector('meta[name="cxd-session"]')?.content
    ?? null;
  const channel = globalThis.crypto?.randomUUID?.() ?? `channel-${Date.now()}`;
  const elements = {
    body: document.body,
    projectLabel: document.querySelector("[data-project-label]"),
    localRevision: document.querySelector('[data-testid="local-revision"]'),
    activityTrigger: document.querySelector('[data-testid="activity-trigger"]'),
    activityCount: document.querySelector("[data-activity-count]"),
    activityDrawer: document.querySelector('[data-testid="activity-drawer"]'),
    activityList: document.querySelector("[data-activity-list]"),
    activityDetail: document.querySelector("[data-activity-detail]"),
    activityLive: document.querySelector("[data-activity-live]"),
    watcherConnected: document.querySelector('[data-testid="watcher-connected"]'),
    directionTrigger: document.querySelector('[data-testid="direction-trigger"]'),
    directionLabel: document.querySelector("[data-direction-label]"),
    directionList: document.querySelector("[data-direction-list]"),
    leftDrawer: document.querySelector('[data-testid="left-drawer"]'),
    rightPanel: document.querySelector('[data-testid="right-panel"]'),
    scrim: document.querySelector("[data-drawer-scrim]"),
    canvasViewport: document.querySelector('[data-testid="canvas-viewport"]'),
    canvasFrame: document.querySelector('[data-testid="canvas-frame"]'),
    annotate: document.querySelector('[data-testid="annotate-toggle"]'),
    inspectorActionTabs: document.querySelector('[data-testid="inspector-action-tabs"]'),
    inspectorActionButtons: [...document.querySelectorAll("[data-inspector-action]")],
    modeLabel: document.querySelector("[data-mode-label]"),
    revisionLabel: document.querySelector("[data-revision-label]"),
    zoomLabel: document.querySelector("[data-zoom-label]"),
    zoomOutput: document.querySelector("[data-zoom-output]"),
    saveLabel: document.querySelector("[data-save-label]"),
    toast: document.querySelector("[data-toast]"),
    controlPreview: document.querySelector('[data-testid="control-preview"]'),
    previewType: document.querySelector("[data-preview-type]"),
    previewNode: document.querySelector("[data-preview-node]"),
    previewBounds: document.querySelector("[data-preview-bounds]"),
    previewRole: document.querySelector("[data-preview-role]"),
    previewLayout: document.querySelector("[data-preview-layout]"),
    previewTokens: document.querySelector("[data-preview-tokens]"),
    commentLayer: document.querySelector("[data-comment-layer]"),
    panelPlaceholder: document.querySelector("[data-panel-placeholder]"),
    annotationComposer: document.querySelector("[data-annotation-composer]"),
    annotationActions: document.querySelector("[data-annotation-actions]"),
    verificationAction: document.querySelector('[data-testid="verification-action"]'),
    panelMode: document.querySelector("[data-panel-mode]"),
    panelTitle: document.querySelector("[data-panel-title]"),
    contextBounds: document.querySelector("[data-context-bounds]"),
    contextViewport: document.querySelector("[data-context-viewport]"),
    contextRole: document.querySelector("[data-context-role]"),
    contextTokens: document.querySelector("[data-context-tokens]"),
    contextLayout: document.querySelector("[data-context-layout]"),
    commentInput: document.querySelector("[data-comment-input]"),
    adjustDisclosure: document.querySelector("[data-adjust-disclosure]"),
    proposalFields: document.querySelector("[data-proposal-fields]"),
    colorSwatch: document.querySelector("[data-color-swatch]"),
    saveComment: document.querySelector("[data-save-comment]"),
    verificationLabel: document.querySelector("[data-verification-label]"),
    verificationDescription: document.querySelector("[data-verification-description]"),
    handoffAction: document.querySelector('[data-testid="handoff-action"]'),
    handoffLabel: document.querySelector("[data-handoff-label]"),
    handoffDescription: document.querySelector("[data-handoff-description]"),
    tweakInspector: document.querySelector('[data-testid="tweak-inspector"]'),
    tweakTabs: [...document.querySelectorAll("[data-tweak-view]")],
    tweakPanels: [...document.querySelectorAll("[data-tweak-view-panel]")],
    tweakScroll: document.querySelector(".tweak-scroll"),
    tweakInputs: [...document.querySelectorAll("[data-tweak-property]")],
    fontSizeGuidance: document.querySelector("[data-font-size-guidance]"),
    tweakCode: document.querySelector("[data-tweak-code]"),
    tweakActions: document.querySelector("[data-tweak-actions]"),
    discardTweaks: document.querySelector("[data-discard-tweaks]"),
    saveTweaks: document.querySelector("[data-save-tweaks]"),
    historyList: document.querySelector("[data-history-list]"),
    historyCount: document.querySelector("[data-history-count]"),
    rollback: document.querySelector("[data-rollback]"),
    rollbackConfirmation: document.querySelector("[data-rollback-confirmation]"),
    cancelRollback: document.querySelector("[data-cancel-rollback]"),
    confirmRollback: document.querySelector("[data-confirm-rollback]"),
  };

  let toastTimer = 0;
  let lastFocus = null;
  let eventSource = null;
  let eventErrors = 0;
  let eventConnectionOpen = false;
  let eventFallbackPolling = false;
  let recoveryPolling = false;
  let pollTimer = 0;
  let pollRefreshRunning = false;
  let refreshTimer = 0;
  let refreshGeneration = 0;
  let queuedRefreshGeneration = 0;
  let refreshController = null;
  let refreshWaiters = [];
  let lastRefreshErrorMessage = null;
  let pageTornDown = false;
  let lastAnnouncedRevision = null;
  let lastAnnouncedWatcher = null;
  let lastAnchorRequestKey = null;
  const refreshWaiterMaxAttempts = 4;
  const refreshWaiterTimeoutMs = 2_000;

  const workbenchEventTypes = Object.freeze([
    "revision-changed",
    "feedback-changed",
    "directions-changed",
    "watcher-changed",
    "verification-changed",
    "handoff-changed",
  ]);

  function showToast(message) {
    if (pageTornDown) return;
    elements.toast.textContent = message;
    elements.toast.dataset.visible = "true";
    globalThis.clearTimeout(toastTimer);
    toastTimer = globalThis.setTimeout(() => {
      elements.toast.dataset.visible = "false";
    }, 2400);
  }

  function isAbortError(error) {
    return error instanceof DOMException
      ? error.name === "AbortError"
      : Boolean(error && typeof error === "object" && error.name === "AbortError");
  }

  async function refreshCommittedMutation(minimumRevision) {
    try {
      await scheduleAuthoritativeRefresh({
        minimumRevision,
        immediate: true,
        failureMode: "durable-mutation",
      });
      return true;
    } catch (error) {
      if (pageTornDown || isAbortError(error)) return false;
      recoveryPolling = true;
      reconcilePolling();
      elements.saveLabel.textContent = "Saved locally · refresh pending";
      showToast("Saved locally. Refresh pending; reconnecting to authoritative state.");
      return false;
    }
  }

  function finiteNumber(value, minimum, maximum) {
    return typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum;
  }

  function normalizeTarget(input) {
    if (!input || typeof input !== "object") return null;
    const nodeId = input.nodeId;
    const kind = input.kind === "direction" || input.kind === "node" || input.kind === "region"
      ? input.kind
      : nodeId === undefined ? "region" : "node";
    if (nodeId !== undefined && (typeof nodeId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(nodeId))) return null;
    const bbox = input.bbox;
    if (
      !bbox
      || !finiteNumber(bbox.x, 0, 1)
      || !finiteNumber(bbox.y, 0, 1)
      || !finiteNumber(bbox.width, Number.EPSILON, 1)
      || !finiteNumber(bbox.height, Number.EPSILON, 1)
      || bbox.x + bbox.width > 1.001
      || bbox.y + bbox.height > 1.001
    ) return null;
    const documentRect = input.documentRect;
    if (kind === "region" && documentRect !== undefined && (
      !finiteNumber(documentRect.x, 0, 1)
      || !finiteNumber(documentRect.y, 0, 1)
      || !finiteNumber(documentRect.width, Number.EPSILON, 1)
      || !finiteNumber(documentRect.height, Number.EPSILON, 1)
      || documentRect.x + documentRect.width > 1.001
      || documentRect.y + documentRect.height > 1.001
    )) return null;
    const bounds = input.bounds;
    if (!bounds || !finiteNumber(bounds.width, 0, 100000) || !finiteNumber(bounds.height, 0, 100000)) return null;
    const type = typeof input.type === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(input.type)
      ? input.type
      : nodeId === undefined ? "region" : "element";
    const role = typeof input.role === "string" && input.role.length <= 120 ? input.role : "element";
    const tokens = Array.isArray(input.tokens)
      ? input.tokens.filter((token) => typeof token === "string" && token.length <= 120).slice(0, 24)
      : [];
    const layout = input.layout && typeof input.layout === "object"
      ? {
          display: typeof input.layout.display === "string" ? input.layout.display.slice(0, 60) : "unknown",
          position: typeof input.layout.position === "string" ? input.layout.position.slice(0, 60) : "unknown",
        }
      : { display: "unknown", position: "unknown" };
    return {
      kind,
      ...(nodeId === undefined ? {} : { nodeId }),
      type,
      role,
      bounds: { width: Math.round(bounds.width), height: Math.round(bounds.height) },
      bbox: { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height },
      ...(documentRect === undefined ? {} : {
        documentRect: {
          x: documentRect.x,
          y: documentRect.y,
          width: documentRect.width,
          height: documentRect.height,
        },
      }),
      tokens,
      layout,
      capabilities: {
        fontSize: input.capabilities?.fontSize !== false,
      },
      styles: normalizeStyleValues(input.styles),
    };
  }

  function targetName(target) {
    if (target?.kind === "direction") return "Whole page";
    return target?.nodeId ?? "Region selection";
  }

  function targetLayout(target) {
    return `${target.layout.display} · ${target.layout.position}`;
  }

  const numericTweakRules = {
    fontSize: [8, 512],
    lineHeight: [0.5, 4],
    letterSpacing: [-20, 100],
    padding: [0, 1000],
    gap: [0, 1000],
    borderRadius: [0, 1000],
    opacity: [0, 1],
    width: [1, 10000],
    height: [1, 10000],
    x: [-10000, 10000],
    y: [-10000, 10000],
    motionDelay: [0, 60000],
    motionDuration: [0, 60000],
  };
  const tweakProperties = [
    "fontFamily", "fontSize", "lineHeight", "letterSpacing", "color", "backgroundColor",
    "padding", "gap", "borderRadius", "opacity", "width", "height", "x", "y",
    "textAlign", "motionDelay", "motionDuration", "motionEasing",
  ];
  const alignments = new Set(["left", "center", "right"]);
  const easings = new Set([
    "linear", "ease", "ease-in", "ease-out", "ease-in-out",
    "expo.out", "quart.out", "spring.soft",
  ]);

  function parseTweakValue(property, rawValue) {
    const raw = String(rawValue).trim();
    if (raw.length === 0) return null;
    if (property === "fontFamily") {
      return /^[A-Za-z0-9][A-Za-z0-9 ,.-]{0,127}$/.test(raw) ? raw : null;
    }
    if (property === "color" || property === "backgroundColor") {
      return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : null;
    }
    if (property === "textAlign") return alignments.has(raw) ? raw : null;
    if (property === "motionEasing") return easings.has(raw) ? raw : null;
    const rule = numericTweakRules[property];
    if (!rule) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= rule[0] && value <= rule[1] ? value : null;
  }

  function normalizeStyleValues(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return {};
    const result = {};
    for (const property of tweakProperties) {
      if (!Object.prototype.hasOwnProperty.call(input, property)) continue;
      if (typeof input[property] !== "string" && typeof input[property] !== "number") continue;
      const parsed = parseTweakValue(property, input[property]);
      if (parsed !== null) result[property] = parsed;
    }
    return result;
  }

  function baseTweakValues(target) {
    return {
      fontFamily: "",
      fontSize: 16,
      lineHeight: 1.2,
      letterSpacing: 0,
      color: "",
      backgroundColor: "",
      padding: 0,
      gap: 0,
      borderRadius: 0,
      opacity: 1,
      width: target.bounds.width,
      height: target.bounds.height,
      x: 0,
      y: 0,
      textAlign: "left",
      motionDelay: 0,
      motionDuration: 0,
      motionEasing: "ease",
      ...target.styles,
    };
  }

  function mapAdjustments(map) {
    return [...map.entries()]
      .map(([property, value]) => ({ property, value }))
      .sort((left, right) => left.property.localeCompare(right.property));
  }

  function effectiveAdjustments(map, target = state.selectedTarget) {
    return mapAdjustments(map).filter(({ property }) => (
      property !== "fontSize" || target?.capabilities?.fontSize !== false
    ));
  }

  function adjustmentKey(map, target = state.selectedTarget) {
    return JSON.stringify(effectiveAdjustments(map, target));
  }

  function currentDirection() {
    return state.directions.find(({ id }) => id === state.selectedDirectionId) ?? null;
  }

  async function api(pathname, options = {}) {
    if (!token) throw new Error("Missing Workbench session token");
    const headers = new Headers(options.headers ?? {});
    headers.set("x-codex-design-token", token);
    if (options.body !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(pathname, {
      ...options,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.message ?? `Workbench request failed (${response.status})`);
    return payload;
  }

  function postToCanvas(type, payload = {}) {
    if (!elements.canvasFrame.contentWindow) return;
    elements.canvasFrame.contentWindow.postMessage({ type, channel, ...payload }, "*");
  }

  function bridgeMode() {
    if (state.mode === "browse") return "browse";
    return state.rightOpen && state.inspectorAction === "adjust" ? "tweaks" : "annotate";
  }

  function syncBridgeMode() {
    postToCanvas("cxd:set-mode", { mode: bridgeMode() });
  }

  function directionPreviewUrl(directionId, index) {
    const previewChannel = `direction-preview-${channel}-${index}`;
    return `/canvas/${encodeURIComponent(directionId)}/canvas.html?channel=${encodeURIComponent(previewChannel)}`;
  }

  function renderDirections() {
    elements.directionList.replaceChildren();
    if (state.leftDrawer !== "directions") return;
    state.directions.slice(0, 3).forEach((direction, index) => {
      const card = document.createElement("article");
      card.className = "direction-card";
      card.dataset.testid = "direction-card";
      card.dataset.directionId = direction.id;
      card.dataset.selected = String(direction.id === state.selectedDirectionId);
      card.dataset.status = direction.status;
      card.dataset.previewReady = "false";

      const select = document.createElement("button");
      select.type = "button";
      select.className = "direction-select";
      select.setAttribute("aria-label", `Select ${direction.name}, ${direction.status}, revision ${direction.revision}`);
      select.setAttribute("aria-current", direction.id === state.selectedDirectionId ? "true" : "false");
      select.addEventListener("click", () => void selectDirection(direction.id));

      const preview = document.createElement("div");
      preview.className = "direction-preview";
      const frame = document.createElement("iframe");
      frame.dataset.directionPreview = "";
      frame.src = directionPreviewUrl(direction.id, index);
      frame.sandbox = "allow-scripts";
      frame.referrerPolicy = "no-referrer";
      frame.loading = "lazy";
      frame.title = `${direction.name} visual preview`;
      frame.setAttribute("aria-hidden", "true");
      frame.tabIndex = -1;
      const previewStatus = document.createElement("span");
      previewStatus.className = "direction-preview-status";
      previewStatus.textContent = "Loading preview";
      frame.addEventListener("load", () => {
        card.dataset.previewReady = "true";
        previewStatus.textContent = "";
      });
      frame.addEventListener("error", () => {
        card.dataset.previewError = "true";
        previewStatus.textContent = "Preview unavailable";
      });
      preview.append(frame, previewStatus);

      const meta = document.createElement("div");
      meta.className = "direction-meta";
      const name = document.createElement("strong");
      name.textContent = direction.name;
      const status = document.createElement("span");
      status.textContent = `${direction.status} · revision ${direction.revision}`;
      meta.append(name, status);
      const feedback = document.createElement("button");
      feedback.type = "button";
      feedback.className = "direction-feedback";
      feedback.dataset.directionFeedback = direction.id;
      feedback.textContent = "Give feedback";
      feedback.setAttribute("aria-label", `Give feedback on ${direction.name}`);
      feedback.addEventListener("click", () => openDirectionFeedback(direction));
      card.append(select, preview, meta, feedback);
      elements.directionList.append(card);
    });
  }

  const activityStatusLabels = Object.freeze({
    pending: "Pending",
    processing: "Processing",
    resolved: "Resolved",
    "needs-input": "Needs input",
    completed: "Completed",
    created: "Created",
    added: "Added",
    selected: "Selected",
    waiting: "Waiting for Codex",
    verifying: "Verifying",
    passed: "Passed",
    failed: "Needs attention",
  });

  const reportStatusLabels = Object.freeze({
    "not-run": "Not run",
    pass: "Pass",
    fixable: "Fixable",
    reject: "Reject",
  });

  function activityTime(createdAt) {
    const value = new Date(createdAt);
    return Number.isFinite(value.getTime())
      ? value.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "Time unavailable";
  }

  function appendDetailRow(list, label, value) {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    const description = document.createElement("dd");
    term.textContent = label;
    description.textContent = value;
    row.append(term, description);
    list.append(row);
  }

  function renderActivityDetail() {
    elements.activityDetail.replaceChildren();
    const item = state.activity.find(({ id }) => id === state.activityDetailId);
    if (!item || item.target.kind === "none") {
      elements.activityDetail.hidden = true;
      elements.activityDetail.tabIndex = -1;
      delete elements.activityDetail.dataset.activityDetailId;
      return;
    }
    elements.activityDetail.hidden = false;
    elements.activityDetail.tabIndex = 0;
    elements.activityDetail.dataset.activityDetailId = item.id;
    const title = document.createElement("h3");
    const list = document.createElement("dl");
    if (item.target.kind === "comment") {
      title.textContent = "Feedback";
      appendDetailRow(list, "Scope", item.target.targetKind);
      appendDetailRow(list, "Status", activityStatusLabels[item.status] ?? item.status);
      appendDetailRow(list, "Comment", item.summary);
      if (item.target.nodeId) appendDetailRow(list, "Node", item.target.nodeId);
      if (item.target.viewport) appendDetailRow(list, "Viewport", item.target.viewport);
      if (item.status === "needs-input") {
        const action = document.createElement("button");
        action.type = "button";
        action.className = "secondary-button";
        action.dataset.resolveWithoutChange = item.target.commentId;
        action.disabled = state.resolvingCommentId === item.target.commentId;
        action.textContent = state.resolvingCommentId === item.target.commentId
          ? "Resolving…"
          : "Keep current and resolve";
        action.addEventListener("click", () => void resolveWithoutChange(item));
        elements.activityDetail.append(title, list, action);
        return;
      }
    } else if (item.target.kind === "verification") {
      title.textContent = "Verification evidence";
      appendDetailRow(list, "Intent", item.target.intentPath);
      appendDetailRow(list, "Report", `${item.target.reportPath} · ${reportStatusLabels[item.target.reportStatus] ?? item.target.reportStatus}`);
      appendDetailRow(list, "Gate", item.target.gateReady ? item.target.gatePath : "No current passing gate");
      for (const finding of item.target.findings) {
        appendDetailRow(list, finding.gate, `${finding.target}: ${finding.issue}`);
      }
    } else if (item.target.kind === "snapshot") {
      title.textContent = "Snapshot evidence";
      appendDetailRow(list, "Snapshot", item.target.snapshotId);
      appendDetailRow(list, "State", item.target.statePath);
    } else if (item.target.kind === "handoff") {
      title.textContent = "Handoff evidence";
      appendDetailRow(list, "Request", item.target.requestPath);
    } else if (item.target.kind === "direction") {
      title.textContent = "Direction evidence";
      appendDetailRow(list, "Direction", item.target.directionId);
    } else if (item.target.kind === "node") {
      title.textContent = "Operation evidence";
      appendDetailRow(list, "Direction", item.target.directionId);
      appendDetailRow(list, "Node", item.target.nodeId);
      if (item.actor) appendDetailRow(list, "Actor", item.actor);
    }
    elements.activityDetail.append(title, list);
  }

  async function resolveWithoutChange(item) {
    if (item.target.kind !== "comment" || item.status !== "needs-input" || state.resolvingCommentId) return;
    state.resolvingCommentId = item.target.commentId;
    renderActivityDetail();
    try {
      const result = await api("/api/comments", {
        method: "POST",
        body: {
          id: `resolve-without-change-${item.target.commentId}-${Date.now().toString(36)}`,
          op: "resolveComment",
          target: item.target.commentId,
          value: { resolution: "Kept current after reviewer decision." },
          expectedChange: "Resolve feedback without a design change",
          verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
          baseRevision: state.revision,
        },
      });
      if (await refreshCommittedMutation(result.revision)) showToast("Kept current and resolved feedback.");
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      state.resolvingCommentId = null;
      renderActivityDetail();
    }
  }

  function showFeedbackDetail(comment) {
    const item = state.activity.find(({ id }) => id === `feedback:${comment.id}`);
    if (!item) {
      showToast("Feedback activity is unavailable for this publication.");
      return;
    }
    state.leftDrawer = "activity";
    state.rightOpen = false;
    state.activityDetailId = item.id;
    render();
    queueMicrotask(() => elements.activityDetail.focus({ preventScroll: true }));
  }

  function captureActivityFocus() {
    const active = document.activeElement;
    if (
      state.leftDrawer !== "activity"
      || !(active instanceof Element)
      || !elements.activityDrawer.contains(active)
    ) return null;
    const row = active.closest("[data-activity-id]");
    if (row instanceof HTMLElement && typeof row.dataset.activityId === "string") {
      return { kind: "row", id: row.dataset.activityId };
    }
    if (active === elements.activityDetail || elements.activityDetail.contains(active)) {
      const id = elements.activityDetail.dataset.activityDetailId;
      return typeof id === "string" ? { kind: "detail", id } : { kind: "fallback" };
    }
    if (active.closest("[data-close-left]")) return { kind: "close" };
    return { kind: "fallback" };
  }

  function restoreActivityFocus(focus) {
    if (focus === null || state.leftDrawer !== "activity") return;
    let target = null;
    if (focus.kind === "row") {
      target = [...elements.activityList.querySelectorAll("[data-activity-id]")].find(
        (element) => element.dataset.activityId === focus.id
          && element instanceof HTMLButtonElement
          && !element.disabled,
      ) ?? null;
    } else if (
      focus.kind === "detail"
      && !elements.activityDetail.hidden
      && elements.activityDetail.dataset.activityDetailId === focus.id
    ) {
      target = elements.activityDetail;
    } else if (focus.kind === "close") {
      target = elements.activityDrawer.querySelector("[data-close-left]");
    }
    target ??= elements.activityDrawer.querySelector(
      '[data-close-left], button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
    );
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }

  function renderActivity() {
    const focus = captureActivityFocus();
    elements.activityList.replaceChildren();
    if (state.activity.length === 0) {
      const empty = document.createElement("li");
      empty.className = "activity-empty";
      empty.textContent = "No recorded activity for this publication.";
      elements.activityList.append(empty);
      renderActivityDetail();
      restoreActivityFocus(focus);
      return;
    }
    for (const item of state.activity) {
      const row = document.createElement("li");
      row.className = "activity-row";
      row.dataset.activityStatus = item.status;
      const actionable = item.target.kind !== "none";
      const surface = document.createElement(actionable ? "button" : "div");
      surface.className = "activity-row-surface";
      surface.dataset.activityId = item.id;
      if (actionable) {
        surface.type = "button";
        surface.addEventListener("click", () => openActivityItem(item));
      }
      const header = document.createElement("span");
      header.className = "activity-row-header";
      const type = document.createElement("strong");
      type.textContent = item.type;
      const status = document.createElement("span");
      status.className = "activity-status";
      status.textContent = activityStatusLabels[item.status] ?? item.status;
      header.append(type, status);
      const summary = document.createElement("span");
      summary.className = "activity-summary";
      summary.textContent = item.summary;
      const meta = document.createElement("span");
      meta.className = "activity-meta";
      meta.textContent = `r${String(item.revision).padStart(2, "0")} · ${activityTime(item.createdAt)}`;
      surface.append(header, summary, meta);
      row.append(surface);
      elements.activityList.append(row);
    }
    renderActivityDetail();
    restoreActivityFocus(focus);
  }

  function placePreview(target) {
    const canvas = elements.canvasViewport.getBoundingClientRect();
    const targetRect = {
      left: canvas.left + target.bbox.x * canvas.width,
      right: canvas.left + (target.bbox.x + target.bbox.width) * canvas.width,
      top: canvas.top + target.bbox.y * canvas.height,
      bottom: canvas.top + (target.bbox.y + target.bbox.height) * canvas.height,
    };
    const width = 232;
    const height = elements.controlPreview.offsetHeight || 220;
    const gap = 12;
    const minLeft = canvas.left + 12;
    const panelLeft = state.rightOpen
      ? innerWidth - elements.rightPanel.offsetWidth - (innerWidth <= 720 ? 16 : 20)
      : innerWidth - 12;
    const maxRight = Math.min(canvas.right - 12, panelLeft);
    const minTop = Math.max(canvas.top + 12, 68);
    const maxBottom = Math.min(canvas.bottom - 12, innerHeight - 42);
    const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
    const horizontalTop = clamp(targetRect.top, minTop, maxBottom - height);
    const verticalLeft = clamp(
      (targetRect.left + targetRect.right - width) / 2,
      minLeft,
      maxRight - width,
    );
    const candidates = {
      left: { left: targetRect.left - width - gap, top: horizontalTop },
      right: { left: targetRect.right + gap, top: horizontalTop },
      top: { left: verticalLeft, top: targetRect.top - height - gap },
      bottom: { left: verticalLeft, top: targetRect.bottom + gap },
    };
    const targetOnRight = (targetRect.left + targetRect.right) / 2 >= (canvas.left + canvas.right) / 2;
    const targetOnBottom = (targetRect.top + targetRect.bottom) / 2 >= (canvas.top + canvas.bottom) / 2;
    const order = [
      ...(targetOnRight ? ["left", "right"] : ["right", "left"]),
      ...(targetOnBottom ? ["top", "bottom"] : ["bottom", "top"]),
    ];
    const fits = ({ left, top }) => left >= minLeft
      && left + width <= maxRight
      && top >= minTop
      && top + height <= maxBottom;
    const placement = order.find((side) => fits(candidates[side]))
      ?? (targetOnBottom ? "top" : "bottom");
    const candidate = candidates[placement];
    const left = clamp(candidate.left, minLeft, maxRight - width);
    const top = clamp(candidate.top, minTop, maxBottom - height);
    elements.controlPreview.dataset.placement = placement;
    elements.controlPreview.style.left = `${Math.round(left)}px`;
    elements.controlPreview.style.top = `${Math.round(top)}px`;
  }

  function placeSelectionPanel(target = state.selectedTarget) {
    if (!target) {
      elements.rightPanel.dataset.side = "right";
      return;
    }
    if (innerWidth <= 900) {
      const targetOnBottom = target.bbox.y + target.bbox.height / 2 >= 0.5;
      elements.rightPanel.dataset.side = targetOnBottom ? "top" : "bottom";
      return;
    }
    const targetOnRight = target.bbox.x + target.bbox.width / 2 >= 0.5;
    elements.rightPanel.dataset.side = targetOnRight ? "left" : "right";
  }

  function renderPreview() {
    const target = state.hoveredTarget;
    const visible = target !== null && state.mode === "annotate" && !state.rightOpen;
    elements.controlPreview.dataset.visible = String(visible);
    if (!visible) return;
    elements.previewType.textContent = target.type;
    elements.previewNode.textContent = targetName(target);
    elements.previewBounds.textContent = `${target.bounds.width} × ${target.bounds.height}`;
    elements.previewRole.textContent = `role ${target.role}`;
    elements.previewLayout.textContent = targetLayout(target);
    elements.previewTokens.textContent = target.tokens.length > 0 ? target.tokens.join(", ") : "No tokens";
    placePreview(target);
  }

  function renderPins() {
    elements.commentLayer.replaceChildren();
    const visible = state.comments.filter(({ directionId, target }) => (
      directionId === state.selectedDirectionId
      && commentTargetKind(target) !== "direction"
      && commentTargetViewport(target) === state.breakpoint
    ));
    visible.forEach((comment, index) => {
      const rect = commentPinRect(comment);
      if (!rect) return;
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = "comment-pin";
      pin.dataset.testid = "comment-pin";
      pin.dataset.commentId = comment.id;
      pin.dataset.status = comment.status;
      const nodeId = commentTargetNodeId(comment.target);
      if (nodeId) pin.dataset.nodeId = nodeId;
      if (rect.targetChanged) pin.dataset.targetChanged = "true";
      pin.style.left = `${(rect.x + rect.width) * 100}%`;
      pin.style.top = `${rect.y * 100}%`;
      pin.textContent = String(index + 1);
      pin.title = rect.targetChanged ? `Target changed · ${comment.text}` : comment.text;
      pin.setAttribute("aria-label", `${rect.targetChanged ? "Target changed, " : ""}comment ${index + 1}: ${comment.text}`);
      pin.addEventListener("click", () => showFeedbackDetail(comment));
      elements.commentLayer.append(pin);
    });
    syncCommentAnchors();
  }

  function commentTargetKind(target) {
    if (target?.kind === "direction" || target?.kind === "node" || target?.kind === "region") return target.kind;
    return target?.nodeId ? "node" : "region";
  }

  function commentTargetNodeId(target) {
    return commentTargetKind(target) === "node" && typeof target?.nodeId === "string"
      ? target.nodeId
      : null;
  }

  function commentTargetViewport(target) {
    return target?.viewport === "desktop" || target?.viewport === "mobile" ? target.viewport : null;
  }

  function commentTargetRect(target) {
    return commentTargetKind(target) === "region"
      ? target.documentRect ?? target.bbox
      : target.bbox;
  }

  function clipPinRect(rect) {
    if (!rect) return null;
    const x = Math.max(0, Math.min(1, rect.x));
    const y = Math.max(0, Math.min(1, rect.y));
    const right = Math.max(x, Math.min(1, rect.x + rect.width));
    const bottom = Math.max(y, Math.min(1, rect.y + rect.height));
    return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
  }

  function commentPinRect(comment) {
    const kind = commentTargetKind(comment.target);
    if (kind === "node") {
      const nodeId = commentTargetNodeId(comment.target);
      const geometry = nodeId ? state.anchorGeometry.nodes.get(nodeId) : null;
      if (geometry?.missing) return { x: 0.02, y: 0.02, width: 0, height: 0, targetChanged: true };
      if (geometry?.visible === false) return null;
      if (geometry?.bbox) {
        const rect = clipPinRect(geometry.bbox);
        return rect === null ? null : { ...rect, targetChanged: false };
      }
      const fallback = clipPinRect(commentTargetRect(comment.target));
      return fallback === null ? null : { ...fallback, targetChanged: false };
    }
    const document = state.anchorGeometry.document;
    const target = commentTargetRect(comment.target);
    if (!document || !target) {
      const fallback = clipPinRect(target);
      return fallback === null ? null : { ...fallback, targetChanged: false };
    }
    const width = Number(document.width);
    const height = Number(document.height);
    const viewportWidth = Number(document.viewportWidth);
    const viewportHeight = Number(document.viewportHeight);
    if (![width, height, viewportWidth, viewportHeight].every(Number.isFinite) || width <= 0 || height <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return null;
    const rect = clipPinRect({
      x: (target.x * width - Number(document.scrollX || 0)) / viewportWidth,
      y: (target.y * height - Number(document.scrollY || 0)) / viewportHeight,
      width: target.width * width / viewportWidth,
      height: target.height * height / viewportHeight,
    });
    return rect === null ? null : { ...rect, targetChanged: false };
  }

  function syncCommentAnchors() {
    const nodeIds = state.comments
      .filter(({ directionId, target }) => directionId === state.selectedDirectionId
        && commentTargetViewport(target) === state.breakpoint)
      .map(({ target }) => commentTargetNodeId(target))
      .filter((nodeId) => nodeId !== null);
    const normalized = [...new Set(nodeIds)].sort();
    const key = `${state.selectedDirectionId ?? ""}:${state.breakpoint}:${normalized.join(",")}`;
    if (key === lastAnchorRequestKey) return;
    lastAnchorRequestKey = key;
    postToCanvas("cxd:set-comment-anchors", { nodeIds: normalized });
  }

  function renderComposer() {
    const target = state.selectedTarget;
    const visible = state.rightOpen && target !== null && state.inspectorAction === "comment";
    elements.annotationComposer.dataset.visible = String(visible);
    elements.annotationActions.dataset.visible = String(visible);
    if (!visible) return false;
    const direction = target.kind === "direction"
      ? state.directions.find(({ id }) => id === state.commentContext?.directionId)
      : null;
    elements.panelMode.textContent = direction === null ? "Annotate" : "Style feedback";
    elements.panelTitle.textContent = direction?.name ?? targetName(target);
    elements.contextBounds.textContent = `${target.bounds.width} × ${target.bounds.height}`;
    elements.contextViewport.textContent = state.breakpoint === "mobile" ? "390 × 844" : "1440 × 900";
    elements.contextRole.textContent = target.role;
    elements.contextTokens.textContent = target.tokens.length > 0 ? target.tokens.join(", ") : "None";
    elements.contextLayout.textContent = targetLayout(target);
    elements.adjustDisclosure.setAttribute("aria-expanded", String(state.adjustOpen));
    elements.proposalFields.dataset.open = String(state.adjustOpen);
    elements.saveComment.disabled = state.saving;
    return true;
  }

  function syncTweakInputs() {
    for (const input of elements.tweakInputs) {
      const property = input.dataset.tweakProperty;
      const value = state.tweakPreview.has(property)
        ? state.tweakPreview.get(property)
        : state.tweakBaseValues[property];
      input.value = value === undefined || value === null ? "" : String(value);
    }
  }

  function renderHistory() {
    const snapshots = state.snapshots
      .filter(({ directionId }) => directionId === state.selectedDirectionId)
      .sort((left, right) => right.projectRevision - left.projectRevision);
    elements.historyCount.textContent = String(snapshots.length);
    elements.historyList.replaceChildren();
    if (snapshots.length === 0) {
      const empty = document.createElement("p");
      empty.textContent = "No saved tweaks yet.";
      elements.historyList.append(empty);
    } else {
      for (const snapshot of snapshots) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "history-row";
        button.dataset.snapshotId = snapshot.id;
        button.dataset.selected = String(snapshot.id === state.rollbackSelection);
        button.setAttribute("aria-label", `${snapshot.label}, revision ${snapshot.projectRevision}`);
        const revision = document.createElement("strong");
        revision.textContent = `r${snapshot.projectRevision}`;
        const copy = document.createElement("span");
        const label = document.createElement("span");
        label.textContent = snapshot.label;
        const time = document.createElement("small");
        time.textContent = new Date(snapshot.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        copy.append(label, time);
        button.append(revision, copy);
        button.addEventListener("click", () => {
          state.rollbackSelection = snapshot.id;
          state.rollbackConfirming = false;
          renderHistory();
        });
        elements.historyList.append(button);
      }
    }
    elements.rollback.disabled = state.rollbackSelection === null || state.tweakSaving;
    elements.rollbackConfirmation.dataset.visible = String(state.rollbackConfirming);
  }

  function renderTweakInspector() {
    const target = state.selectedTarget;
    const visible = state.rightOpen && target?.nodeId !== undefined && state.inspectorAction === "adjust";
    const sizeInput = elements.tweakInputs.find(
      (input) => input.dataset.tweakProperty === "fontSize",
    );
    const sizeEffective = target?.capabilities?.fontSize !== false;
    if (sizeInput) sizeInput.disabled = !sizeEffective;
    elements.fontSizeGuidance.hidden = sizeEffective || !visible;
    elements.tweakInspector.dataset.visible = String(visible);
    elements.tweakActions.dataset.visible = String(visible);
    elements.tweakTabs.forEach((tab) => {
      const active = tab.dataset.tweakView === state.tweakView;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    elements.tweakPanels.forEach((panel) => {
      panel.dataset.active = String(panel.dataset.tweakViewPanel === state.tweakView);
    });
    elements.tweakCode.textContent = JSON.stringify({
      target: state.selectedTarget?.nodeId ?? null,
      adjustments: Object.fromEntries(
        effectiveAdjustments(state.tweakPreview).map(({ property, value }) => [property, value]),
      ),
    }, null, 2);
    elements.saveTweaks.disabled = !state.tweakDirty || state.tweakSaving || state.tweakPreview.size === 0;
    elements.discardTweaks.disabled = state.tweakSaving;
    renderHistory();
    if (!visible) return false;
    elements.panelMode.textContent = "Annotate";
    elements.panelTitle.textContent = targetName(target);
    return true;
  }

  function render() {
    const activityOpen = state.leftDrawer === "activity";
    const directionsOpen = state.leftDrawer === "directions";
    elements.body.dataset.mode = state.mode;
    elements.body.dataset.overlay = String(state.leftDrawer !== null || state.rightOpen);
    elements.body.dataset.canvasInteractive = String(bridgeMode() === "tweaks" && state.rightOpen);
    elements.activityDrawer.dataset.open = String(activityOpen);
    elements.activityDrawer.setAttribute("aria-hidden", String(!activityOpen));
    elements.activityDrawer.inert = !activityOpen;
    if (activityOpen) elements.activityDrawer.removeAttribute("inert");
    else elements.activityDrawer.setAttribute("inert", "");
    elements.leftDrawer.dataset.open = String(directionsOpen);
    elements.leftDrawer.setAttribute("aria-hidden", String(!directionsOpen));
    elements.leftDrawer.inert = !directionsOpen;
    if (directionsOpen) elements.leftDrawer.removeAttribute("inert");
    else elements.leftDrawer.setAttribute("inert", "");
    placeSelectionPanel();
    elements.rightPanel.dataset.open = String(state.rightOpen);
    elements.rightPanel.setAttribute("aria-hidden", String(!state.rightOpen));
    elements.activityTrigger.setAttribute("aria-expanded", String(activityOpen));
    elements.directionTrigger.setAttribute("aria-expanded", String(directionsOpen));
    elements.annotate.setAttribute("aria-pressed", String(state.mode === "annotate"));
    elements.modeLabel.textContent = state.mode[0].toUpperCase() + state.mode.slice(1);
    const actionTabsVisible = state.rightOpen && state.selectedTarget !== null;
    elements.inspectorActionTabs.dataset.visible = String(actionTabsVisible);
    elements.inspectorActionButtons.forEach((button) => {
      const action = button.dataset.inspectorAction;
      const active = action === state.inspectorAction;
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
      button.disabled = action === "adjust" && state.selectedTarget?.nodeId === undefined;
    });
    const localRevision = `Local r${String(state.revision).padStart(2, "0")}`;
    elements.projectLabel.textContent = state.project ?? "Project";
    elements.localRevision.textContent = localRevision;
    elements.revisionLabel.textContent = `revision ${state.revision}`;
    const actionableFeedback = state.collaboration
      ? state.collaboration.feedback.pending
        + state.collaboration.feedback.processing
        + state.collaboration.feedback.needsInput
      : 0;
    elements.activityCount.textContent = String(actionableFeedback);
    elements.activityTrigger.setAttribute("aria-label", `Activity ${actionableFeedback}`);
    const watcherConnected = state.collaboration?.watcher?.connected === true;
    elements.watcherConnected.hidden = !watcherConnected;
    elements.saveComment.childNodes[0].textContent = watcherConnected
      ? "Send to Codex "
      : "Save for next Codex turn ";
    elements.zoomLabel.textContent = `${state.zoom}%`;
    elements.zoomOutput.textContent = `${state.zoom}%`;
    elements.canvasViewport.dataset.breakpoint = state.breakpoint;
    document.querySelectorAll("[data-breakpoint-button]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.breakpointButton === state.breakpoint));
    });
    const selected = state.directions.find((direction) => direction.id === state.selectedDirectionId);
    elements.directionLabel.textContent = "Styles";
    elements.directionTrigger.hidden = state.directions.length === 0;
    elements.directionTrigger.title = selected
      ? `Review or compare styles; current: ${selected.name}`
      : "Review or compare styles";
    const readiness = state.generateReadiness;
    const verification = state.collaboration?.verification;
    const verificationStatus = verification?.status ?? "ready";
    const verificationLabels = {
      ready: "Run verification",
      "waiting-for-codex": "Waiting for Codex",
      verifying: "Verifying",
      "needs-attention": "Needs attention",
      passed: "Run verification",
    };
    elements.verificationLabel.textContent = verificationLabels[verificationStatus] ?? "Run verification";
    elements.verificationAction.disabled = state.verificationRequesting
      || verificationStatus !== "ready"
      || readiness?.feedbackReady !== true;
    const verificationRow = state.activity.find(({ type }) => type === "verification");
    const findings = verificationRow?.target?.kind === "verification"
      ? verificationRow.target.findings ?? []
      : [];
    const findingTitle = findings.map(({ target, issue }) => `${target}: ${issue}`).join("; ");
    const verificationTitles = {
      ready: readiness?.feedbackReady === false
        ? "Resolve actionable feedback before requesting verification"
        : "Publish the exact current verification intent",
      "waiting-for-codex": "The exact current verification intent is waiting for Codex",
      verifying: "Codex is verifying the exact current revision",
      "needs-attention": findingTitle || "Verification needs attention before handoff",
      passed: "The exact current report and design gate passed",
    };
    const verificationDescription = verificationTitles[verificationStatus]
      ?? "Checking verification readiness";
    elements.verificationAction.title = verificationDescription;
    elements.verificationDescription.textContent = verificationDescription;
    const requested = readiness?.reason === "requested";
    elements.handoffAction.hidden = verificationStatus !== "passed" && !requested;
    elements.handoffAction.disabled = state.generating || readiness?.canGenerate !== true;
    elements.handoffLabel.textContent = requested ? "Handoff ready" : "Hand off to Codex";
    const handoffTitles = {
      "direction-not-selected": "Select a current direction before handoff",
      "feedback-not-ready": "Resolve actionable feedback before handoff",
      "intent-not-ready": "Run verification for the exact current revision before handoff",
      "gate-not-ready": "Publish the exact current passing report and design gate before handoff",
      "target-drift": "Target changed after the design baseline; rebase in Codex first",
      requested: readiness?.requestPath ? `Handoff ready for Codex: ${readiness.requestPath}` : "Handoff ready for Codex",
      ready: "Create a local handoff request for Codex",
    };
    const handoffDescription = readiness
      ? handoffTitles[readiness.reason] ?? "Handoff is not ready"
      : "Checking handoff readiness";
    elements.handoffAction.title = handoffDescription;
    elements.handoffDescription.textContent = handoffDescription;
    renderActivity();
    renderDirections();
    renderPreview();
    renderPins();
    const annotationVisible = renderComposer();
    const tweakVisible = renderTweakInspector();
    elements.panelPlaceholder.hidden = annotationVisible || tweakVisible;
  }

  function setCanvas(url) {
    state.canvasUrl = url;
    state.anchorGeometry = { nodes: new Map(), document: null };
    lastAnchorRequestKey = null;
    elements.canvasViewport.dataset.ready = "false";
    const separator = url.includes("?") ? "&" : "?";
    elements.canvasFrame.src = `${url}${separator}channel=${encodeURIComponent(channel)}`;
  }

  function waitForCanvasReady(timeoutMs = 5_000) {
    if (elements.canvasViewport.dataset.ready === "true") return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ready) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        elements.canvasFrame.removeEventListener("load", handleLoad);
        elements.canvasFrame.removeEventListener("error", handleError);
        resolve(ready);
      };
      const handleLoad = () => finish(true);
      const handleError = () => finish(false);
      const timer = globalThis.setTimeout(() => finish(false), timeoutMs);
      elements.canvasFrame.addEventListener("load", handleLoad);
      elements.canvasFrame.addEventListener("error", handleError);
    });
  }

  function applyAuthoritativeState(current) {
    state.project = current.project;
    state.revision = current.revision;
    state.generateReadiness = current.generateReadiness;
    state.directions = current.directions;
    state.selectedDirectionId = current.selectedDirectionId;
    state.comments = current.comments;
    state.snapshots = current.snapshots;
    state.collaboration = current.collaboration;
    state.activity = current.collaboration.activity;
    if (state.leftDrawer === "directions" && state.directions.length === 0) state.leftDrawer = null;
    if (!state.activity.some(({ id }) => id === state.activityDetailId)) state.activityDetailId = null;
    elements.saveLabel.textContent = "Saved locally";
    render();
    const revisionChanged = lastAnnouncedRevision !== current.revision;
    const watcherConnected = current.collaboration.watcher.connected === true;
    if (revisionChanged) {
      const feedback = current.collaboration.feedback;
      const count = feedback.pending + feedback.processing + feedback.needsInput;
      elements.activityLive.textContent = `${elements.localRevision.textContent}. Activity ${count}.`;
      lastAnnouncedRevision = current.revision;
      lastAnnouncedWatcher = watcherConnected;
    } else if (lastAnnouncedWatcher !== watcherConnected) {
      elements.activityLive.textContent = watcherConnected ? "Codex connected." : "Codex disconnected.";
      lastAnnouncedWatcher = watcherConnected;
    }
    if (state.canvasUrl !== current.canvas.url) setCanvas(current.canvas.url);
  }

  function rejectRefreshWaiters(error) {
    const rejected = refreshWaiters;
    refreshWaiters = [];
    for (const waiter of rejected) waiter.reject(error);
  }

  function reserveRefreshGeneration() {
    if (queuedRefreshGeneration === 0) queuedRefreshGeneration = refreshGeneration + 1;
    return queuedRefreshGeneration;
  }

  function queueRefreshRun() {
    if (pageTornDown || refreshTimer !== 0) return;
    reserveRefreshGeneration();
    refreshTimer = globalThis.setTimeout(() => {
      refreshTimer = 0;
      const generation = queuedRefreshGeneration;
      queuedRefreshGeneration = 0;
      void runAuthoritativeRefresh(generation);
    }, 100);
  }

  function startRefreshRunNow() {
    if (pageTornDown) return;
    globalThis.clearTimeout(refreshTimer);
    refreshTimer = 0;
    const generation = reserveRefreshGeneration();
    queuedRefreshGeneration = 0;
    void runAuthoritativeRefresh(generation);
  }

  function settleRefreshWaiters(generation, error) {
    const now = Date.now();
    const remaining = [];
    let retryNeeded = false;
    for (const waiter of refreshWaiters) {
      if (waiter.requiredGeneration > generation) {
        remaining.push(waiter);
        continue;
      }
      if (error !== undefined) {
        waiter.reject(error);
        continue;
      }
      if (state.revision >= waiter.minimumRevision) {
        waiter.resolve(state.revision);
        continue;
      }
      waiter.attempts += 1;
      if (waiter.attempts >= refreshWaiterMaxAttempts || now >= waiter.deadline) {
        waiter.reject(new Error(
          `Authoritative state did not reach revision ${waiter.minimumRevision} after ${waiter.attempts} attempts`,
        ));
        continue;
      }
      remaining.push(waiter);
      retryNeeded = true;
    }
    refreshWaiters = remaining;
    if (retryNeeded) queueRefreshRun();
  }

  async function runAuthoritativeRefresh(generation) {
    if (pageTornDown) return;
    refreshGeneration = generation;
    refreshController?.abort();
    const controller = new AbortController();
    refreshController = controller;
    try {
      const current = await api("/api/state", { signal: controller.signal });
      if (pageTornDown || generation !== refreshGeneration) return;
      if (current.revision >= state.revision) applyAuthoritativeState(current);
      lastRefreshErrorMessage = null;
      const recoveredFromFailure = recoveryPolling;
      recoveryPolling = false;
      if (recoveredFromFailure && !eventConnectionOpen) eventFallbackPolling = true;
      reconcilePolling();
      settleRefreshWaiters(generation);
    } catch (error) {
      if (pageTornDown || generation !== refreshGeneration || error?.name === "AbortError") return;
      elements.saveLabel.textContent = "Session unavailable";
      const message = error instanceof Error ? error.message : String(error);
      const durableMutationOwnsError = refreshWaiters.some((waiter) => (
        waiter.requiredGeneration <= generation && waiter.failureMode === "durable-mutation"
      ));
      if (!durableMutationOwnsError && message !== lastRefreshErrorMessage) showToast(message);
      lastRefreshErrorMessage = message;
      recoveryPolling = true;
      reconcilePolling();
      settleRefreshWaiters(generation, error);
    } finally {
      if (generation === refreshGeneration) refreshController = null;
    }
  }

  function scheduleAuthoritativeRefresh(options = {}) {
    if (pageTornDown) return Promise.reject(new DOMException("Page torn down", "AbortError"));
    const minimumRevision = options.minimumRevision ?? state.revision;
    if (!Number.isSafeInteger(minimumRevision) || minimumRevision < 0) {
      return Promise.reject(new RangeError("minimumRevision must be a non-negative safe integer"));
    }
    const requiredGeneration = reserveRefreshGeneration();
    const applied = new Promise((resolve, reject) => refreshWaiters.push({
      requiredGeneration,
      minimumRevision,
      deadline: Date.now() + refreshWaiterTimeoutMs,
      attempts: 0,
      failureMode: options.failureMode ?? "background",
      resolve,
      reject,
    }));
    if (options.immediate === true) {
      startRefreshRunNow();
      return applied;
    }
    queueRefreshRun();
    return applied;
  }

  function stopPollingTimer() {
    if (pollTimer === 0) return;
    globalThis.clearInterval(pollTimer);
    pollTimer = 0;
  }

  function reconcilePolling() {
    if (pageTornDown || (!eventFallbackPolling && !recoveryPolling)) {
      stopPollingTimer();
      return;
    }
    if (pollTimer !== 0) return;
    pollTimer = globalThis.setInterval(() => {
      if (pollRefreshRunning || pageTornDown) return;
      pollRefreshRunning = true;
      void scheduleAuthoritativeRefresh()
        .catch(() => undefined)
        .finally(() => { pollRefreshRunning = false; });
    }, 2_000);
  }

  function startEventFallbackPolling() {
    eventFallbackPolling = true;
    reconcilePolling();
  }

  function disconnectEvents() {
    eventSource?.close();
    eventSource = null;
    eventConnectionOpen = false;
    eventFallbackPolling = false;
    recoveryPolling = false;
    stopPollingTimer();
  }

  function connectEvents() {
    if (pageTornDown || eventSource !== null) return eventSource;
    if (typeof globalThis.EventSource !== "function") {
      eventConnectionOpen = false;
      startEventFallbackPolling();
      return null;
    }
    try {
      eventErrors = 0;
      const source = new EventSource("/api/events");
      eventSource = source;
      source.addEventListener("open", () => {
        if (pageTornDown || eventSource !== source) return;
        eventErrors = 0;
        eventConnectionOpen = true;
        eventFallbackPolling = false;
        reconcilePolling();
        void scheduleAuthoritativeRefresh().catch(() => undefined);
      });
      for (const eventType of workbenchEventTypes) {
        source.addEventListener(eventType, () => {
          void scheduleAuthoritativeRefresh().catch(() => undefined);
        });
      }
      source.addEventListener("error", () => {
        if (pageTornDown || eventSource !== source) return;
        eventConnectionOpen = false;
        eventErrors += 1;
        if (eventErrors >= 3) startEventFallbackPolling();
      });
      return source;
    } catch {
      eventSource = null;
      eventConnectionOpen = false;
      startEventFallbackPolling();
      return null;
    }
  }

  function teardownPage() {
    if (pageTornDown) return;
    pageTornDown = true;
    disconnectEvents();
    globalThis.clearTimeout(refreshTimer);
    globalThis.clearTimeout(toastTimer);
    refreshTimer = 0;
    toastTimer = 0;
    queuedRefreshGeneration = 0;
    pollRefreshRunning = false;
    refreshController?.abort();
    refreshController = null;
    rejectRefreshWaiters(new DOMException("Page torn down", "AbortError"));
  }

  async function selectDirection(directionId) {
    if (directionId === state.selectedDirectionId) {
      closeLeft(true);
      return;
    }
    elements.saveLabel.textContent = "Switching…";
    let result;
    try {
      result = await api("/api/select-direction", {
        method: "POST",
        body: {
          id: `select-${directionId}-r${state.revision + 1}`,
          directionId,
          baseRevision: state.revision,
        },
      });
    } catch (error) {
      elements.saveLabel.textContent = "Not saved";
      showToast(error instanceof Error ? error.message : String(error));
      return;
    }
    closeLeft(false);
    await refreshCommittedMutation(result.revision);
  }

  async function requestVerification() {
    if (state.verificationRequesting || state.generateReadiness?.feedbackReady !== true) return;
    state.verificationRequesting = true;
    elements.saveLabel.textContent = "Publishing verification intent…";
    render();
    let result;
    try {
      result = await api("/api/verification-intent", {
        method: "POST",
        body: {
          id: `verify-r${state.revision}`,
          baseRevision: state.revision,
        },
      });
    } catch (error) {
      state.verificationRequesting = false;
      elements.saveLabel.textContent = "Verification not requested";
      render();
      showToast(error instanceof Error ? error.message : String(error));
      return;
    }
    state.verificationRequesting = false;
    render();
    if (await refreshCommittedMutation(result.revision)) {
      showToast("Verification intent published for Codex.");
    }
  }

  async function requestGeneration() {
    if (state.generateReadiness?.canGenerate !== true || state.generating) return;
    state.generating = true;
    elements.saveLabel.textContent = "Creating Codex handoff…";
    render();
    let result;
    try {
      result = await api("/api/generate-request", {
        method: "POST",
        body: {
          id: `generate-r${state.revision}`,
          baseRevision: state.revision,
        },
      });
    } catch (error) {
      state.generating = false;
      elements.saveLabel.textContent = "Request blocked";
      render();
      showToast(error instanceof Error ? error.message : String(error));
      return;
    }
    state.generating = false;
    render();
    if (await refreshCommittedMutation(result.revision)) {
      showToast(`Handoff ready for Codex · ${result.requestPath}`);
    }
  }

  function proposalFromInputs() {
    const adjustments = [];
    elements.proposalFields.querySelectorAll("input[name]").forEach((input) => {
      const raw = input.value.trim();
      if (raw.length === 0) return;
      if (input.name === "color") {
        if (/^#[0-9a-fA-F]{6}$/.test(raw)) adjustments.push({ property: "color", value: raw.toLowerCase() });
        return;
      }
      const value = Number(raw);
      if (!Number.isFinite(value)) return;
      if (input.name === "fontSize" && value >= 8 && value <= 512) adjustments.push({ property: "fontSize", value });
      else if (input.name === "letterSpacing" && value >= -20 && value <= 100) adjustments.push({ property: "letterSpacing", value });
      else if (input.name === "x" && value >= -10000 && value <= 10000) adjustments.push({ property: "x", value });
    });
    return adjustments;
  }

  function previewProposal() {
    state.proposedAdjustments = proposalFromInputs();
    const color = state.proposedAdjustments.find(({ property }) => property === "color")?.value;
    elements.colorSwatch.style.background = typeof color === "string" ? color : "";
    if (!state.selectedTarget?.nodeId) return;
    postToCanvas("cxd:preview-adjustment", {
      nodeId: state.selectedTarget.nodeId,
      adjustments: state.proposedAdjustments,
    });
  }

  function clearProposalInputs() {
    elements.proposalFields.querySelectorAll("input[name]").forEach((input) => {
      input.value = "";
    });
    elements.colorSwatch.style.background = "";
  }

  function openComposer(target, openAdjust = false, context = null) {
    const normalized = normalizeTarget(target);
    if (!normalized) return;
    if (state.inspectorAction === "adjust") clearCanvasPreview();
    resetTweakState();
    state.selectedTarget = normalized;
    state.hoveredTarget = normalized;
    state.commentContext = context ?? {
      directionId: state.selectedDirectionId,
      viewport: state.breakpoint,
    };
    state.rightOpen = true;
    state.leftDrawer = null;
    state.inspectorAction = "comment";
    state.adjustOpen = openAdjust && normalized.nodeId !== undefined;
    state.proposedAdjustments = [];
    elements.commentInput.value = "";
    clearProposalInputs();
    render();
    syncBridgeMode();
    queueMicrotask(() => elements.commentInput.focus());
  }

  async function openActivityComment(item) {
    const activityTarget = item.target;
    const originalBreakpoint = state.breakpoint;
    const targetViewport = activityTarget.viewport ?? state.breakpoint;
    state.breakpoint = targetViewport;
    postToCanvas("cxd:set-breakpoint", { breakpoint: targetViewport });
    if (activityTarget.directionId !== state.selectedDirectionId) {
      elements.saveLabel.textContent = "Switching…";
      let result;
      try {
        result = await api("/api/select-direction", {
          method: "POST",
          body: {
            id: `select-${activityTarget.directionId}-r${state.revision + 1}`,
            directionId: activityTarget.directionId,
            baseRevision: state.revision,
          },
        });
      } catch (error) {
        state.breakpoint = originalBreakpoint;
        postToCanvas("cxd:set-breakpoint", { breakpoint: originalBreakpoint });
        elements.saveLabel.textContent = "Not saved";
        showToast(error instanceof Error ? error.message : String(error));
        return;
      }
      closeLeft(false);
      if (!await refreshCommittedMutation(result.revision)) {
        elements.activityTrigger.focus();
        return;
      }
    } else {
      closeLeft(false);
    }
    if (state.selectedDirectionId !== activityTarget.directionId) {
      showToast("The comment direction is no longer current.");
      elements.activityTrigger.focus();
      return;
    }
    if (!await waitForCanvasReady()) {
      showToast("The comment canvas did not finish loading.");
      elements.activityTrigger.focus();
      return;
    }
    const comment = state.comments.find(({ id }) => id === activityTarget.commentId);
    if (
      !comment
      || comment.directionId !== activityTarget.directionId
      || (activityTarget.viewport !== undefined && commentTargetViewport(comment.target) !== activityTarget.viewport)
    ) {
      showToast("The comment target changed. Reopen Activity to continue.");
      elements.activityTrigger.focus();
      return;
    }
    const viewport = elements.canvasViewport.getBoundingClientRect();
    const kind = commentTargetKind(comment.target);
    const rect = commentTargetRect(comment.target) ?? { x: 0, y: 0, width: 1, height: 1 };
    const target = {
      kind,
      ...(kind === "node" && commentTargetNodeId(comment.target) ? { nodeId: commentTargetNodeId(comment.target) } : {}),
      type: kind === "direction" ? "page" : kind === "region" ? "region" : "component",
      role: "feedback",
      bbox: kind === "direction" ? { x: 0, y: 0, width: 1, height: 1 } : rect,
      ...(kind === "region" ? { documentRect: rect } : {}),
      bounds: {
        width: Math.max(1, Math.round(rect.width * viewport.width)),
        height: Math.max(1, Math.round(rect.height * viewport.height)),
      },
      tokens: [],
      layout: { display: "anchored", position: "canvas" },
      styles: {},
    };
    state.mode = "annotate";
    openComposer(target, false, {
      directionId: activityTarget.directionId,
      viewport: targetViewport,
    });
  }

  function openActivityItem(item) {
    if (item.target.kind === "comment") {
      void openActivityComment(item);
      return;
    }
    state.activityDetailId = item.id;
    renderActivity();
    queueMicrotask(() => elements.activityDetail.focus({ preventScroll: true }));
  }

  function clearCanvasPreview() {
    if (state.selectedTarget?.nodeId) {
      postToCanvas("cxd:clear-preview", { nodeId: state.selectedTarget.nodeId });
    }
  }

  function cancelComposer(restoreFocus = true) {
    clearCanvasPreview();
    state.rightOpen = false;
    state.selectedTarget = null;
    state.commentContext = null;
    state.inspectorAction = "comment";
    state.adjustOpen = false;
    state.proposedAdjustments = [];
    resetTweakState();
    clearProposalInputs();
    render();
    syncBridgeMode();
    if (restoreFocus) elements.annotate.focus();
  }

  async function saveComment() {
    const target = state.selectedTarget;
    const context = state.commentContext;
    const text = elements.commentInput.value.trim();
    if (!target || !context?.directionId || text.length === 0 || state.saving) {
      if (text.length === 0) showToast("Write a comment before saving.");
      return;
    }
    const id = `comment-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    state.saving = true;
    render();
    let result;
    try {
      result = await api("/api/comments", {
        method: "POST",
        body: {
          id: `add-${id}`,
          op: "addComment",
          target: id,
          value: {
            directionId: context.directionId,
            target: target.kind === "direction"
              ? { kind: "direction" }
              : target.kind === "node"
                ? { kind: "node", nodeId: target.nodeId, bbox: target.bbox, viewport: context.viewport }
                : {
                    kind: "region",
                    documentRect: target.documentRect ?? target.bbox,
                    viewport: context.viewport,
                  },
            text,
            proposedAdjustments: state.proposedAdjustments,
          },
          expectedChange: `Add ${target.kind} design feedback ${id}`,
          verification: {
            regions: [target.kind === "node" ? target.nodeId : "full-stage"],
            viewports: [context.viewport],
          },
          baseRevision: state.revision,
        },
      });
    } catch (error) {
      state.saving = false;
      render();
      showToast(error instanceof Error ? error.message : String(error));
      return;
    }
    clearCanvasPreview();
    state.rightOpen = false;
    state.selectedTarget = null;
    state.commentContext = null;
    state.hoveredTarget = null;
    state.inspectorAction = "comment";
    state.adjustOpen = false;
    state.proposedAdjustments = [];
    state.saving = false;
    render();
    syncBridgeMode();
    if (await refreshCommittedMutation(result.revision)) {
      showToast(state.collaboration?.watcher?.connected === true
        ? "Feedback sent to the active Codex review."
        : "Feedback saved for the next Codex turn.");
    }
  }

  function resetTweakState() {
    state.tweakView = "simple";
    state.tweakCommitted = new Map();
    state.tweakPreview = new Map();
    state.tweakBaseValues = {};
    state.tweakDirty = false;
    state.tweakSaving = false;
    state.rollbackSelection = null;
    state.rollbackConfirming = false;
  }

  function prepareTweakState(target) {
    const direction = currentDirection();
    const committed = direction?.adjustments?.[target.nodeId] ?? [];
    state.tweakView = "simple";
    state.tweakCommitted = new Map(committed.map(({ property, value }) => [property, value]));
    state.tweakPreview = new Map(state.tweakCommitted);
    state.tweakBaseValues = baseTweakValues(target);
    state.tweakDirty = false;
    state.rollbackSelection = null;
    state.rollbackConfirming = false;
  }

  function openTweakInspector(target) {
    const normalized = normalizeTarget(target);
    if (!normalized?.nodeId) {
      showToast("Adjust requires a recognized component.");
      return;
    }
    clearCanvasPreview();
    state.selectedTarget = normalized;
    state.hoveredTarget = normalized;
    state.rightOpen = true;
    state.leftDrawer = null;
    state.inspectorAction = "adjust";
    state.adjustOpen = false;
    state.proposedAdjustments = [];
    clearProposalInputs();
    prepareTweakState(normalized);
    render();
    syncBridgeMode();
    syncTweakInputs();
    queueMicrotask(() => elements.tweakInputs[0]?.focus());
  }

  function setInspectorAction(action) {
    const target = state.selectedTarget;
    if (!target || (action === "adjust" && target.nodeId === undefined)) return;
    if (action === state.inspectorAction) return;
    if (action === "adjust") {
      openTweakInspector(target);
      return;
    }
    clearCanvasPreview();
    resetTweakState();
    state.inspectorAction = "comment";
    render();
    syncBridgeMode();
    queueMicrotask(() => elements.commentInput.focus());
  }

  function previewTweaks() {
    if (!state.selectedTarget?.nodeId) return;
    postToCanvas("cxd:preview-adjustment", {
      nodeId: state.selectedTarget.nodeId,
      adjustments: effectiveAdjustments(state.tweakPreview),
    });
  }

  function updateTweakInput(input) {
    if (input.disabled) return;
    const property = input.dataset.tweakProperty;
    const parsed = parseTweakValue(property, input.value);
    input.dataset.invalid = String(parsed === null && input.value.trim().length > 0);
    if (parsed === null) state.tweakPreview.delete(property);
    else state.tweakPreview.set(property, parsed);
    state.tweakDirty = adjustmentKey(state.tweakPreview) !== adjustmentKey(state.tweakCommitted);
    previewTweaks();
    renderTweakInspector();
  }

  function discardTweaks(restoreFocus = true) {
    clearCanvasPreview();
    state.rightOpen = false;
    state.selectedTarget = null;
    state.hoveredTarget = null;
    state.inspectorAction = "comment";
    resetTweakState();
    render();
    syncBridgeMode();
    if (restoreFocus) elements.annotate.focus();
  }

  async function saveTweaks() {
    const target = state.selectedTarget;
    const adjustments = effectiveAdjustments(state.tweakPreview, target);
    if (!target?.nodeId || !state.tweakDirty || adjustments.length === 0 || state.tweakSaving) return;
    state.tweakSaving = true;
    elements.saveLabel.textContent = "Saving tweak…";
    renderTweakInspector();
    let result;
    try {
      result = await api("/api/operations", {
        method: "POST",
        body: {
          id: `tweak-${target.nodeId}-${Date.now().toString(36)}`,
          op: "adjustNode",
          target: target.nodeId,
          directionId: state.selectedDirectionId,
          value: adjustments,
          expectedChange: `Save visual tweaks for ${target.nodeId}`,
          verification: { regions: [target.nodeId], viewports: [state.breakpoint] },
          baseRevision: state.revision,
        },
      });
    } catch (error) {
      state.tweakSaving = false;
      elements.saveLabel.textContent = "Not saved";
      renderTweakInspector();
      showToast(error instanceof Error ? error.message : String(error));
      return;
    }
    clearCanvasPreview();
    state.rightOpen = false;
    state.selectedTarget = null;
    state.hoveredTarget = null;
    state.inspectorAction = "comment";
    resetTweakState();
    render();
    syncBridgeMode();
    if (await refreshCommittedMutation(result.revision)) {
      showToast("Tweak saved with an immutable snapshot.");
    }
  }

  async function confirmRollback() {
    const snapshotId = state.rollbackSelection;
    if (!snapshotId || state.tweakSaving) return;
    state.tweakSaving = true;
    elements.saveLabel.textContent = "Rolling back…";
    renderTweakInspector();
    let result;
    try {
      result = await api("/api/rollback", {
        method: "POST",
        body: {
          id: `rollback-${Date.now().toString(36)}-${snapshotId}`,
          snapshotId,
          baseRevision: state.revision,
        },
      });
    } catch (error) {
      state.tweakSaving = false;
      elements.saveLabel.textContent = "Not saved";
      renderTweakInspector();
      showToast(error instanceof Error ? error.message : String(error));
      return;
    }
    clearCanvasPreview();
    state.rightOpen = false;
    state.selectedTarget = null;
    state.hoveredTarget = null;
    state.inspectorAction = "comment";
    resetTweakState();
    render();
    syncBridgeMode();
    if (await refreshCommittedMutation(result.revision)) {
      showToast("Snapshot restored as a new revision.");
    }
  }

  function leftDrawerElement(type = state.leftDrawer) {
    return type === "activity" ? elements.activityDrawer : type === "directions" ? elements.leftDrawer : null;
  }

  function leftDrawerTrigger(type) {
    return type === "activity" ? elements.activityTrigger : elements.directionTrigger;
  }

  function closeLeft(restoreFocus) {
    const closing = state.leftDrawer;
    state.leftDrawer = null;
    render();
    if (restoreFocus && closing !== null) leftDrawerTrigger(closing).focus();
  }

  function toggleLeftDrawer(type) {
    const trigger = leftDrawerTrigger(type);
    if (state.rightOpen) {
      clearCanvasPreview();
      state.selectedTarget = null;
      state.inspectorAction = "comment";
      resetTweakState();
    }
    state.leftDrawer = state.leftDrawer === type ? null : type;
    state.activityDetailId = null;
    state.rightOpen = false;
    render();
    syncBridgeMode();
    if (state.leftDrawer === type) {
      queueMicrotask(() => leftDrawerElement(type)?.querySelector("button")?.focus());
    } else {
      trigger.focus();
    }
  }

  function closeRight(restoreFocus) {
    clearCanvasPreview();
    state.rightOpen = false;
    state.selectedTarget = null;
    state.inspectorAction = "comment";
    state.adjustOpen = false;
    state.proposedAdjustments = [];
    resetTweakState();
    render();
    syncBridgeMode();
    if (restoreFocus && lastFocus instanceof HTMLElement) lastFocus.focus();
  }

  function toggleMode(mode, trigger) {
    lastFocus = trigger;
    clearCanvasPreview();
    state.mode = state.mode === mode ? "browse" : mode;
    state.leftDrawer = null;
    state.rightOpen = false;
    state.selectedTarget = null;
    state.hoveredTarget = null;
    state.inspectorAction = "comment";
    state.adjustOpen = false;
    state.proposedAdjustments = [];
    resetTweakState();
    render();
    syncBridgeMode();
  }

  function setBreakpoint(breakpoint) {
    state.breakpoint = breakpoint;
    render();
    postToCanvas("cxd:set-breakpoint", { breakpoint });
  }

  function setZoom(next) {
    state.zoom = Math.max(50, Math.min(150, next));
    render();
  }

  function openDirectionFeedback(direction) {
    const viewport = elements.canvasViewport.getBoundingClientRect();
    openComposer({
      kind: "direction",
      type: "page",
      role: "whole page",
      bbox: { x: 0, y: 0, width: 1, height: 1 },
      bounds: { width: Math.max(1, Math.round(viewport.width)), height: Math.max(1, Math.round(viewport.height)) },
      tokens: [],
      layout: { display: "page", position: "canvas" },
      styles: {},
    }, false, {
      directionId: direction.id,
      viewport: state.breakpoint,
    });
  }

  elements.activityTrigger.addEventListener("click", () => toggleLeftDrawer("activity"));
  elements.directionTrigger.addEventListener("click", () => toggleLeftDrawer("directions"));
  elements.annotate.addEventListener("click", () => toggleMode("annotate", elements.annotate));
  document.querySelectorAll("[data-breakpoint-button]").forEach((button) => {
    button.addEventListener("click", () => setBreakpoint(button.dataset.breakpointButton));
  });
  document.querySelectorAll("[data-close-left]").forEach((button) => {
    button.addEventListener("click", () => closeLeft(true));
  });
  document.querySelector("[data-close-right]").addEventListener("click", () => closeRight(true));
  elements.scrim.addEventListener("click", () => {
    if (state.leftDrawer !== null) closeLeft(true);
    else if (state.rightOpen && state.inspectorAction === "adjust") discardTweaks(true);
    else if (state.rightOpen) cancelComposer(true);
  });
  document.querySelector("[data-preview-comment]").addEventListener("click", () => {
    if (!state.hoveredTarget) return;
    if (state.mode !== "annotate") {
      state.mode = "annotate";
    }
    openComposer(state.hoveredTarget, false);
  });
  document.querySelector("[data-preview-adjust]").addEventListener("click", () => {
    if (!state.hoveredTarget) return;
    openTweakInspector(state.hoveredTarget);
  });
  elements.inspectorActionButtons.forEach((button, index) => {
    button.addEventListener("click", () => setInspectorAction(button.dataset.inspectorAction));
    button.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const offset = event.key === "ArrowRight" ? 1 : -1;
      const next = elements.inspectorActionButtons[(index + offset + elements.inspectorActionButtons.length)
        % elements.inspectorActionButtons.length];
      if (next.disabled) return;
      setInspectorAction(next.dataset.inspectorAction);
      next.focus();
    });
  });
  elements.adjustDisclosure.addEventListener("click", () => {
    if (!state.selectedTarget?.nodeId) return;
    state.adjustOpen = !state.adjustOpen;
    render();
  });
  elements.proposalFields.querySelectorAll("input[name]").forEach((input) => {
    input.addEventListener("input", previewProposal);
  });
  document.querySelector("[data-cancel-annotation]").addEventListener("click", () => cancelComposer(true));
  elements.saveComment.addEventListener("click", () => void saveComment());
  elements.commentInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void saveComment();
    }
  });
  elements.tweakTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      state.tweakView = tab.dataset.tweakView;
      renderTweakInspector();
    });
  });
  elements.tweakInputs.forEach((input) => {
    input.addEventListener("input", () => updateTweakInput(input));
    input.addEventListener("change", () => updateTweakInput(input));
  });
  elements.discardTweaks.addEventListener("click", () => discardTweaks(true));
  elements.saveTweaks.addEventListener("click", () => void saveTweaks());
  elements.rollback.addEventListener("click", () => {
    if (!state.rollbackSelection) return;
    state.rollbackConfirming = true;
    renderHistory();
  });
  elements.cancelRollback.addEventListener("click", () => {
    state.rollbackConfirming = false;
    renderHistory();
  });
  elements.confirmRollback.addEventListener("click", () => void confirmRollback());
  document.querySelectorAll("[data-zoom]").forEach((button) => {
    button.addEventListener("click", () => {
      if (button.dataset.zoom === "fit") setZoom(100);
      else setZoom(state.zoom + (button.dataset.zoom === "in" ? 10 : -10));
    });
  });
  elements.handoffAction.addEventListener("click", () => void requestGeneration());
  elements.verificationAction.addEventListener("click", () => void requestVerification());
  document.addEventListener("keydown", (event) => {
    if (event.key === "Tab" && state.leftDrawer !== null) {
      const drawer = leftDrawerElement();
      const focusable = drawer ? [...drawer.querySelectorAll(
        'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
      )].filter((element) => element instanceof HTMLElement && !element.hidden) : [];
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!drawer.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    if (state.inspectorAction === "adjust" && state.rightOpen && (event.metaKey || event.ctrlKey)) {
      if (event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveTweaks();
        return;
      }
      if (event.key.toLowerCase() === "z") {
        event.preventDefault();
        discardTweaks(true);
        return;
      }
    }
    if (event.key !== "Escape") return;
    if (state.leftDrawer !== null) closeLeft(true);
    else if (state.rightOpen && state.inspectorAction === "adjust") discardTweaks(true);
    else if (state.rightOpen) cancelComposer(true);
  });
  elements.canvasFrame.addEventListener("load", () => {
    elements.canvasViewport.dataset.ready = "true";
    syncBridgeMode();
    postToCanvas("cxd:set-breakpoint", { breakpoint: state.breakpoint });
  });
  globalThis.addEventListener("message", (event) => {
    if (event.source !== elements.canvasFrame.contentWindow) return;
    if (event.origin !== "null" && event.origin !== location.origin) return;
    const message = event.data;
    if (!message || typeof message !== "object" || message.channel !== channel) return;
    if (message.type === "cxd:ready") {
      elements.canvasViewport.dataset.ready = "true";
      syncBridgeMode();
      syncCommentAnchors();
    } else if (message.type === "cxd:anchor-geometry") {
      const nodes = new Map();
      if (Array.isArray(message.nodes)) {
        for (const entry of message.nodes) {
          if (!entry || typeof entry.nodeId !== "string") continue;
          if (entry.missing === true) {
            nodes.set(entry.nodeId, { missing: true });
            continue;
          }
          const bbox = entry.bbox;
          if (
            bbox
            && finiteNumber(bbox.x, 0, 1)
            && finiteNumber(bbox.y, 0, 1)
            && finiteNumber(bbox.width, 0, 1)
            && finiteNumber(bbox.height, 0, 1)
            && bbox.x + bbox.width <= 1.001
            && bbox.y + bbox.height <= 1.001
          ) {
            nodes.set(entry.nodeId, {
              bbox: { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height },
              visible: entry.visible !== false,
            });
          }
        }
      }
      const document = message.document;
      state.anchorGeometry = {
        nodes,
        document: document && typeof document === "object" ? document : null,
      };
      renderPins();
    } else if (message.type === "cxd:hover-target") {
      const target = normalizeTarget(message.target);
      if (!target) return;
      state.hoveredTarget = target;
      renderPreview();
    } else if (message.type === "cxd:hover-clear") {
      if (state.selectedTarget === null) {
        state.hoveredTarget = null;
        renderPreview();
      }
    } else if (message.type === "cxd:select-target" || message.type === "cxd:select-region") {
      const target = normalizeTarget(message.target);
      if (!target) return;
      if (state.inspectorAction === "adjust" && state.rightOpen && target.nodeId !== undefined) openTweakInspector(target);
      else openComposer(target, false);
    } else if (message.type === "cxd:resize-target" && bridgeMode() === "tweaks") {
      if (!state.selectedTarget?.nodeId || message.nodeId !== state.selectedTarget.nodeId || !Array.isArray(message.adjustments)) return;
      for (const adjustment of message.adjustments) {
        if (!adjustment || typeof adjustment.property !== "string") continue;
        const parsed = parseTweakValue(adjustment.property, adjustment.value);
        if (parsed !== null) state.tweakPreview.set(adjustment.property, parsed);
      }
      state.tweakDirty = adjustmentKey(state.tweakPreview) !== adjustmentKey(state.tweakCommitted);
      previewTweaks();
      syncTweakInputs();
      renderTweakInspector();
    }
  });
  addEventListener("resize", () => {
    if (state.hoveredTarget) placePreview(state.hoveredTarget);
    placeSelectionPanel();
  });

  const verificationStates = Object.freeze([
    "browse", "mobile-browse", "annotate-preview", "annotate-composer", "adjust",
    "tweaks-simple", "tweaks-pro", "tweaks-code", "directions", "comment-pin",
    "rollback", "reduced-motion", "activity-open", "feedback-pending",
    "feedback-processing", "feedback-needs-input", "verification-waiting",
    "verification-running", "verification-pass", "verification-fail", "handoff-ready",
  ]);
  async function setVerificationState(name, targetInput) {
    if (!verificationStates.includes(name)) throw new Error(`Unknown verification state: ${String(name)}`);
    const verificationTarget = normalizeTarget(targetInput);
    const targetRequired = [
      "annotate-preview", "annotate-composer", "adjust", "tweaks-simple",
      "tweaks-pro", "tweaks-code", "comment-pin", "rollback",
    ].includes(name);
    if (targetRequired && !verificationTarget?.nodeId) {
      throw new Error(`Verification state requires a recognized target: ${name}`);
    }
    clearCanvasPreview();
    state.mode = "browse";
    state.inspectorAction = "comment";
    state.breakpoint = name === "mobile-browse"
      || (name === "activity-open" && innerWidth <= 480)
      ? "mobile"
      : "desktop";
    state.leftDrawer = null;
    state.rightOpen = false;
    state.hoveredTarget = null;
    state.selectedTarget = null;
    state.adjustOpen = false;
    state.proposedAdjustments = [];
    state.tweakView = "simple";
    state.tweakCommitted = new Map();
    state.tweakPreview = new Map();
    state.tweakBaseValues = {};
    state.tweakDirty = false;
    state.rollbackSelection = null;
    state.rollbackConfirming = false;
    state.comments = state.comments.filter(({ id }) => id !== "verification-comment");
    state.snapshots = state.snapshots.filter(({ id }) => id !== "verification-snapshot");
    clearProposalInputs();

    const verificationTime = "2026-07-17T16:00:00.000Z";
    const feedback = { pending: 0, processing: 0, needsInput: 0, resolved: 0, items: [] };
    const watcher = { connected: false, count: 0, ids: [] };
    const verification = { status: "ready", reportStatus: "not-run", gateReady: false };
    state.generateReadiness = {
      directionReady: true,
      feedbackReady: true,
      intentReady: false,
      gateReady: false,
      drifted: false,
      canGenerate: false,
      reason: "intent-not-ready",
    };
    state.activity = [];
    state.collaboration = {
      project: state.project ?? "verification-project",
      revision: state.revision,
      selectedDirection: {
        id: state.selectedDirectionId ?? "direction-a",
        name: state.directions.find(({ id }) => id === state.selectedDirectionId)?.name ?? "First draft",
        revision: state.directions.find(({ id }) => id === state.selectedDirectionId)?.revision ?? 0,
        sourceHash: "0".repeat(64),
        artifactHash: "1".repeat(64),
      },
      feedback,
      watcher,
      verification,
      handoff: { ready: false, reason: "intent-not-ready" },
      generation: { status: "idle" },
      target: { configured: true, drifted: false },
      activity: state.activity,
    };

    const feedbackState = name.startsWith("feedback-")
      ? name.slice("feedback-".length)
      : null;
    if (feedbackState !== null) {
      const feedbackKey = feedbackState === "needs-input" ? "needsInput" : feedbackState;
      feedback[feedbackKey] = 1;
      feedback.items = [{
        id: "verification-feedback",
        directionId: state.selectedDirectionId,
        text: feedbackState === "needs-input"
          ? "Choose whether the title should lead with product or audience."
          : "Tighten the title rhythm after the signal field settles.",
        status: feedbackState,
      }];
      if (feedbackState === "processing") {
        watcher.connected = true;
        watcher.count = 1;
        watcher.ids = ["verification-watcher"];
      }
      state.generateReadiness.feedbackReady = false;
      state.generateReadiness.reason = "feedback-not-ready";
      state.activity = [{
        id: "feedback:verification-feedback",
        type: "feedback",
        status: feedbackState,
        revision: state.revision,
        createdAt: verificationTime,
        summary: feedback.items[0].text,
        target: {
          kind: "comment",
          commentId: "verification-feedback",
          directionId: state.selectedDirectionId,
          nodeId: verificationTarget?.nodeId,
          bbox: verificationTarget?.bbox,
          viewport: "desktop",
        },
        actor: "user",
      }];
      state.leftDrawer = "activity";
    }

    const verificationState = {
      "verification-waiting": { ui: "waiting-for-codex", row: "waiting", report: "not-run", gateReady: false },
      "verification-running": { ui: "verifying", row: "verifying", report: "not-run", gateReady: false },
      "verification-pass": { ui: "passed", row: "passed", report: "pass", gateReady: true },
      "verification-fail": { ui: "needs-attention", row: "failed", report: "fixable", gateReady: false },
      "handoff-ready": { ui: "passed", row: "passed", report: "pass", gateReady: true },
    }[name];
    if (verificationState) {
      verification.status = verificationState.ui;
      verification.reportStatus = verificationState.report;
      verification.gateReady = verificationState.gateReady;
      verification.intentPath = `verification/intent-r${String(state.revision).padStart(4, "0")}.json`;
      if (name === "verification-running") {
        watcher.connected = true;
        watcher.count = 1;
        watcher.ids = ["verification-watcher"];
      }
      state.generateReadiness.intentReady = true;
      state.generateReadiness.gateReady = verificationState.gateReady;
      state.generateReadiness.canGenerate = verificationState.gateReady;
      state.generateReadiness.reason = verificationState.gateReady ? "ready" : "gate-not-ready";
      state.activity = [{
        id: `verification:r${state.revision}`,
        type: "verification",
        status: verificationState.row,
        revision: state.revision,
        createdAt: verificationTime,
        summary: name === "verification-fail"
          ? "Verification needs attention"
          : name === "verification-pass" || name === "handoff-ready"
            ? "Verification passed"
            : name === "verification-running"
              ? "Verification is running"
              : "Verification is waiting for Codex",
        target: {
          kind: "verification",
          intentPath: verification.intentPath,
          reportPath: "verification/report.json",
          ...(verificationState.gateReady ? { gatePath: "verification/design-gate.json" } : {}),
          reportStatus: verificationState.report,
          gateReady: verificationState.gateReady,
          findings: name === "verification-fail" ? [{
            gate: "layout",
            target: `390x844/${verificationTarget?.nodeId ?? "selected-target"}`,
            issue: "Title clips at the mobile viewport",
          }] : [],
        },
      }];
      state.leftDrawer = "activity";
    }

    if (name === "activity-open") {
      state.activity = [{
        id: "operation:verification-adjustment",
        type: "operation",
        status: "completed",
        revision: state.revision,
        createdAt: verificationTime,
        summary: `Adjusted ${verificationTarget?.nodeId ?? "selected target"}`,
        target: {
          kind: "node",
          directionId: state.selectedDirectionId,
          nodeId: verificationTarget?.nodeId ?? "selected-target",
        },
        actor: "user",
      }];
      state.leftDrawer = "activity";
    } else if (name === "handoff-ready") {
      const requestPath = `handoff/generate-request-r${String(state.revision).padStart(4, "0")}.json`;
      state.generateReadiness.canGenerate = false;
      state.generateReadiness.reason = "requested";
      state.generateReadiness.requestPath = requestPath;
      state.collaboration.handoff = { ready: true, reason: "requested" };
      state.collaboration.generation = { status: "requested", requestPath };
      state.activity = [{
        id: `handoff:r${state.revision}`,
        type: "handoff",
        status: "created",
        revision: state.revision,
        createdAt: verificationTime,
        summary: "Handoff request created for Codex",
        target: { kind: "handoff", requestPath },
      }, ...state.activity];
      state.leftDrawer = "activity";
    }
    state.collaboration.activity = state.activity;

    if (name === "directions") {
      state.leftDrawer = "directions";
    } else if (name === "annotate-preview") {
      state.mode = "annotate";
      state.hoveredTarget = verificationTarget;
    } else if (name === "annotate-composer" || name === "adjust") {
      state.mode = "annotate";
      state.inspectorAction = "comment";
      state.hoveredTarget = verificationTarget;
      state.selectedTarget = verificationTarget;
      state.rightOpen = true;
      state.adjustOpen = name === "adjust";
      elements.commentInput.value = "Increase hierarchy without losing the signal field.";
      if (name === "adjust") {
        const size = elements.proposalFields.querySelector('input[name="fontSize"]');
        const color = elements.proposalFields.querySelector('input[name="color"]');
        if (size) size.value = "112";
        if (color) color.value = "#ff4b32";
        state.proposedAdjustments = [
          { property: "fontSize", value: 112 },
          { property: "color", value: "#ff4b32" },
        ];
      }
    } else if (name.startsWith("tweaks-") || name === "rollback") {
      state.mode = "annotate";
      state.inspectorAction = "adjust";
      state.hoveredTarget = verificationTarget;
      state.selectedTarget = verificationTarget;
      state.rightOpen = true;
      state.tweakView = name.startsWith("tweaks-") ? name.slice("tweaks-".length) : "simple";
      state.tweakBaseValues = baseTweakValues(verificationTarget);
      state.tweakCommitted = new Map([["fontSize", 104]]);
      state.tweakPreview = new Map([
        ["fontSize", 112], ["color", "#ff4b32"], ["motionDuration", 720],
      ]);
      state.tweakDirty = true;
      if (name === "rollback") {
        const snapshot = {
          id: "verification-snapshot",
          directionId: state.selectedDirectionId,
          label: "Before hierarchy pass",
          projectRevision: Math.max(0, state.revision - 1),
          createdAt: "2026-07-16T16:00:00.000Z",
        };
        state.snapshots = [...state.snapshots, snapshot];
        state.rollbackSelection = snapshot.id;
        state.rollbackConfirming = true;
      }
    } else if (name === "comment-pin") {
      state.comments = [...state.comments, {
        id: "verification-comment",
        directionId: state.selectedDirectionId,
        target: {
          nodeId: verificationTarget.nodeId,
          bbox: verificationTarget.bbox,
          viewport: "desktop",
        },
        text: "Keep this title dominant at thumbnail scale.",
        proposedAdjustments: [],
        status: "open",
      }];
    }

    document.body.dataset.verificationState = name;
    render();
    if (bridgeMode() === "tweaks") {
      elements.tweakScroll.scrollTop = name === "rollback" ? elements.tweakScroll.scrollHeight : 0;
    }
    if (name === "reduced-motion") elements.modeLabel.textContent = "Reduced motion";
    if (bridgeMode() === "tweaks" && state.rightOpen) syncTweakInputs();
    syncBridgeMode();
    postToCanvas("cxd:set-breakpoint", { breakpoint: state.breakpoint });
    if (name === "adjust") {
      postToCanvas("cxd:preview-adjustment", {
        nodeId: verificationTarget.nodeId,
        adjustments: state.proposedAdjustments,
      });
    } else if (bridgeMode() === "tweaks" && state.rightOpen) {
      previewTweaks();
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      name,
      mode: state.mode,
      inspectorAction: state.inspectorAction,
      breakpoint: state.breakpoint,
      leftDrawer: state.leftDrawer,
      rightOpen: state.rightOpen,
    };
  }

  globalThis.CodexDesignWorkbench = Object.freeze({
    states: verificationStates,
    setVerificationState,
    connectEvents,
    scheduleAuthoritativeRefresh,
    disconnectEvents,
  });

  if (token) history.replaceState({}, "", location.pathname);
  addEventListener("pagehide", teardownPage, { once: true });
  render();
  void scheduleAuthoritativeRefresh().catch(() => undefined);
  connectEvents();
})();
