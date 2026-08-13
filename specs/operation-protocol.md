# Operation Protocol

`schemas/operation.schema.json` is normative for V1 animation operations.
`schemas/workspace-operation.schema.json` is normative for V2 web/app workspace
operations. Examples below may omit optional explanatory fields for readability,
but every persisted operation must pass its schema and include `baseRevision`.

Operation 是 Codex Design 的局部改动单位。它解决的问题是：用户只想改一个区域，模型不应该重写整页。

## 通用结构

```json
{
  "id": "op_001",
  "op": "setText",
  "target": "hero.title",
  "value": "New title",
  "reason": "User asked for a more concrete headline",
  "expectedChange": "Only the hero title text changes",
  "verification": {
    "regions": ["hero.title"],
    "viewports": ["desktop", "mobile"]
  }
}
```

## V1 Operations

### setText

```json
{
  "op": "setText",
  "target": "hero.title",
  "value": "Understand every learner before class ends"
}
```

### setStyleToken

```json
{
  "op": "setStyleToken",
  "target": "cta.primary",
  "path": "background",
  "value": "color.accent"
}
```

### setClass

```json
{
  "op": "setClass",
  "target": "pricing.card.featured",
  "value": "card card-featured"
}
```

### setTiming

```json
{
  "op": "setTiming",
  "target": "beat.evidence",
  "path": "durationMs",
  "value": 5200
}
```

## V2 Operations

V2 保留同一个 revision、verification、幂等 operation id 和 reversible diff
边界，新增以下 web/app workspace operations：

- `selectDirection`
- `setDirectionStatus`
- `addComment`
- `resolveComment`
- `adjustNode`
- `createSnapshot`
- `rollbackSnapshot`
- `requestGeneration`

`requestGeneration` 的 schema 在这里定义，但必须等 generate-request 的 visual
gate 与 target-drift gate 都通过后才能执行。

### adjustNode

```json
{
  "id": "adjust-hero-title-001",
  "op": "adjustNode",
  "target": "hero.title",
  "directionId": "direction-a",
  "value": [
    { "property": "fontSize", "value": 82 },
    { "property": "letterSpacing", "value": -3 },
    { "property": "x", "value": 24 }
  ],
  "expectedChange": "Only the selected direction hero title changes",
  "verification": {
    "regions": ["hero"],
    "viewports": ["desktop", "mobile"]
  },
  "baseRevision": 3
}
```

### addComment

```json
{
  "id": "comment-hero-001",
  "op": "addComment",
  "target": "comment-hero-001",
  "value": {
    "directionId": "direction-a",
    "target": {
      "nodeId": "hero.title",
      "bbox": { "x": 0.1, "y": 0.2, "width": 0.5, "height": 0.2 },
      "viewport": "desktop"
    },
    "text": "Delay the title until the field settles",
    "proposedAdjustments": []
  },
  "expectedChange": "Add one anchored design comment",
  "verification": { "regions": ["hero"], "viewports": ["desktop"] },
  "baseRevision": 4
}
```

`adjustNode.value` 只能使用 `workspace.schema.json` 中的属性 allowlist 和结构化
安全值。不能提交 selector、raw CSS、HTML、JavaScript 或 URL。

## 安全规则

- Operation 默认只影响 target。
- 如果 operation 会影响邻近区域，必须在 `expectedChange` 里说明。
- 每次 operation 后保存 reversible diff；视觉 Save、Approve、显式 snapshot 和
  rollback 还必须生成不可变 snapshot。
- rollback 不移动历史指针，而是创建一个恢复视觉状态的新 revision。
- 每次 operation 后至少验证 changed region。
- 如果一个需求需要修改多数节点，应升级为 `regenerate`，不要伪装成局部 patch。
