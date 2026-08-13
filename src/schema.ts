import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AnySchemaObject, ErrorObject, ValidateFunction } from "ajv";
import { CodexDesignError } from "./errors.js";
import {
  WEB_DESIGN_GATE_REGIONS,
  WEB_DESIGN_GATE_SCREENSHOTS,
  WEB_DESIGN_GATE_STATES_OR_BEATS,
  type DesignCxd,
  type DesignGate,
  type Operation,
  type VerificationReport,
} from "./types.js";
import { validateWorkspace } from "./workspace-schema.js";
import { normalizeWorkspaceForRead } from "./workspace-migration.js";
import { CODEX_DESIGN_VERSION } from "./version.js";

function loadSchema(filename: string): AnySchemaObject {
  const schema = JSON.parse(
    readFileSync(new URL(`../schemas/${filename}`, import.meta.url), "utf8"),
  ) as AnySchemaObject;
  assertProtocolSchemaVersion(schema, filename);
  return schema;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertProtocolSchemaVersion(schema: unknown, filename: string): void {
  const schemaRecord = isRecord(schema) ? schema : {};
  const properties = isRecord(schemaRecord.properties) ? schemaRecord.properties : {};
  const meta = isRecord(properties.meta) ? properties.meta : {};
  const metaProperties = isRecord(meta.properties) ? meta.properties : {};
  const rootVersion = isRecord(properties.schemaVersion) ? properties.schemaVersion.const : undefined;
  const snakeRootVersion = isRecord(properties.schema_version) ? properties.schema_version.const : undefined;
  const metaVersion = isRecord(metaProperties.schemaVersion) ? metaProperties.schemaVersion.const : undefined;
  const comment = typeof schemaRecord.$comment === "string" ? schemaRecord.$comment : "";
  const metadataVersion = /^codex-design-version:(.+)$/.exec(comment)?.[1];
  const declaredVersions = [metadataVersion, rootVersion, snakeRootVersion, metaVersion].filter(
    (value): value is string => typeof value === "string",
  );

  if (metadataVersion === undefined || declaredVersions.some((version) => version !== CODEX_DESIGN_VERSION)) {
    throw new CodexDesignError(
      "schema_invalid",
      `${filename} declares protocol version ${declaredVersions.join(", ") || "missing"}; expected ${CODEX_DESIGN_VERSION}`,
      { declaredVersions, expectedVersion: CODEX_DESIGN_VERSION },
    );
  }
}

const designSchema = loadSchema("design-cxd.schema.json");
const workspaceSchema = loadSchema("workspace.schema.json");
const operationSchema = loadSchema("operation.schema.json");
const reportSchema = loadSchema("verification-report.schema.json");
const designGateSchema = loadSchema("design-gate.schema.json");
const ajv = new Ajv2020({ allErrors: true, strict: true });
ajv.addSchema(workspaceSchema);
const designValidator = ajv.compile(designSchema) as ValidateFunction<DesignCxd>;
const operationValidator = ajv.compile(operationSchema) as ValidateFunction<Operation>;
const reportValidator = ajv.compile(reportSchema) as ValidateFunction<VerificationReport>;
const designGateValidator = ajv.compile(designGateSchema) as ValidateFunction<DesignGate>;

function formatErrors(errors: ErrorObject[] | null | undefined): string {
  return (errors ?? [])
    .map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`)
    .join("; ");
}

function assertSchema<T>(validator: ValidateFunction<T>, input: unknown, label: string): T {
  if (!validator(input)) {
    throw new CodexDesignError(
      "schema_invalid",
      `${label} failed schema validation: ${formatErrors(validator.errors)}`,
      validator.errors,
    );
  }
  return input;
}

export function validateDesign(input: unknown): DesignCxd {
  const design = assertSchema(designValidator, input, "design.cxd.json");
  if (design.surface !== "web/app") return design;
  const normalized = normalizeWorkspaceForRead(design.workspace, design.meta.revision);
  validateWorkspace(normalized.workspace);
  return { ...design, workspace: normalized.workspace };
}

export function validateOperation(
  input: unknown,
  options: { persistent: boolean } = { persistent: false },
): Operation {
  const operation = assertSchema(operationValidator, input, "operation");
  if (options.persistent && operation.baseRevision === undefined) {
    throw new CodexDesignError(
      "base_revision_required",
      "Persistent operations require baseRevision",
    );
  }
  return operation;
}

export function validateVerificationReport(input: unknown): VerificationReport {
  return assertSchema(reportValidator, input, "verification report");
}

function arraysEqual<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertCurrentWebEvidence(
  states: readonly string[],
  regions: readonly string[],
  screenshots: readonly string[],
  label: string,
): void {
  if (
    !arraysEqual(states, WEB_DESIGN_GATE_STATES_OR_BEATS)
    || !arraysEqual(regions, WEB_DESIGN_GATE_REGIONS)
    || !arraysEqual(screenshots, WEB_DESIGN_GATE_SCREENSHOTS)
  ) {
    throw new CodexDesignError(
      "schema_invalid",
      `${label} must write the exact current 20-state/22-screenshot web evidence contract`,
    );
  }
}

export function validateCurrentVerificationReport(input: unknown): VerificationReport {
  const report = validateVerificationReport(input);
  if (report.surface === "web/app" && report.status === "pass") {
    assertCurrentWebEvidence(
      report.evidence.statesOrBeats,
      report.evidence.regions,
      report.evidence.screenshots,
      "verification report",
    );
  }
  return report;
}

export function validateDesignGate(input: unknown): DesignGate {
  return assertSchema(designGateValidator, input, "design gate");
}

export function validateCurrentDesignGate(input: unknown): DesignGate {
  const gate = validateDesignGate(input);
  if (arraysEqual(gate.evidence.regions, WEB_DESIGN_GATE_REGIONS)) {
    assertCurrentWebEvidence(
      gate.evidence.states_or_beats,
      gate.evidence.regions,
      gate.evidence.screenshots,
      "design gate",
    );
  }
  return gate;
}
