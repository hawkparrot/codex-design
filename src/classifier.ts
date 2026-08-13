import type { Surface } from "./types.js";

export interface ClassificationResult {
  surface: Surface;
  reason: string;
  requiredContracts: string[];
}

const ANIMATION = /\b(animation|animated|demo|explainer|onboarding|motion|beat|timeline)\b|动画|演示|动效|节奏|镜头/i;
const DECK = /\b(deck|slide|slides|report|document|presentation|ppt)\b|幻灯片|汇报|报告|文档/i;
const WEB = /\b(landing|page|dashboard|editor|tool|app|website|web)\b|网页|页面|仪表盘|编辑器|工具|应用/i;

const CONTRACTS: Record<Surface, string[]> = {
  "animation-demo": ["stage", "beats", "motion_spine", "qa_hooks"],
  "web/app": ["primary_subject", "zone_model", "interaction_states", "responsive_rule"],
  "deck/document": ["page_rhythm", "density", "export_size", "text_fit"],
  hybrid: ["web_shell", "animation_stage", "separate_responsive_rules"],
};

export function classifySurface(request: string): ClassificationResult {
  const hasAnimation = ANIMATION.test(request);
  const hasDeck = DECK.test(request);
  const hasWeb = WEB.test(request);

  let surface: Surface;
  if (hasAnimation && hasWeb) surface = "hybrid";
  else if (hasAnimation) surface = "animation-demo";
  else if (hasDeck) surface = "deck/document";
  else surface = "web/app";

  return {
    surface,
    reason: `Matched ${surface} contract${hasAnimation ? " from animation terms" : " from request terms"}`,
    requiredContracts: [...CONTRACTS[surface]],
  };
}
