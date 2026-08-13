import { CodexDesignError } from "./errors.js";
import {
  STYLE_BINDING_PROPERTIES,
  type DesignCxd,
  type StyleBindingProperty,
  type TokenManifest,
} from "./types.js";
import { CODEX_DESIGN_VERSION } from "./version.js";

const TOKEN_ID = /^[a-z][a-zA-Z0-9-]*(\.[a-zA-Z0-9-]+)+$/;
const SAFE_ASSET_SEGMENT = /^[A-Za-z0-9._-]+$/;
const TEMPLATE_NODE_IDS = new Set([
  "brand.mark",
  "hero.eyebrow",
  "hero.title",
  "report.sheet",
  "report.summary",
  "stage.controls",
]);
const STYLE_BINDING_PROPERTY_SET = new Set<string>(STYLE_BINDING_PROPERTIES);

const UNSAFE_CSS_VALUE =
  /[<>{};\\@\u0000-\u001f\u007f]|\/\*|\*\/|\b(?:url|expression)\s*\(|(?:https?|data|file|javascript):/i;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeJsonForScript(value: string): string {
  return value
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function cssVariable(id: string): string {
  return `--${id.replaceAll(".", "-").replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

function nodeText(design: DesignCxd, id: string): string {
  return design.nodes.find((node) => node.id === id)?.text ?? "";
}

function designNode(design: DesignCxd, id: string): DesignCxd["nodes"][number] | undefined {
  return design.nodes.find((node) => node.id === id);
}

function cssProperty(name: StyleBindingProperty): string {
  return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function nodeStyle(design: DesignCxd, id: string): string {
  const bindings = designNode(design, id)?.bindings ?? {};
  return Object.entries(bindings)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([property, token]) => {
      if (!STYLE_BINDING_PROPERTY_SET.has(property)) {
        throw new CodexDesignError(
          "schema_invalid",
          `Unsupported node binding property: ${property}`,
        );
      }
      return `${cssProperty(property as StyleBindingProperty)}: var(${cssVariable(token)})`;
    })
    .join("; ");
}

function assertSafeDesignBindings(design: DesignCxd, tokens: TokenManifest): void {
  for (const node of design.nodes) {
    for (const [property, token] of Object.entries(node.bindings ?? {})) {
      if (!STYLE_BINDING_PROPERTY_SET.has(property)) {
        throw new CodexDesignError(
          "schema_invalid",
          `Unsupported node binding property: ${property}`,
        );
      }
      if (!Object.hasOwn(tokens.values, token)) {
        throw new CodexDesignError(
          "schema_invalid",
          `Unknown node binding token: ${token}`,
        );
      }
    }
  }
}

export function assertSafeTokenValue(id: string, value: string): void {
  if (!TOKEN_ID.test(id) || UNSAFE_CSS_VALUE.test(value)) {
    throw new CodexDesignError("schema_invalid", `Unsafe token in manifest: ${id}`);
  }
}

export function assertSafeAssetOutputPath(outputPath: string): void {
  if (
    outputPath.length === 0
    || outputPath !== outputPath.trim()
    || outputPath.startsWith("/")
    || /[\\:%?#\u0000-\u001f\u007f]/.test(outputPath)
  ) {
    throw new CodexDesignError("schema_invalid", `Unsafe asset output path: ${outputPath}`);
  }
  const segments = outputPath.split("/");
  if (
    segments[0] !== "assets"
    || segments.length < 2
    || segments.some(
      (segment) => segment === "."
        || segment === ".."
        || segment.length === 0
        || !SAFE_ASSET_SEGMENT.test(segment),
    )
  ) {
    throw new CodexDesignError("schema_invalid", `Unsafe asset output path: ${outputPath}`);
  }
}

export function assertAnimationContract(design: DesignCxd): void {
  const beats = design.animation?.beats ?? [];
  if (beats.length !== 4) {
    throw new CodexDesignError("schema_invalid", "Animation renderer requires exactly four beats");
  }
  const firstBeat = beats[0];
  if (!firstBeat || firstBeat.timeMs !== 0) {
    throw new CodexDesignError("schema_invalid", "Animation renderer requires its first beat at 0ms");
  }
  const ids = new Set<string>();
  for (let index = 0; index < beats.length; index += 1) {
    const beat = beats[index];
    if (!beat) {
      throw new CodexDesignError("schema_invalid", "Animation beat is missing");
    }
    if (ids.has(beat.id)) {
      throw new CodexDesignError("schema_invalid", `Duplicate animation beat id: ${beat.id}`);
    }
    ids.add(beat.id);
    const previousBeat = beats[index - 1];
    if (previousBeat && beat.timeMs <= previousBeat.timeMs) {
      throw new CodexDesignError("schema_invalid", "Animation beat times must be strictly increasing");
    }
    if (beat.timeMs + beat.durationMs > design.animation!.durationMs) {
      throw new CodexDesignError("schema_invalid", `Animation beat exceeds duration: ${beat.id}`);
    }
  }
}

function tokenCss(tokens: TokenManifest): string {
  return Object.entries(tokens.values)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([id, entry]) => {
      assertSafeTokenValue(id, entry.value);
      return `  ${cssVariable(id)}: ${entry.value};`;
    })
    .join("\n");
}

function serializeState(design: DesignCxd): string {
  const browserState = {
    meta: {
      schemaVersion: design.meta.schemaVersion,
      project: design.meta.project,
      revision: design.meta.revision,
    },
    surface: design.surface,
    nodes: design.nodes,
    animation: design.animation,
  };
  return escapeJsonForScript(JSON.stringify(browserState));
}

export function renderAnimationTemplate(design: DesignCxd, tokens: TokenManifest): string {
  assertAnimationContract(design);
  assertSafeDesignBindings(design, tokens);
  const imageAsset = tokens.assets.find((asset) => asset.kind === "image");
  if (imageAsset) assertSafeAssetOutputPath(imageAsset.outputPath);
  const assetMarkup = imageAsset
    ? `<img class="brand-mark" src="${escapeHtml(imageAsset.outputPath)}" alt="" data-cxd-node="brand.mark">`
    : `<span class="brand-mark brand-mark--fallback" aria-hidden="true" data-cxd-node="brand.mark">CD</span>`;
  const title = escapeHtml(nodeText(design, "hero.title"));
  const eyebrow = escapeHtml(nodeText(design, "hero.eyebrow") || "CODEX DESIGN / FIELD NOTE 01");
  const summary = escapeHtml(
    nodeText(design, "report.summary") || "Signals become priorities the teacher can act on.",
  );
  const titleNode = designNode(design, "hero.title");
  const eyebrowNode = designNode(design, "hero.eyebrow");
  const reportNode = designNode(design, "report.sheet");
  const summaryNode = designNode(design, "report.summary");
  const titleClass = escapeHtml(titleNode?.className ?? "hero-title");
  const eyebrowClass = escapeHtml(eyebrowNode?.className ?? "eyebrow");
  const reportClass = escapeHtml(reportNode?.className ?? "report-sheet");
  const summaryClass = escapeHtml(summaryNode?.className ?? "report-summary");
  const titleStyle = escapeHtml(nodeStyle(design, "hero.title"));
  const eyebrowStyle = escapeHtml(nodeStyle(design, "hero.eyebrow"));
  const reportStyle = escapeHtml(nodeStyle(design, "report.sheet"));
  const summaryStyle = escapeHtml(nodeStyle(design, "report.summary"));
  const extensionNodeHooks = design.nodes
    .filter((node) => !TEMPLATE_NODE_IDS.has(node.id))
    .map(
      (node) => `<span hidden data-cxd-node="${escapeHtml(node.id)}">${escapeHtml(node.text ?? "")}</span>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="data:,">
  <title>${escapeHtml(design.meta.project)} · Codex Design</title>
  <style>
:root {
${tokenCss(tokens)}
  color-scheme: light;
  font-family: "Avenir Next", "SF Pro Display", "Helvetica Neue", sans-serif;
}
* { box-sizing: border-box; }
html, body { min-height: 100%; margin: 0; }
body {
  min-width: 320px;
  overflow-x: hidden;
  color: var(--color-text);
  background:
    radial-gradient(circle at 18% 12%, color-mix(in srgb, var(--color-accent) 12%, transparent), transparent 34%),
    var(--color-background);
}
button { font: inherit; }
.stage-shell {
  width: min(100%, 1600px);
  min-height: 100svh;
  margin: 0 auto;
  padding: clamp(20px, 3vw, var(--space-stage-padding));
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  gap: clamp(18px, 2.5vw, 34px);
}
.stage-header, .stage-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
}
.identity { display: flex; align-items: center; gap: 12px; min-width: 0; }
.brand-mark {
  width: 38px;
  height: 38px;
  border-radius: 12px;
  object-fit: cover;
  border: 1px solid color-mix(in srgb, var(--color-text) 14%, transparent);
}
.brand-mark--fallback {
  display: grid;
  place-items: center;
  color: var(--color-background);
  background: var(--color-accent);
  font-size: 11px;
  font-weight: 800;
  letter-spacing: .08em;
}
.eyebrow {
  margin: 0;
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 760;
  letter-spacing: .16em;
  text-transform: uppercase;
  overflow-wrap: anywhere;
}
.revision { color: color-mix(in srgb, var(--color-text) 58%, transparent); font-size: 12px; }
.stage {
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(220px, .72fr) minmax(440px, 1.28fr);
  align-items: center;
  gap: clamp(28px, 5vw, 88px);
}
.story-copy { align-self: center; max-width: 560px; container-type: inline-size; }
.story-copy h1 {
  margin: 0;
  max-width: 14ch;
  padding-block: .15em;
  font-size: var(--type-display);
  line-height: .94;
  letter-spacing: 0;
  text-wrap: balance;
}
.beat-copy {
  margin: 28px 0 0;
  max-width: 42ch;
  color: color-mix(in srgb, var(--color-text) 68%, transparent);
  font-size: var(--type-body);
  line-height: 1.65;
}
.report-wrap { position: relative; width: min(100%, 760px); justify-self: center; perspective: 1400px; }
.report-wrap::before {
  content: "";
  position: absolute;
  inset: 16% 5% -5%;
  border-radius: 50%;
  background: color-mix(in srgb, var(--color-text) 22%, transparent);
  filter: blur(30px);
  transform: translateY(24px) scale(.88);
}
.report-sheet {
  position: relative;
  aspect-ratio: 1.34 / 1;
  overflow: hidden;
  padding: clamp(24px, 4vw, 54px);
  border: 1px solid color-mix(in srgb, var(--color-text) 10%, transparent);
  border-radius: 8px 28px 28px 8px;
  background:
    linear-gradient(90deg, color-mix(in srgb, var(--color-text) 8%, transparent), transparent 3%),
    repeating-linear-gradient(0deg, rgba(30, 33, 31, .018) 0 1px, transparent 1px 4px),
    #fffdfa;
  transform-origin: 8% 50%;
  transition: transform 640ms cubic-bezier(.2,.8,.2,1);
}
.report-sheet--compact { padding: clamp(18px, 3vw, 38px); }
.report-topline { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; }
.report-kicker { color: var(--color-accent); font-size: 11px; font-weight: 800; letter-spacing: .12em; text-transform: uppercase; }
.report-date { color: color-mix(in srgb, var(--color-text) 44%, transparent); font-size: 11px; }
.report-title { margin: 22px 0 8px; font-family: ui-serif, Georgia, serif; font-size: 48px; line-height: 1.05; letter-spacing: 0; }
.report-summary { margin: 0; max-width: 52ch; color: color-mix(in srgb, var(--color-text) 64%, transparent); font-size: 16px; line-height: 1.55; }
.evidence-grid { margin-top: clamp(24px, 4vw, 46px); display: grid; gap: 13px; }
.evidence-row {
  display: grid;
  grid-template-columns: 84px minmax(0, 1fr) auto;
  align-items: center;
  gap: 14px;
  min-height: 46px;
  padding: 10px 12px;
  border-top: 1px solid color-mix(in srgb, var(--color-text) 11%, transparent);
  opacity: 0;
  transform: translateY(12px);
  transition: opacity 420ms ease, transform 520ms cubic-bezier(.2,.8,.2,1);
}
.evidence-label { color: color-mix(in srgb, var(--color-text) 48%, transparent); font-size: 11px; letter-spacing: .08em; text-transform: uppercase; }
.evidence-name { min-width: 0; overflow-wrap: anywhere; line-height: 1.25; font-weight: 690; }
.evidence-value { color: var(--color-accent); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.priority-stamp {
  position: absolute;
  right: clamp(18px, 3vw, 42px);
  bottom: clamp(16px, 3vw, 36px);
  padding: 10px 14px;
  border: 2px solid var(--color-accent);
  border-radius: 999px;
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 820;
  letter-spacing: .12em;
  text-transform: uppercase;
  opacity: 0;
  transform: rotate(-6deg) scale(.82);
  transition: opacity 360ms ease, transform 520ms cubic-bezier(.2,.8,.2,1);
}
body[data-step="1"] .evidence-row:nth-child(-n+1),
body[data-step="2"] .evidence-row:nth-child(-n+2),
body[data-step="3"] .evidence-row { opacity: 1; transform: translateY(0); }
body[data-step="2"] .report-sheet { transform: rotateY(-3deg) rotateX(1.5deg); }
body[data-step="3"] .report-sheet { transform: rotateY(-1deg) translateY(-4px); }
body[data-step="3"] .priority-stamp { opacity: 1; transform: rotate(-6deg) scale(1); }
.beat-status { min-width: 0; }
.beat-name { display: block; font-size: 13px; font-weight: 720; }
.beat-state { display: block; margin-top: 3px; color: color-mix(in srgb, var(--color-text) 55%, transparent); font-size: 12px; overflow-wrap: anywhere; }
.controls { display: flex; align-items: center; gap: 8px; }
.control {
  min-width: 72px;
  min-height: 38px;
  padding: 8px 13px;
  border: 1px solid color-mix(in srgb, var(--color-text) 18%, transparent);
  border-radius: 999px;
  color: var(--color-text);
  background: color-mix(in srgb, var(--color-background) 88%, white);
  cursor: pointer;
}
.control:hover, .control:focus-visible { border-color: var(--color-accent); outline: none; }
.progress { display: grid; grid-template-columns: repeat(4, 22px); gap: 5px; }
.progress span { height: 3px; border-radius: 999px; background: color-mix(in srgb, var(--color-text) 16%, transparent); }
body[data-step="0"] .progress span:nth-child(-n+1), body[data-step="1"] .progress span:nth-child(-n+2), body[data-step="2"] .progress span:nth-child(-n+3), body[data-step="3"] .progress span { background: var(--color-accent); }
@media (max-width: 760px) {
  .stage-shell { min-height: 100svh; padding: 18px; gap: 16px; }
  .stage { grid-template-columns: 1fr; align-content: center; gap: 22px; }
  .story-copy { display: grid; grid-template-columns: 1fr; gap: 10px; }
  .story-copy h1 { max-width: 14ch; font-size: 42px !important; }
  .beat-copy { display: none; }
  .report-wrap { width: min(100%, 520px); }
  .report-sheet { aspect-ratio: auto; min-height: clamp(330px, 92vw, 420px); padding: 20px; border-radius: 6px 20px 20px 6px; }
  .report-title { margin-top: 14px; font-size: 30px; }
  .evidence-grid { margin-top: 16px; gap: 4px; }
  .evidence-row { grid-template-columns: 58px minmax(0, 1fr) auto; min-height: 34px; padding: 5px 4px; gap: 7px; }
  .evidence-name { font-size: 13px; line-height: 1.15; }
  .priority-stamp { position: static; display: block; width: max-content; margin: 12px 0 0 auto; }
  .stage-footer { align-items: flex-end; }
  .beat-state, .revision, .control[data-action="pause"] { display: none; }
  .control { min-width: 62px; min-height: 36px; padding: 7px 10px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { scroll-behavior: auto !important; animation: none !important; transition-duration: .001ms !important; }
}
  </style>
</head>
<body data-step="0" data-playing="false">
  <main class="stage-shell" data-cxd-stage>
    <header class="stage-header">
      <div class="identity">${assetMarkup}<p class="${eyebrowClass}" style="${eyebrowStyle}" data-cxd-node="hero.eyebrow">${eyebrow}</p></div>
      <span class="revision">revision ${design.meta.revision}</span>
    </header>
    <section class="stage" aria-label="Animated learning report">
      <div class="story-copy">
        <h1 class="${titleClass}" style="${titleStyle}" data-cxd-node="hero.title">${title}</h1>
        <p class="beat-copy">A single report stays on stage while classroom evidence becomes a decision the teacher can use.</p>
      </div>
      <div class="report-wrap">
        <article class="${reportClass}" style="${reportStyle}" data-cxd-node="report.sheet">
          <div class="report-topline"><span class="report-kicker">Learning evidence / live</span><span class="report-date">15 JUL 2026</span></div>
          <h2 class="report-title">Signals that deserve a second look.</h2>
          <p class="${summaryClass}" style="${summaryStyle}" data-cxd-node="report.summary">${summary}</p>
          <div class="evidence-grid" aria-label="Evidence groups">
            <div class="evidence-row"><span class="evidence-label">Pattern 01</span><span class="evidence-name">Concept transfer after guided practice</span><span class="evidence-value">7 learners</span></div>
            <div class="evidence-row"><span class="evidence-label">Pattern 02</span><span class="evidence-name">Repeated hesitation before independent work</span><span class="evidence-value">4 learners</span></div>
            <div class="evidence-row"><span class="evidence-label">Priority</span><span class="evidence-name">Small-group intervention before next lesson</span><span class="evidence-value">Tomorrow</span></div>
          </div>
          <span class="priority-stamp">Teacher priority</span>
        </article>
      </div>
    </section>
    <footer class="stage-footer">
      <div class="beat-status" aria-live="polite"><strong class="beat-name">Poster</strong><span class="beat-state">blank report waits on the desk</span></div>
      <div class="controls" data-cxd-node="stage.controls">
        <div class="progress" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
        <button class="control" data-action="replay" type="button">Replay</button>
        <button class="control" data-action="pause" type="button">Pause</button>
      </div>
    </footer>
  </main>
  <div hidden aria-hidden="true" data-cxd-extension-nodes>${extensionNodeHooks}</div>
  <script id="cxd-state" type="application/json">${serializeState(design)}</script>
  <script>
(() => {
  const state = JSON.parse(document.getElementById("cxd-state").textContent);
  const timers = new Set();
  let currentStep = 0;
  const clampStep = (index) => {
    const numeric = Math.trunc(Number(index));
    return Math.max(0, Math.min(state.animation.beats.length - 1, Number.isFinite(numeric) ? numeric : 0));
  };
  const clearTimers = () => { for (const timer of timers) clearTimeout(timer); timers.clear(); };
  const updateBeatCopy = () => {
    const beat = state.animation.beats[currentStep];
    document.querySelector(".beat-name").textContent = beat.label;
    document.querySelector(".beat-state").textContent = beat.state;
  };
  window.pauseDemo = () => { clearTimers(); document.body.dataset.playing = "false"; return currentStep; };
  window.setDemoStep = (index) => {
    window.pauseDemo();
    currentStep = clampStep(index);
    document.body.dataset.step = String(currentStep);
    updateBeatCopy();
    return currentStep;
  };
  window.playDemo = () => {
    window.pauseDemo();
    document.body.dataset.playing = "true";
    const base = state.animation.beats[currentStep].timeMs;
    state.animation.beats.slice(currentStep).forEach((beat, offset) => {
      const targetIndex = currentStep + offset;
      const timer = setTimeout(() => {
        currentStep = targetIndex;
        document.body.dataset.step = String(clampStep(currentStep));
        updateBeatCopy();
        if (currentStep === state.animation.beats.length - 1) document.body.dataset.playing = "false";
      }, Math.max(0, beat.timeMs - base));
      timers.add(timer);
    });
    return currentStep;
  };
  window.replayDemo = () => { window.setDemoStep(0); return window.playDemo(); };
  const findNode = (target) => document.querySelector('[data-cxd-node="' + CSS.escape(target) + '"]');
  const previewResult = () => ({ ok: true, revision: state.meta.revision, persisted: false });
  const styleProperty = {
    color: "color",
    backgroundColor: "background-color",
    fontSize: "font-size"
  };
  window.CodexDesign = {
    state,
    applyOperation(op) {
      if (!op || !["setText", "setClass", "setStyleToken", "setTiming"].includes(op.op)) {
        return { ok: false, error: "unsupported_operation" };
      }
      const node = findNode(op.target);
      if (op.op === "setTiming") {
        const beat = state.animation.beats.find((entry) => entry.id === op.target);
        if (!beat) return { ok: false, error: "unknown_target" };
        beat[op.path] = op.value;
        return previewResult();
      }
      const stateNode = state.nodes.find((entry) => entry.id === op.target);
      if (!node || !stateNode) return { ok: false, error: "unknown_target" };
      if (op.op === "setText") {
        const value = String(op.value);
        node.textContent = value;
        stateNode.text = value;
        return previewResult();
      }
      if (op.op === "setClass") {
        const value = String(op.value);
        node.className = value;
        stateNode.className = value;
        return previewResult();
      }
      const property = Object.hasOwn(styleProperty, op.path) ? styleProperty[op.path] : undefined;
      if (!property) return { ok: false, error: "unsupported_style_property" };
      const value = String(op.value);
      node.style.setProperty(property, 'var(--' + value.replaceAll('.', '-') + ')');
      stateNode.bindings = { ...stateNode.bindings, [op.path]: value };
      return previewResult();
    }
  };
  document.querySelector('[data-action="replay"]').addEventListener("click", window.replayDemo);
  document.querySelector('[data-action="pause"]').addEventListener("click", window.pauseDemo);
  window.setDemoStep(0);
})();
  </script>
</body>
</html>
`;
}
