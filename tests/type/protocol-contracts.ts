import type { DesignCxd, Operation } from "../../src/types.js";
import type {
  FeedbackClaim,
  FeedbackStatus,
  OperationActor,
  VerificationIntent,
} from "../../src/workspace-types.js";

function assertOperationNarrowing(operation: Operation): void {
  if (operation.op === "setTiming") {
    const value: number = operation.value;
    const path: "timeMs" | "durationMs" = operation.path;
    void value;
    void path;
  }

  if (operation.op === "setText") {
    const value: string = operation.value;
    const path: undefined = operation.path;
    void value;
    void path;
  }
}

function assertAnimationDemoNarrowing(design: DesignCxd): void {
  if (design.surface === "animation-demo") {
    const duration: number = design.animation.durationMs;
    const setStep: "window.setDemoStep" = design.animation.qaHooks.setStep;
    const play: "window.playDemo" = design.animation.qaHooks.play;
    const pause: "window.pauseDemo" = design.animation.qaHooks.pause;
    const replay: "window.replayDemo" = design.animation.qaHooks.replay;
    void duration;
    void setStep;
    void play;
    void pause;
    void replay;
  }
}

function assertWebAppNarrowing(design: DesignCxd): void {
  if (design.surface === "web/app") {
    const workspaceVersion: 2 = design.workspace.workspaceVersion;
    const selected: string = design.workspace.selectedDirectionId;
    const directionRevision: number = design.workspace.directions[0]!.revision;
    const noAnimation: undefined = design.animation;
    void selected;
    void workspaceVersion;
    void directionRevision;
    void noAnimation;
  }
}

function assertCollaborationContracts(
  status: FeedbackStatus,
  claim: FeedbackClaim,
  actor: OperationActor,
  intent: VerificationIntent,
): void {
  const claimId: string = claim.id;
  const exactActor: "user" | "codex" | "system" = actor;
  const exactSchema: "codex-design.verification-intent" = intent.schema;
  const revision: number = intent.projectRevision;
  void status;
  void claimId;
  void exactActor;
  void exactSchema;
  void revision;
}

void assertOperationNarrowing;
void assertAnimationDemoNarrowing;
void assertWebAppNarrowing;
void assertCollaborationContracts;
