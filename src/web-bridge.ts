export const WEB_BRIDGE_SOURCE = String.raw`(() => {
  "use strict";
  const query = new URLSearchParams(location.search);
  const channel = query.get("channel") || "standalone";
  const runtimeScript = document.currentScript;
  const revision = (attribute, parameter) => {
    const embedded = runtimeScript && runtimeScript.dataset
      ? runtimeScript.dataset[attribute]
      : undefined;
    const raw = typeof embedded === "string" ? embedded : query.get(parameter);
    return typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : null;
  };
  const projectRevision = revision("cxdProjectRevision", "projectRevision");
  const directionRevision = revision("cxdDirectionRevision", "directionRevision");
  const allowedModes = new Set(["browse", "annotate", "tweaks"]);
  const pxProperties = new Map([
    ["fontSize", "fontSize"], ["letterSpacing", "letterSpacing"],
    ["padding", "padding"], ["gap", "gap"], ["borderRadius", "borderRadius"],
    ["width", "width"], ["height", "height"],
  ]);
  const directProperties = new Map([
    ["fontFamily", "fontFamily"], ["lineHeight", "lineHeight"],
    ["color", "color"], ["backgroundColor", "backgroundColor"],
    ["opacity", "opacity"], ["textAlign", "textAlign"],
  ]);
  const originals = new Map();
  const translations = new Map();
  const requestedAnchorNodeIds = new Set();
  let mode = "browse";
  let drag = null;
  let geometryFrame = 0;
  let anchorResizeObserver = null;

  const overlayStyle = "position:fixed;z-index:2147483646;pointer-events:none;box-sizing:border-box;display:none";
  const hoverOverlay = document.createElement("div");
  hoverOverlay.setAttribute("data-cxd-overlay", "hover");
  hoverOverlay.setAttribute("style", overlayStyle + ";border:1px solid #f05b36;background:rgba(240,91,54,.04)");
  const selectionOverlay = document.createElement("div");
  selectionOverlay.setAttribute("data-cxd-overlay", "selection");
  selectionOverlay.setAttribute("style", overlayStyle + ";border:1px solid #f05b36;background:rgba(240,91,54,.06)");
  const regionOverlay = document.createElement("div");
  regionOverlay.setAttribute("data-cxd-overlay", "region");
  regionOverlay.setAttribute("style", overlayStyle + ";border:1px solid #f05b36;background:rgba(240,91,54,.09)");
  document.documentElement.append(hoverOverlay, selectionOverlay, regionOverlay);

  const handlePositions = new Map([
    ["nw", "left:0;top:0;cursor:nwse-resize"],
    ["n", "left:50%;top:0;cursor:ns-resize;transform:translateX(-50%)"],
    ["ne", "right:0;top:0;cursor:nesw-resize"],
    ["e", "right:0;top:50%;cursor:ew-resize;transform:translateY(-50%)"],
    ["se", "right:0;bottom:0;cursor:nwse-resize"],
    ["s", "left:50%;bottom:0;cursor:ns-resize;transform:translateX(-50%)"],
    ["sw", "left:0;bottom:0;cursor:nesw-resize"],
    ["w", "left:0;top:50%;cursor:ew-resize;transform:translateY(-50%)"],
  ]);
  const handles = [];
  for (const [name, position] of handlePositions) {
    const handle = document.createElement("span");
    handle.setAttribute("data-cxd-handle", name);
    handle.setAttribute("aria-hidden", "true");
    handle.setAttribute("style", "width:8px;height:8px;position:absolute;display:none;pointer-events:auto;box-sizing:border-box;border:1px solid #f05b36;background:#f7f5ef;" + position);
    selectionOverlay.append(handle);
    handles.push(handle);
  }

  const send = (type, payload = {}) => parent.postMessage({ type, channel, ...payload }, location.origin);
  const nodeFor = (target) => target instanceof Element ? target.closest("[data-cxd-node]") : null;
  const semanticRoles = new Map([
    ["a", "link"], ["button", "button"], ["footer", "contentinfo"],
    ["h1", "heading"], ["h2", "heading"], ["h3", "heading"],
    ["h4", "heading"], ["h5", "heading"], ["h6", "heading"],
    ["header", "banner"], ["img", "img"], ["li", "listitem"],
    ["main", "main"], ["nav", "navigation"], ["ol", "list"],
    ["p", "paragraph"], ["textarea", "textbox"], ["ul", "list"],
  ]);
  const semanticRole = (element) => element.getAttribute("data-cxd-role")
    || element.getAttribute("role")
    || semanticRoles.get(element.tagName.toLowerCase())
    || "element";
  const numericPx = (value, fallback = 0) => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const hasOwnText = (element) => [...element.childNodes].some(
    (node) => node.nodeType === Node.TEXT_NODE && /\S/.test(node.textContent || ""),
  );
  const renderedTextElements = (element) => [element, ...element.querySelectorAll("*")]
    .filter((candidate) => {
      const computed = getComputedStyle(candidate);
      return hasOwnText(candidate) && computed.display !== "none" && computed.visibility !== "hidden";
    });
  const fontSizeAffectsText = (element) => {
    const text = renderedTextElements(element);
    if (text.length === 0) return false;
    const before = text.map((candidate) => numericPx(getComputedStyle(candidate).fontSize));
    const original = element.getAttribute("style");
    const probeSize = numericPx(getComputedStyle(element).fontSize, 16) + 1;
    element.style.setProperty("font-size", probeSize + "px");
    const after = text.map((candidate) => numericPx(getComputedStyle(candidate).fontSize));
    if (original === null) element.removeAttribute("style");
    else element.setAttribute("style", original);
    return after.some((value, index) => Math.abs(value - before[index]) >= 0.5);
  };
  const colorHex = (value) => {
    const match = value.match(/^rgba?\((\d+)[, ]+(\d+)[, ]+(\d+)(?:[, /]+([\d.]+))?\)$/i);
    if (!match || (match[4] !== undefined && Number(match[4]) === 0)) return null;
    return "#" + [match[1], match[2], match[3]]
      .map((part) => Math.max(0, Math.min(255, Number(part))).toString(16).padStart(2, "0"))
      .join("");
  };
  const computedValues = (computed, rect) => {
    const fontSize = numericPx(computed.fontSize, 16);
    const lineHeightPx = numericPx(computed.lineHeight, fontSize * 1.2);
    const fontFamily = computed.fontFamily.replace(/["']/g, "").slice(0, 128);
    const textColor = colorHex(computed.color);
    const fillColor = colorHex(computed.backgroundColor);
    return {
      ...(fontFamily ? { fontFamily } : {}),
      fontSize: Number(fontSize.toFixed(3)),
      lineHeight: Number((lineHeightPx / fontSize).toFixed(3)),
      letterSpacing: Number(numericPx(computed.letterSpacing, 0).toFixed(3)),
      ...(textColor ? { color: textColor } : {}),
      ...(fillColor ? { backgroundColor: fillColor } : {}),
      padding: Number(numericPx(computed.paddingTop, 0).toFixed(3)),
      gap: Number(numericPx(computed.gap, 0).toFixed(3)),
      borderRadius: Number(numericPx(computed.borderTopLeftRadius, 0).toFixed(3)),
      opacity: Number(Number(computed.opacity || 1).toFixed(3)),
      width: Number(rect.width.toFixed(3)),
      height: Number(rect.height.toFixed(3)),
      x: 0,
      y: 0,
      textAlign: ["left", "center", "right"].includes(computed.textAlign) ? computed.textAlign : "left",
      motionDelay: numericPx(computed.getPropertyValue("--cxd-motion-delay"), 0),
      motionDuration: numericPx(computed.getPropertyValue("--cxd-motion-duration"), 0),
      motionEasing: computed.getPropertyValue("--cxd-motion-easing").trim() || "ease",
    };
  };
  const normalizedRect = (rect) => {
    const left = Math.max(0, Math.min(innerWidth, rect.left));
    const top = Math.max(0, Math.min(innerHeight, rect.top));
    const right = Math.max(left, Math.min(innerWidth, rect.left + rect.width));
    const bottom = Math.max(top, Math.min(innerHeight, rect.top + rect.height));
    return {
      x: left / innerWidth,
      y: top / innerHeight,
      width: (right - left) / innerWidth,
      height: (bottom - top) / innerHeight,
    };
  };
  const documentMetrics = () => {
    const root = document.documentElement;
    const body = document.body;
    return {
      width: Math.max(innerWidth, root.scrollWidth, body ? body.scrollWidth : 0),
      height: Math.max(innerHeight, root.scrollHeight, body ? body.scrollHeight : 0),
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      scrollX,
      scrollY,
    };
  };
  const sendAnchorGeometry = () => {
    geometryFrame = 0;
    const nodes = [];
    for (const nodeId of requestedAnchorNodeIds) {
      const element = findNode(nodeId);
      if (!element) {
        nodes.push({ nodeId, visible: false, missing: true });
        continue;
      }
      const rect = element.getBoundingClientRect();
      const bbox = normalizedRect(rect);
      nodes.push({
        nodeId,
        bbox,
        visible: bbox.width > 0 && bbox.height > 0,
      });
    }
    send("cxd:anchor-geometry", { nodes, document: documentMetrics() });
  };
  const scheduleAnchorGeometry = () => {
    if (geometryFrame !== 0) return;
    geometryFrame = requestAnimationFrame(sendAnchorGeometry);
  };
  const targetInfo = (element) => {
    const rect = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    return {
      nodeId: element.getAttribute("data-cxd-node"),
      type: element.tagName.toLowerCase(),
      role: semanticRole(element),
      bounds: { width: Math.round(rect.width), height: Math.round(rect.height) },
      bbox: normalizedRect(rect),
      tokens: (element.getAttribute("data-cxd-token") || "").split(/\s+/).filter(Boolean),
      layout: { display: computed.display, position: computed.position },
      capabilities: { fontSize: fontSizeAffectsText(element) },
      styles: computedValues(computed, rect),
    };
  };
  const draw = (overlay, rect) => {
    overlay.style.display = "block";
    overlay.style.left = rect.left + "px";
    overlay.style.top = rect.top + "px";
    overlay.style.width = rect.width + "px";
    overlay.style.height = rect.height + "px";
  };
  const hide = (overlay) => { overlay.style.display = "none"; };
  const findNode = (nodeId) => [...document.querySelectorAll("[data-cxd-node]")]
    .find((element) => element.getAttribute("data-cxd-node") === nodeId);

  const remember = (element, nodeId) => {
    if (!originals.has(nodeId)) originals.set(nodeId, element.getAttribute("style"));
  };
  const restoreInlineStyle = (element, nodeId) => {
    const original = originals.get(nodeId);
    if (original === null) element.removeAttribute("style");
    else if (typeof original === "string") element.setAttribute("style", original);
    translations.set(nodeId, { x: 0, y: 0 });
  };
  const applyAdjustments = (nodeId, adjustments) => {
    const element = findNode(nodeId);
    if (!element || !Array.isArray(adjustments)) return;
    remember(element, nodeId);
    restoreInlineStyle(element, nodeId);
    const translation = translations.get(nodeId) || { x: 0, y: 0 };
    for (const adjustment of adjustments) {
      if (!adjustment || typeof adjustment.property !== "string") continue;
      const pxName = pxProperties.get(adjustment.property);
      const directName = directProperties.get(adjustment.property);
      if (pxName && typeof adjustment.value === "number") element.style[pxName] = adjustment.value + "px";
      else if (directName && (typeof adjustment.value === "number" || typeof adjustment.value === "string")) element.style[directName] = String(adjustment.value);
      else if ((adjustment.property === "x" || adjustment.property === "y") && typeof adjustment.value === "number") translation[adjustment.property] = adjustment.value;
      else if (adjustment.property === "motionDelay" && typeof adjustment.value === "number") element.style.setProperty("--cxd-motion-delay", adjustment.value + "ms");
      else if (adjustment.property === "motionDuration" && typeof adjustment.value === "number") element.style.setProperty("--cxd-motion-duration", adjustment.value + "ms");
      else if (adjustment.property === "motionEasing" && typeof adjustment.value === "string") element.style.setProperty("--cxd-motion-easing", adjustment.value);
    }
    translations.set(nodeId, translation);
    if (translation.x !== 0 || translation.y !== 0) element.style.transform = "translate3d(" + translation.x + "px," + translation.y + "px,0)";
    draw(selectionOverlay, element.getBoundingClientRect());
  };
  const clearPreview = (nodeId) => {
    const element = findNode(nodeId);
    if (!element) return;
    if (originals.has(nodeId)) {
      restoreInlineStyle(element, nodeId);
      originals.delete(nodeId);
      translations.delete(nodeId);
    }
    hide(selectionOverlay);
  };
  const nodeMap = () => [...document.querySelectorAll("[data-cxd-node]")].map(targetInfo);

  addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== parent || event.origin !== location.origin || !message || message.channel !== channel) return;
    if (message.type === "cxd:set-mode" && allowedModes.has(message.mode)) {
      mode = message.mode;
      document.documentElement.dataset.cxdMode = mode;
      selectionOverlay.style.pointerEvents = mode === "tweaks" ? "auto" : "none";
      handles.forEach((handle) => { handle.style.display = mode === "tweaks" ? "block" : "none"; });
      if (mode === "browse") {
        hide(hoverOverlay); hide(selectionOverlay); hide(regionOverlay);
      }
    } else if (message.type === "cxd:preview-adjustment" && typeof message.nodeId === "string") {
      applyAdjustments(message.nodeId, message.adjustments);
    } else if (message.type === "cxd:clear-preview" && typeof message.nodeId === "string") {
      clearPreview(message.nodeId);
    } else if (message.type === "cxd:set-breakpoint" && (message.breakpoint === "desktop" || message.breakpoint === "mobile")) {
      document.documentElement.dataset.cxdBreakpoint = message.breakpoint;
    } else if (message.type === "cxd:request-node-map") {
      send("cxd:node-map", { nodes: nodeMap() });
    } else if (message.type === "cxd:set-comment-anchors" && Array.isArray(message.nodeIds)) {
      requestedAnchorNodeIds.clear();
      for (const nodeId of message.nodeIds) {
        if (typeof nodeId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(nodeId)) {
          requestedAnchorNodeIds.add(nodeId);
        }
      }
      anchorResizeObserver?.disconnect();
      if (typeof ResizeObserver === "function") {
        anchorResizeObserver = new ResizeObserver(scheduleAnchorGeometry);
        for (const nodeId of requestedAnchorNodeIds) {
          const element = findNode(nodeId);
          if (element) anchorResizeObserver.observe(element);
        }
      }
      scheduleAnchorGeometry();
    }
  });

  addEventListener("scroll", scheduleAnchorGeometry, true);
  addEventListener("resize", scheduleAnchorGeometry);
  if (typeof MutationObserver === "function") {
    new MutationObserver(scheduleAnchorGeometry).observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
  }

  let resizeDrag = null;
  for (const handle of handles) {
    handle.addEventListener("pointerdown", (event) => {
      if (mode !== "tweaks") return;
      const nodeId = selectionOverlay.getAttribute("data-cxd-selected");
      const element = nodeId ? findNode(nodeId) : null;
      if (!nodeId || !element) return;
      const rect = element.getBoundingClientRect();
      const translation = translations.get(nodeId) || { x: 0, y: 0 };
      resizeDrag = {
        handle: handle.getAttribute("data-cxd-handle"),
        nodeId,
        startX: event.clientX,
        startY: event.clientY,
        width: rect.width,
        height: rect.height,
        x: translation.x,
        y: translation.y,
      };
      handle.setAttribute("data-cxd-dragging", "true");
      event.preventDefault();
      event.stopPropagation();
    });
  }

  const resizeAdjustments = (event) => {
    if (!resizeDrag) return [];
    const dx = event.clientX - resizeDrag.startX;
    const dy = event.clientY - resizeDrag.startY;
    const west = resizeDrag.handle.includes("w");
    const east = resizeDrag.handle.includes("e");
    const north = resizeDrag.handle.includes("n");
    const south = resizeDrag.handle.includes("s");
    const adjustments = [];
    if (west || east) adjustments.push({ property: "width", value: Math.max(1, Math.round(resizeDrag.width + (east ? dx : -dx))) });
    if (north || south) adjustments.push({ property: "height", value: Math.max(1, Math.round(resizeDrag.height + (south ? dy : -dy))) });
    if (west) adjustments.push({ property: "x", value: Math.round(resizeDrag.x + dx) });
    if (north) adjustments.push({ property: "y", value: Math.round(resizeDrag.y + dy) });
    return adjustments;
  };

  addEventListener("pointermove", (event) => {
    if (resizeDrag) {
      const adjustments = resizeAdjustments(event);
      applyAdjustments(resizeDrag.nodeId, adjustments);
      send("cxd:resize-target", { nodeId: resizeDrag.nodeId, adjustments });
      return;
    }
    if (drag) {
      const left = Math.min(drag.x, event.clientX);
      const top = Math.min(drag.y, event.clientY);
      draw(regionOverlay, { left, top, width: Math.abs(event.clientX - drag.x), height: Math.abs(event.clientY - drag.y) });
      return;
    }
    if (mode !== "annotate" && mode !== "tweaks") return;
    const element = nodeFor(event.target);
    if (!element) { hide(hoverOverlay); send("cxd:hover-clear"); return; }
    draw(hoverOverlay, element.getBoundingClientRect());
    send("cxd:hover-target", { target: targetInfo(element) });
  }, true);

  addEventListener("click", (event) => {
    if (mode !== "annotate" && mode !== "tweaks") return;
    const element = nodeFor(event.target);
    if (!element) return;
    event.preventDefault();
    event.stopPropagation();
    selectionOverlay.setAttribute("data-cxd-selected", element.getAttribute("data-cxd-node"));
    draw(selectionOverlay, element.getBoundingClientRect());
    send("cxd:select-target", { target: targetInfo(element) });
  }, true);

  addEventListener("pointerdown", (event) => {
    if (mode !== "annotate" || event.button !== 0 || nodeFor(event.target)) return;
    drag = { x: event.clientX, y: event.clientY };
    draw(regionOverlay, { left: drag.x, top: drag.y, width: 0, height: 0 });
  }, true);
  addEventListener("pointerup", (event) => {
    if (resizeDrag) {
      const completed = resizeDrag;
      const adjustments = resizeAdjustments(event);
      resizeDrag = null;
      handles.forEach((handle) => handle.removeAttribute("data-cxd-dragging"));
      send("cxd:resize-target", { nodeId: completed.nodeId, adjustments });
      return;
    }
    if (!drag) return;
    const left = Math.min(drag.x, event.clientX);
    const top = Math.min(drag.y, event.clientY);
    const width = Math.abs(event.clientX - drag.x);
    const height = Math.abs(event.clientY - drag.y);
    drag = null;
    if (width < 12 || height < 12) { hide(regionOverlay); return; }
    send("cxd:select-region", {
      target: {
        type: "region",
        bounds: { width: Math.round(width), height: Math.round(height) },
        bbox: normalizedRect({ left, top, width, height }),
        documentRect: {
          x: (left + scrollX) / documentMetrics().width,
          y: (top + scrollY) / documentMetrics().height,
          width: width / documentMetrics().width,
          height: height / documentMetrics().height,
        },
        tokens: [],
        layout: { display: "region", position: "fixed" },
      },
    });
  }, true);

  queueMicrotask(() => {
    send("cxd:ready", { projectRevision, directionRevision, nodes: nodeMap() });
    scheduleAnchorGeometry();
  });
})();`;
