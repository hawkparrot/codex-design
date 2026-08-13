import { describe, expect, it } from "vitest";
import { classifySurface } from "../../src/classifier.js";

describe("classifySurface", () => {
  it.each([
    ["做一个四段式产品动画 demo，镜头围绕一张报告纸推进", "animation-demo"],
    ["Create a dashboard for reviewing student evidence", "web/app"],
    ["Make a six-slide board report", "deck/document"],
    ["Build a landing page with an embedded animated explainer", "hybrid"],
  ] as const)("classifies %s", (request, surface) => {
    expect(classifySurface(request).surface).toBe(surface);
  });

  it("returns the matched reason instead of an unsupported confidence score", () => {
    expect(classifySurface("做一个四段式动画演示").reason).toContain("animation");
  });

  it("returns an isolated required-contract list for every classification", () => {
    const first = classifySurface("Create a dashboard");
    first.requiredContracts.push("polluted");

    expect(classifySurface("Create a dashboard").requiredContracts).not.toContain("polluted");
  });
});
