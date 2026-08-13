#!/usr/bin/env python3
"""Surface-aware source lint owned by the Codex Design workflow."""

import argparse
import json
import re
from html import unescape
from pathlib import Path


TEXT_EXTS = {".html", ".htm", ".css", ".js", ".jsx", ".ts", ".tsx", ".md"}

RULES = [
    {
        "code": "tailwind_indigo_default",
        "severity": "P0",
        "pattern": re.compile(r"#(?:6366f1|4f46e5|4338ca|3730a3|8b5cf6|7c3aed|a855f7)|(?:bg|text|from|to|border)-(?:indigo|violet|purple)-(?:500|600|700)", re.I),
        "message": "Default indigo/purple accent is a common AI-generated UI tell.",
        "fix": "Use the product accent or a restrained neutral palette with one deliberate accent.",
    },
    {
        "code": "purple_trust_gradient",
        "severity": "P0",
        "pattern": re.compile(r"linear-gradient\([^)]{0,180}(?:#6d28d9|#ec4899|#8b5cf6|#3b82f6|purple|violet|indigo)[^)]{0,180}(?:#ec4899|#06b6d4|#3b82f6|pink|cyan|blue)[^)]*\)", re.I | re.S),
        "message": "Purple/blue/pink two-stop gradient appears to be the default AI SaaS hero pattern.",
        "fix": "Replace with a neutral surface, product-specific media, or one controlled accent.",
    },
    {
        "code": "emoji_as_icon",
        "severity": "P0",
        "scope": "visible_text",
        "pattern": re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF]"),
        "message": "Emoji is being used as visual UI material.",
        "fix": "Replace emoji with real icons, labels, or remove them.",
    },
    {
        "code": "ai_hype_copy",
        "severity": "P0",
        "scope": "visible_text",
        "pattern": re.compile(r"\b(transform|unlock|elevate|supercharge|revolutionize|next-generation|game-changing|seamless(?:ly)?)\b", re.I),
        "message": "Generic AI-product hype copy detected.",
        "fix": "Replace with a concrete user outcome, named mechanism, or checkable claim.",
    },
    {
        "code": "filler_copy",
        "severity": "P0",
        "scope": "visible_text",
        "pattern": re.compile(r"\b(feature\s+(one|two|three|1|2|3)|lorem ipsum|placeholder text|sample content)\b", re.I),
        "message": "Filler copy detected.",
        "fix": "Write product-specific copy or use an explicitly labelled placeholder.",
    },
    {
        "code": "process_narration_copy",
        "severity": "P0",
        "scope": "visible_text",
        "pattern": re.compile(r"(?:这版|这次|本页面|这个页面|按.{0,16}概念图|宏观骨架|产出思路|实现思路|复述.{0,16}意图|用户要求|as requested|this version|this page)", re.I | re.S),
        "message": "Visible UI copy appears to narrate the brief, implementation, or agent intent.",
        "fix": "Replace it with domain content, state, navigation, or evidence.",
    },
    {
        "code": "accent_border_card",
        "severity": "P0",
        "pattern": re.compile(r"\.[a-z0-9_-]*card[a-z0-9_-]*[^{]{0,80}\{[^}]{0,240}(?:border-(?:left|top)(?:-[^:;{]+)?\s*:\s*(?:[4-9]px|[1-9]\d+px)|border-l-\d|border-t-\d)", re.I | re.S),
        "message": "Colored side/top accent border card pattern detected.",
        "fix": "Use a consistent border system and remove decorative accent stripes.",
    },
    {
        "code": "clipped_cta_pattern",
        "severity": "P0",
        "pattern": re.compile(r"(white-space\s*:\s*nowrap[^}]{0,160}overflow\s*:\s*hidden|overflow\s*:\s*hidden[^}]{0,160}white-space\s*:\s*nowrap)", re.I | re.S),
        "message": "Nowrap plus hidden overflow can clip button/control text.",
        "fix": "Let the control size to content or intentionally truncate with accessible text.",
    },
    {
        "code": "fixed_mobile_width",
        "severity": "P0",
        "pattern": re.compile(r"@media\s*\([^)]*max-width[^)]*\)\s*{[^}]{0,500}width\s*:\s*(?:[5-9]\d{2,}|1\d{3,})px", re.I | re.S),
        "message": "A fixed large width appears inside a mobile media query.",
        "fix": "Use width: 100%, max-width, and responsive grid collapse.",
    },
    {
        "code": "default_font_stack",
        "severity": "P1",
        "pattern": re.compile(r"\b(Inter|Roboto|Arial|Open Sans|Lato|system-ui)\b", re.I),
        "message": "Default font stack detected.",
        "fix": "Choose a deliberate family and role-based type scale.",
    },
    {
        "code": "effect_overuse",
        "severity": "P1",
        "pattern": re.compile(r"shadow-(?:lg|xl|2xl)|box-shadow\s*:[^;]*(?:rgba|#[0-9a-f]{3,8})|backdrop-blur|glassmorphism|background-clip\s*:\s*text", re.I),
        "message": "Heavy shadow/glass/gradient text effect detected.",
        "fix": "Prefer borders, spacing, and one signature visual effect.",
    },
    {
        "code": "placeholder_image",
        "severity": "P1",
        "pattern": re.compile(r"(images\.unsplash\.com|placehold\.co|via\.placeholder\.com|picsum\.photos|loremflickr\.com)", re.I),
        "message": "Placeholder or stock-like external image source detected.",
        "fix": "Use local project assets or generated assets with a clear role.",
    },
    {
        "code": "default_three_column_dashboard",
        "severity": "P1",
        "pattern": re.compile(r"(grid-template-columns\s*:\s*(?:minmax\([^;]+?\)|[^;]){0,140}(?:\bfr\b|px)[^;]{0,140}(?:\bfr\b|px)[^;]{0,140}(?:\bfr\b|px)[^;]*;(?=[\s\S]{0,1200}\b(?:side-rail|right-rail|aside|metrics|filters?)\b)|\b(?:left-panel|copy-panel)\b[\s\S]{0,600}\b(?:center-panel|main-panel|map-wrap|canvas)\b[\s\S]{0,600}\b(?:side-rail|right-rail|aside)\b)", re.I),
        "message": "Default three-column command-center composition detected.",
        "fix": "Make one focal object dominate and demote supporting columns.",
    },
    {
        "code": "viewport_scaled_type",
        "severity": "P1",
        "pattern": re.compile(r"font-size\s*:\s*(?:clamp\([^;]*vw[^;]*\)|calc\([^;]*vw[^;]*\)|[^;]*vw[^;]*);", re.I),
        "message": "Font size scales directly with viewport width.",
        "fix": "Use a role-based type scale and breakpoint changes.",
    },
    {
        "code": "negative_letter_spacing",
        "severity": "P1",
        "pattern": re.compile(r"letter-spacing\s*:\s*-\s*(?:0?\.\d+|\d)", re.I),
        "message": "Negative letter spacing detected.",
        "fix": "Keep tracking at zero unless a structural reference requires tighter type.",
    },
    {
        "code": "transition_all_motion",
        "severity": "P1",
        "pattern": re.compile(r"transition\s*:\s*all\b", re.I),
        "message": "transition: all creates uncontrolled motion.",
        "fix": "Animate named properties only.",
    },
    {
        "code": "fixed_presentation_stage_height",
        "severity": "P1",
        "pattern": re.compile(r"\.(?:stage|stage-grid|demo|presentation|canvas|scene|screen)[^{]{0,80}{[^}]{0,320}min-height\s*:\s*(?:[7-9]\d{2}|1\d{3,})px", re.I | re.S),
        "message": "Large fixed stage-like min-height detected.",
        "fix": "Use responsive stage constraints and prove desktop/mobile framing.",
    },
]


def iter_files(target: Path):
    if target.is_file():
        if target.suffix.lower() in TEXT_EXTS:
            yield target
        return
    for path in target.rglob("*"):
        if path.is_file() and path.suffix.lower() in TEXT_EXTS:
            if any(part in {"node_modules", ".git", "dist", "build"} for part in path.parts):
                continue
            yield path


def line_for(text: str, index: int) -> int:
    return text.count("\n", 0, index) + 1


def visible_text_items(text: str, suffix: str):
    if suffix.lower() == ".md":
        for line_no, line in enumerate(text.splitlines(), start=1):
            if line.strip():
                yield line_no, line.strip()
        return
    if suffix.lower() not in {".html", ".htm"}:
        return
    cleaned = re.sub(r"<(script|style|svg|head)\b[\s\S]*?</\1>", "", text, flags=re.I)
    for match in re.finditer(r">([^<>]+)<", cleaned):
        value = re.sub(r"\s+", " ", unescape(match.group(1)).strip())
        if value:
            yield line_for(cleaned, match.start(1)), value


def issue(rule, path: Path, root: Path, line: int, sample: str = ""):
    result = {
        "severity": rule["severity"],
        "code": rule["code"],
        "file": str(path.relative_to(root) if path != root else path),
        "line": line,
        "message": rule["message"],
        "fix": rule["fix"],
    }
    if sample:
        result["sample"] = sample[:140].replace("\n", " ")
    return result


def lint_file(path: Path, root: Path, surface: str):
    text = path.read_text(encoding="utf-8", errors="replace")
    issues = []
    for rule in RULES:
        if rule.get("scope") == "visible_text":
            for line_no, visible in visible_text_items(text, path.suffix):
                match = rule["pattern"].search(visible)
                if match:
                    issues.append(issue(rule, path, root, line_no, match.group(0)))
                    break
        else:
            match = rule["pattern"].search(text)
            if match:
                issues.append(issue(rule, path, root, line_for(text, match.start()), match.group(0)))

    card_classes = sorted(set(re.findall(r"\.([a-z0-9_-]*card)\b", text, re.I)))
    if len(card_classes) >= 5:
        issues.append({
            "severity": "P1",
            "code": "card_pile_ui",
            "file": str(path.relative_to(root) if path != root else path),
            "line": 1,
            "message": f"{len(card_classes)} distinct card-style classes detected.",
            "fix": "Make one focal artifact dominate and demote repeated cards.",
            "sample": ", ".join(card_classes[:8]),
        })

    if path.suffix.lower() in {".html", ".htm"}:
        if not re.search(r"<link[^>]+rel=[\"'][^\"']*icon", text, re.I):
            issues.append({
                "severity": "P1",
                "code": "standalone_html_missing_favicon",
                "file": str(path.relative_to(root) if path != root else path),
                "line": 1,
                "message": "Standalone HTML lacks a favicon link.",
                "fix": "Add an inline or bundled favicon for clean browser QA.",
            })
        if surface == "animation-demo" and not re.search(r"aspect-ratio\s*:", text, re.I):
            issues.append({
                "severity": "P1",
                "code": "animation_demo_missing_stage_contract",
                "file": str(path.relative_to(root) if path != root else path),
                "line": 1,
                "message": "Animation HTML lacks an explicit stage aspect-ratio contract.",
                "fix": "Define a responsive stage frame.",
            })
        if surface == "animation-demo" and not re.search(r"(window\.(?:setDemoStep|setDemoBeat|pauseDemo|playDemo)|data-(?:step|beat)=|aria-label=[\"'][^\"']*(?:分镜|时间轴|timeline))", text, re.I):
            issues.append({
                "severity": "P1",
                "code": "animation_demo_missing_timeline_hooks",
                "file": str(path.relative_to(root) if path != root else path),
                "line": 1,
                "message": "Animation HTML lacks deterministic beat or playback hooks.",
                "fix": "Expose step, beat, pause, or play hooks for visual QA.",
            })
        if surface == "animation-demo" and not re.search(r"(@keyframes\b|animation(?:-[a-z-]+)?\s*:|requestAnimationFrame|animateMotion|setTimeout|setInterval)", text, re.I):
            issues.append({
                "severity": "P1",
                "code": "animation_demo_without_motion_system",
                "file": str(path.relative_to(root) if path != root else path),
                "line": 1,
                "message": "Animation HTML does not show a clear motion system.",
                "fix": "Define timeline-driven motion or runtime state changes.",
            })

    raw_hex = re.findall(r"#[0-9a-fA-F]{3,8}\b", text)
    if len(set(raw_hex)) > 12:
        issues.append({
            "severity": "P1",
            "code": "too_many_raw_hex",
            "file": str(path.relative_to(root) if path != root else path),
            "line": 1,
            "message": f"{len(set(raw_hex))} distinct raw hex colors detected.",
            "fix": "Collapse colors into a smaller deliberate palette.",
            "sample": ", ".join(sorted(set(raw_hex))[:8]),
        })
    has_animation = re.search(r"(@keyframes\b|animation(?:-[a-z-]+)?\s*:)", text, re.I)
    if has_animation and not re.search(r"prefers-reduced-motion", text, re.I):
        issues.append({
            "severity": "P1",
            "code": "motion_without_reduced_fallback",
            "file": str(path.relative_to(root) if path != root else path),
            "line": line_for(text, has_animation.start()),
            "message": "Animation is defined without a reduced-motion fallback.",
            "fix": "Add a prefers-reduced-motion fallback.",
        })
    return issues


def parse_args():
    parser = argparse.ArgumentParser(prog="design_lint.py")
    parser.add_argument("--surface", required=True, choices=["web/app", "animation-demo"])
    parser.add_argument("target")
    return parser.parse_args()


def main():
    args = parse_args()
    target = Path(args.target).resolve()
    if not target.exists():
        print(json.dumps({"status": "error", "surface": args.surface, "issues": [{"message": "target not found", "target": str(target)}]}, indent=2))
        return 2
    root = target if target.is_dir() else target.parent
    issues = []
    for path in iter_files(target):
        issues.extend(lint_file(path, root, args.surface))
    status = "fail" if any(item["severity"] == "P0" for item in issues) else ("warn" if issues else "pass")
    print(json.dumps({"status": status, "surface": args.surface, "issue_count": len(issues), "issues": issues}, indent=2))
    return 1 if status == "fail" else 0


if __name__ == "__main__":
    raise SystemExit(main())
