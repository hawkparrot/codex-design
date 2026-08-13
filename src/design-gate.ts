import { randomUUID } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { CodexDesignError } from "./errors.js";
import { canonicalHash, readJson, sha256, writeJsonAtomic } from "./fs.js";
import {
  acquireProjectOperationLock,
  assertProjectReady,
  clonePublicationObject,
  compareAndSwapPublicationPointer,
  getProjectPaths,
  readVerificationIntentRecord,
  resolveProjectPublication,
  type ProjectPaths,
  validatePublicationObject,
  writePublicationManifest,
} from "./project.js";
import {
  validateCurrentDesignGate,
  validateDesign,
  validateDesignGate,
  validateVerificationReport,
} from "./schema.js";
import type { DesignCxd, DesignGate, DesignGateVerdictInput, VerificationReport } from "./types.js";
import { CODEX_DESIGN_VERSION } from "./version.js";

export interface DesignGatePublicationResult {
  projectDir: string;
  gate: DesignGate;
}

function verificationError(message: string, details?: unknown): CodexDesignError {
  return new CodexDesignError("verification_failed", message, details);
}

function schemaError(message: string, details?: unknown): CodexDesignError {
  return new CodexDesignError("schema_invalid", message, details);
}

function arraysEqual<T>(left: T[], right: T[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function verdictMatchesReport(
  verdict: DesignGateVerdictInput | DesignGate,
  report: VerificationReport,
): boolean {
  return (
    report.status === "pass"
    && verdict.status === "pass"
    && verdict.next_action === "export"
    && report.nextAction === "export"
    && arraysEqual(verdict.blocking, [])
    && arraysEqual(report.blocking, [])
    && verdict.evidence.artifact === report.evidence.artifact
    && arraysEqual(verdict.evidence.viewports, report.evidence.viewports)
    && arraysEqual(verdict.evidence.states_or_beats, report.evidence.statesOrBeats)
    && arraysEqual(verdict.evidence.regions, report.evidence.regions)
    && arraysEqual(verdict.evidence.screenshots, report.evidence.screenshots)
    && verdict.evidence.console === report.evidence.console
    && verdict.evidence.lint === report.evidence.lint
    && verdict.evidence.reference_role === report.evidence.referenceRole
  );
}

async function readFileHash(pathname: string): Promise<string> {
  return sha256(await readFile(pathname));
}

function currentArtifactPath(paths: ProjectPaths, design: DesignCxd): string {
  if (design.surface !== "web/app") return paths.canvas;
  const direction = design.workspace.directions.find(
    ({ id }) => id === design.workspace.selectedDirectionId,
  );
  if (!direction) throw schemaError("Selected web direction is missing");
  return path.join(paths.root, ...direction.artifactPath.split("/"));
}

export async function computeEvidenceDigest(
  paths: ProjectPaths,
  screenshots: string[],
): Promise<string> {
  const entries: Array<{ path: string; hash: string }> = [];
  for (const relative of screenshots) {
    const absolute = path.join(paths.root, ...relative.split("/"));
    entries.push({ path: relative, hash: await readFileHash(absolute) });
  }
  return canonicalHash(entries);
}

async function readDesignGate(pathname: string): Promise<DesignGate> {
  let stats;
  try {
    stats = await lstat(pathname);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
    throw schemaError(`Missing design gate: ${pathname}`, error);
  }
  if (!stats.isFile()) {
    throw schemaError(`Design gate is not a regular file: ${pathname}`);
  }
  try {
    return validateDesignGate(await readJson(pathname));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw schemaError(`Design gate is not valid JSON: ${pathname}`, error);
    }
    throw error;
  }
}

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

async function assertGateBindings(
  paths: ProjectPaths,
  gate: DesignGate,
  design: DesignCxd,
  report: VerificationReport,
): Promise<void> {
  if (design.verification.status !== "pass") {
    throw verificationError(
      `Design verification status must be pass, got ${design.verification.status}`,
    );
  }

  if (!verdictMatchesReport(gate, report)) {
    throw verificationError(
      "Design gate evidence or status does not match the current verification report",
      { gateEvidence: gate.evidence, reportEvidence: report.evidence },
    );
  }

  if (gate.project_revision !== design.meta.revision) {
    throw verificationError(
      `Gate revision ${gate.project_revision} does not match design revision ${design.meta.revision}`,
    );
  }

  if (report.projectRevision !== design.meta.revision) {
    throw verificationError(
      `Report revision ${report.projectRevision} does not match design revision ${design.meta.revision}`,
    );
  }

  if (report.evidence.referenceRole !== design.contract.referenceRole) {
    throw verificationError(
      `Report reference role ${report.evidence.referenceRole} does not match design contract ${design.contract.referenceRole}`,
    );
  }

  if (design.surface === "web/app") {
    const direction = design.workspace.directions.find(
      ({ id }) => id === design.workspace.selectedDirectionId,
    );
    if (!direction) throw verificationError("Selected web direction is missing");
    const intent = (await readVerificationIntentRecord(paths, design.meta.revision))?.intent;
    if (
      intent === undefined
      || intent.project !== design.meta.project
      || intent.projectRevision !== design.meta.revision
      || intent.directionId !== direction.id
      || intent.directionRevision !== direction.revision
      || intent.sourceHash !== direction.sourceHash
      || intent.artifactHash !== direction.artifactHash
      || report.status !== "pass"
      || report.projectRevision !== intent.projectRevision
      || report.artifactHash !== intent.artifactHash
    ) {
      throw verificationError(
        "Design gate requires the current verification intent, direction, hashes, and passing report",
      );
    }
  }

  const artifactHash = await readFileHash(currentArtifactPath(paths, design));
  if (gate.artifact_hash !== artifactHash) {
    throw verificationError(
      `Gate artifact hash ${gate.artifact_hash} does not match current artifact ${artifactHash}`,
    );
  }
  if (report.artifactHash !== artifactHash) {
    throw verificationError(
      `Report artifact hash ${report.artifactHash} does not match current artifact ${artifactHash}`,
    );
  }

  const reportHash = await readFileHash(paths.report);
  if (gate.report_hash !== reportHash) {
    throw verificationError(
      `Gate report hash ${gate.report_hash} does not match current report ${reportHash}`,
    );
  }

  const evidenceDigest = await computeEvidenceDigest(paths, gate.evidence.screenshots);
  if (gate.evidence_digest !== evidenceDigest) {
    throw verificationError(
      `Gate evidence digest ${gate.evidence_digest} does not match current evidence ${evidenceDigest}`,
    );
  }
}

export async function publishDesignGate(
  projectDir: string,
  verdictInput: unknown,
): Promise<DesignGatePublicationResult> {
  const verdict = validateDesignGateVerdictInput(verdictInput);
  const owner = `publishDesignGate-${process.pid}-${randomUUID()}`;
  const lock = await acquireProjectOperationLock(projectDir, owner);
  let newObjectDir: string | undefined;

  try {
    const beforePaths = await assertProjectReady(projectDir);
    const publication = await resolveProjectPublication(projectDir);
    const design = validateDesign(await readJson(beforePaths.design));
    const report = validateVerificationReport(await readJson(beforePaths.report));

    if (!verdictMatchesReport(verdict, report)) {
      throw verificationError(
        "Design gate verdict does not match the verification report evidence or status",
        {
          verdictStatus: verdict.status,
          reportStatus: report.status,
          verdictEvidence: verdict.evidence,
          reportEvidence: report.evidence,
        },
      );
    }

    if (design.meta.revision !== report.projectRevision) {
      throw verificationError(
        `Design revision ${design.meta.revision} does not match report revision ${report.projectRevision}`,
      );
    }

    const artifactHash = await readFileHash(currentArtifactPath(beforePaths, design));
    if (artifactHash !== report.artifactHash) {
      throw verificationError(
        `Artifact hash ${artifactHash} does not match report artifact hash ${report.artifactHash}`,
      );
    }

    const reportHash = await readFileHash(beforePaths.report);

    const clone = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    newObjectDir = clone.objectDir;
    const stagingPaths = getProjectPaths(clone.objectDir);

    const evidenceDigest = await computeEvidenceDigest(stagingPaths, verdict.evidence.screenshots);

    const gate: DesignGate = {
      schema_version: CODEX_DESIGN_VERSION,
      project_revision: design.meta.revision,
      artifact_hash: artifactHash,
      report_hash: reportHash,
      evidence_digest: evidenceDigest,
      status: "pass",
      blocking: [],
      warnings: verdict.warnings,
      evidence: verdict.evidence,
      next_action: "export",
    };
    validateCurrentDesignGate(gate);

    await writeDesignGate(stagingPaths.designGate, gate);
    design.verification.status = "pass";
    await writeDesignGateState(stagingPaths.design, design);
    await assertGateBindings(stagingPaths, gate, design, report);

    await writePublicationManifest(clone.objectDir, publication.project, clone.publicationId);
    await validatePublicationObject(clone.objectDir, publication.project);
    await compareAndSwapPublicationPointer(
      projectDir,
      publication.target,
      clone.objectDir,
      lock,
    );

    return { projectDir, gate };
  } catch (error) {
    if (newObjectDir) {
      await rm(newObjectDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

export async function assertDesignGateReady(projectDir: string): Promise<ProjectPaths> {
  const paths = await assertProjectReady(projectDir);
  const gate = await readDesignGate(paths.designGate);
  const design = validateDesign(await readJson(paths.design));
  const report = validateVerificationReport(await readJson(paths.report));

  await assertGateBindings(paths, gate, design, report);

  return paths;
}

export async function isDesignGateCurrent(paths: ProjectPaths): Promise<boolean> {
  try {
    const gate = await readDesignGate(paths.designGate);
    const design = validateDesign(await readJson(paths.design));
    const report = validateVerificationReport(await readJson(paths.report));
    await assertGateBindings(paths, gate, design, report);
    return true;
  } catch (error) {
    if (
      error instanceof CodexDesignError
      && (error.code === "schema_invalid" || error.code === "verification_failed")
    ) {
      return false;
    }
    if (error instanceof SyntaxError || isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

async function writeDesignGate(pathname: string, gate: DesignGate): Promise<void> {
  await writeJsonAtomic(pathname, gate);
}

async function writeDesignGateState(pathname: string, design: ReturnType<typeof validateDesign>): Promise<void> {
  await writeJsonAtomic(pathname, design);
}

function validateDesignGateVerdictInput(input: unknown): DesignGateVerdictInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw schemaError("Design gate verdict must be an object");
  }
  const candidate = input as Record<string, unknown>;
  const allowedKeys = new Set(["status", "blocking", "warnings", "evidence", "next_action"]);
  const extraKeys = Object.keys(candidate).filter((key) => !allowedKeys.has(key));
  if (extraKeys.length > 0) {
    throw schemaError(`Design gate verdict has unsupported properties: ${extraKeys.join(", ")}`);
  }

  const validated = validateCurrentDesignGate({
    schema_version: CODEX_DESIGN_VERSION,
    project_revision: 0,
    artifact_hash: "0".repeat(64),
    report_hash: "0".repeat(64),
    evidence_digest: "0".repeat(64),
    ...candidate,
  });

  return {
    status: validated.status,
    blocking: validated.blocking,
    warnings: validated.warnings,
    evidence: validated.evidence as DesignGateVerdictInput["evidence"],
    next_action: validated.next_action,
  };
}
