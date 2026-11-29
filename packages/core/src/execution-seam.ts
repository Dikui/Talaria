import type {
  ExecutionRiskResult,
  ExecutionSeam,
  Principal,
  SystemTradingMode,
} from "@talaria/types";
import type { CoreEventStreamImpl } from "./event-stream.js";

export interface DisabledExecutionSeamOptions {
  readonly eventStream: CoreEventStreamImpl;
  readonly initialMode?: SystemTradingMode;
  readonly now?: () => number;
}

const NON_HUMAN_ACTOR_PATTERN =
  /^(?:external[_-]?agent|agent|research[_-]?script|risk|system|bot)(?:[:_-]|$)/i;

export class DisabledExecutionSeam implements ExecutionSeam {
  private currentMode: SystemTradingMode;
  private readonly eventStream: CoreEventStreamImpl;
  private readonly now: () => number;

  constructor(options: DisabledExecutionSeamOptions) {
    this.eventStream = options.eventStream;
    this.currentMode = options.initialMode ?? "ANALYSIS_ONLY";
    this.now = options.now ?? (() => Date.now());
  }

  get mode(): SystemTradingMode {
    return this.currentMode;
  }

  async evaluateRisk(_planCandidate: unknown): Promise<ExecutionRiskResult> {
    return { status: "DISABLED_IN_PHASE1" };
  }

  async submitApprovedPlan(_approvedPlan: unknown): Promise<void> {
    const error = new Error(
      "PHASE1_EXECUTION_DISABLED: order submission is disabled in Phase 1 (ADR-0005)",
    ) as Error & { code: string };
    error.code = "PHASE1_EXECUTION_DISABLED";
    throw error;
  }

  async reconcileWithVenue(): Promise<void> {
    // Phase-1 no-op placeholder.
  }

  async triggerLatchingStop(reason: string, actorId: string): Promise<void> {
    if (!reason.trim()) {
      throw new TypeError("triggerLatchingStop requires a non-empty reason");
    }
    if (!actorId.trim()) {
      throw new TypeError("triggerLatchingStop requires a non-empty actorId");
    }
    const previousMode = this.currentMode;
    this.currentMode = "LATCHED_STOP";
    this.eventStream.emit({
      type: "system.mode_changed",
      tsUtc: this.now(),
      previousMode,
      nextMode: "LATCHED_STOP",
      actorId,
      reason,
    });
  }

  async releaseLatchingStop(actorId: string, principal?: Principal): Promise<void> {
    if (!actorId.trim()) {
      throw new TypeError("releaseLatchingStop requires a non-empty actorId");
    }
    if (principal !== undefined) {
      if (principal !== "HUMAN") {
        throw new Error(
          `LATCHING_STOP_HUMAN_ONLY: principal '${principal}' cannot release latching stop; only HUMAN is permitted`,
        );
      }
    } else if (
      actorId === "EXTERNAL_AGENT" ||
      actorId === "RESEARCH_SCRIPT" ||
      NON_HUMAN_ACTOR_PATTERN.test(actorId)
    ) {
      throw new Error(
        `LATCHING_STOP_HUMAN_ONLY: non-HUMAN actor '${actorId}' cannot release latching stop`,
      );
    }

    const previousMode = this.currentMode;
    if (previousMode === "ANALYSIS_ONLY") {
      return;
    }
    this.currentMode = "ANALYSIS_ONLY";
    this.eventStream.emit({
      type: "system.mode_changed",
      tsUtc: this.now(),
      previousMode,
      nextMode: "ANALYSIS_ONLY",
      actorId,
      reason: "Human released latching stop",
    });
  }
}
