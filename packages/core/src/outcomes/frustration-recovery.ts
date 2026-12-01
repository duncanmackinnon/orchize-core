import { createHash, randomUUID } from "node:crypto";

export type FrustrationComplaintReason =
  | "wrong_result"
  | "ignoring_instructions"
  | "too_slow"
  | "too_expensive"
  | "too_many_interruptions"
  | "hallucination_loop"
  | "stuck";

export interface FrustrationReport {
  id: string;
  taskId: string;
  outcomeId?: string;
  frustrationLevel: number; // 1 (mild annoyance) to 5 (extreme frustration)
  reason: FrustrationComplaintReason;
  notes?: string;
  activeModel?: string;
  activeStrategy?: string;
  recordedAt: string;
}

export type FrustrationRecoveryAction =
  | "halt_and_replan"
  | "downshift_cost"
  | "switch_to_specialist_fusion"
  | "prune_context_and_streamline"
  | "batch_approvals"
  | "deterministic_fallback";

export interface AdaptiveRecoveryPlan {
  reportId: string;
  action: FrustrationRecoveryAction;
  rationale: string;
  routingAdjustment: {
    penalizeCurrentModel: boolean;
    forceDeterministicFallback: boolean;
    enforceApprovalBatching: boolean;
    maximumBudgetClampUsd?: number;
    recommendedReasoningEffort?: "low" | "medium" | "high";
  };
  userFacingGuidance: string;
}

export class FrustrationRecoveryEngine {
  private static instance: FrustrationRecoveryEngine;
  private readonly reports: FrustrationReport[] = [];
  private readonly recoveryPlans = new Map<string, AdaptiveRecoveryPlan>();

  static getInstance(): FrustrationRecoveryEngine {
    if (!FrustrationRecoveryEngine.instance) {
      FrustrationRecoveryEngine.instance = new FrustrationRecoveryEngine();
    }
    return FrustrationRecoveryEngine.instance;
  }

  recordFrustration(input: {
    taskId: string;
    outcomeId?: string;
    frustrationLevel?: number;
    reason: FrustrationComplaintReason;
    notes?: string;
    activeModel?: string;
    activeStrategy?: string;
  }): { report: FrustrationReport; recoveryPlan: AdaptiveRecoveryPlan } {
    const level = Math.max(1, Math.min(5, Math.round(input.frustrationLevel ?? 3)));
    const report: FrustrationReport = {
      id: `frust_${randomUUID().slice(0, 8)}`,
      taskId: input.taskId,
      outcomeId: input.outcomeId,
      frustrationLevel: level,
      reason: input.reason,
      notes: input.notes?.trim(),
      activeModel: input.activeModel,
      activeStrategy: input.activeStrategy,
      recordedAt: new Date().toISOString()
    };
    this.reports.push(report);

    const recoveryPlan = this.calculateRecoveryPlan(report);
    this.recoveryPlans.set(report.id, recoveryPlan);

    return { report, recoveryPlan };
  }

  private calculateRecoveryPlan(report: FrustrationReport): AdaptiveRecoveryPlan {
    switch (report.reason) {
      case "too_expensive":
        return {
          reportId: report.id,
          action: "downshift_cost",
          rationale: "User indicated excessive token/dollar spend. Clamping budget and selecting economical tier.",
          routingAdjustment: {
            penalizeCurrentModel: true,
            forceDeterministicFallback: false,
            enforceApprovalBatching: true,
            maximumBudgetClampUsd: 0.10,
            recommendedReasoningEffort: "low"
          },
          userFacingGuidance: "Cost controls engaged: downshifted to economical model tier and clamped task budget."
        };

      case "wrong_result":
      case "hallucination_loop":
        return {
          reportId: report.id,
          action: "switch_to_specialist_fusion",
          rationale: "Factual inaccuracies or hallucination loops detected. Invoking complementary specialist panel with independent verifiers.",
          routingAdjustment: {
            penalizeCurrentModel: true,
            forceDeterministicFallback: false,
            enforceApprovalBatching: false,
            recommendedReasoningEffort: "high"
          },
          userFacingGuidance: "Halting model loop. Switching to specialist panel with deterministic ground-truth verification."
        };

      case "too_slow":
        return {
          reportId: report.id,
          action: "prune_context_and_streamline",
          rationale: "Execution latency is unacceptable. Compressing context via Headroom and bypassing multi-turn debate.",
          routingAdjustment: {
            penalizeCurrentModel: false,
            forceDeterministicFallback: false,
            enforceApprovalBatching: true,
            recommendedReasoningEffort: "low"
          },
          userFacingGuidance: "Streamlining workflow: compressing conversation context and executing directly."
        };

      case "too_many_interruptions":
        return {
          reportId: report.id,
          action: "batch_approvals",
          rationale: "Approval fatigue reported. Consolidating all independent pending reviews into a single approval sheet.",
          routingAdjustment: {
            penalizeCurrentModel: false,
            forceDeterministicFallback: false,
            enforceApprovalBatching: true
          },
          userFacingGuidance: "Combining upcoming permissions into a single consolidated approval batch."
        };

      case "ignoring_instructions":
      case "stuck":
      default:
        return {
          reportId: report.id,
          action: "halt_and_replan",
          rationale: "Task stalled or instructions disregarded. Interrupting loop, checkpointing state, and presenting clear choices.",
          routingAdjustment: {
            penalizeCurrentModel: true,
            forceDeterministicFallback: true,
            enforceApprovalBatching: false
          },
          userFacingGuidance: "Execution paused. Checkpointed current state and isolated the failing step for inspection."
        };
    }
  }

  getReportsForTask(taskId: string): FrustrationReport[] {
    return this.reports.filter((r) => r.taskId === taskId);
  }

  getRecoveryPlan(reportId: string): AdaptiveRecoveryPlan | undefined {
    return this.recoveryPlans.get(reportId);
  }

  /**
   * Resolves the latest active recovery adjustment for a task, continuation chain, or outcome.
   */
  getActiveAdjustment(scope: {
    taskIds?: Array<string | undefined>;
    outcomeId?: string;
  }): {
    report: FrustrationReport;
    plan: AdaptiveRecoveryPlan;
    penalizedModelIds: string[];
  } | undefined {
    const validTaskIds = new Set(
      (scope.taskIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0 && id !== "unassigned")
    );
    const outcomeId = scope.outcomeId && scope.outcomeId.length > 0 ? scope.outcomeId : undefined;
    if (validTaskIds.size === 0 && !outcomeId) return undefined;

    const matching = this.reports.filter(
      (r) =>
        (r.taskId && validTaskIds.has(r.taskId)) ||
        (outcomeId && (r.outcomeId === outcomeId || r.taskId === outcomeId))
    );
    if (!matching.length) return undefined;

    const latest = matching[matching.length - 1]!;
    const plan = this.recoveryPlans.get(latest.id);
    if (!plan) return undefined;

    const penalized = new Set<string>();
    for (const rep of matching) {
      const p = this.recoveryPlans.get(rep.id);
      if (p?.routingAdjustment.penalizeCurrentModel && rep.activeModel) {
        const raw = rep.activeModel.trim();
        if (raw) {
          penalized.add(raw);
          penalized.add(raw.replace("/", ":"));
          const sep = Math.max(raw.indexOf(":"), raw.indexOf("/"));
          if (sep > 0 && sep + 1 < raw.length) {
            penalized.add(raw.slice(sep + 1));
          }
        }
      }
    }
    return {
      report: latest,
      plan,
      penalizedModelIds: [...penalized]
    };
  }

  listReports(): FrustrationReport[] {
    return [...this.reports];
  }

  clear(): void {
    this.reports.length = 0;
    this.recoveryPlans.clear();
  }
}
