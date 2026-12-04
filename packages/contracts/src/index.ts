export const TASK_TYPES = [
  "code_editing",
  "bug_fixing",
  "test_repair",
  "repo_qa",
  "long_context_synthesis",
  "refactoring",
  "extraction_classification",
  "planning",
  "review_judging",
  "business_analysis",
  "financial_analysis",
  "research_synthesis",
  "document_work",
  "spreadsheet_analysis",
  "completion"
] as const;

export type TaskType = (typeof TASK_TYPES)[number];
export type TaskDomain =
  | "software"
  | "business"
  | "finance"
  | "research"
  | "operations"
  | "general";

/**
 * Fine-grained capability realms are intentionally open-ended. Core values
 * provide a stable vocabulary while namespaced values such as
 * `programming_language:perl` and `medicine:clinical_decision_support` let
 * benchmark adapters preserve useful specificity without a schema migration.
 */
export const CORE_CAPABILITY_DOMAINS = [
  "general_reasoning",
  "frontier_knowledge",
  "instruction_following",
  "tool_use",
  "computer_use",
  "long_context",
  "data_analysis",
  "mathematics",
  "physics",
  "chemistry",
  "biology",
  "medicine",
  "law",
  "business",
  "finance",
  "economics",
  "research",
  "software_engineering",
  "code_generation",
  "code_editing",
  "debugging",
  "test_repair",
  "code_review",
  "ui_implementation",
  "visual_reasoning",
  "multilingual"
] as const;

export type CoreCapabilityDomain = (typeof CORE_CAPABILITY_DOMAINS)[number];
export type CapabilityDomainId =
  | CoreCapabilityDomain
  | `programming_language:${string}`
  | `medicine:${string}`
  | `finance:${string}`
  | `science:${string}`
  | `ui:${string}`
  | `benchmark:${string}`
  | (string & {});

export interface CapabilityRequirement {
  domain: CapabilityDomainId;
  weight: number;
  minimumScore?: number;
  rationale: string;
  source: "task_type" | "prompt" | "workspace" | "user";
}

export type RiskLevel = "low" | "medium" | "high" | "critical";
export type PrivacyClass = "public" | "workspace" | "confidential" | "restricted";

export const EXECUTION_STRATEGIES = [
  "no_model",
  "single_model",
  "fusion_panel",
  "advisor",
  "graph_augmented",
  "rlm_long_context",
  "tool_agent",
  "human_review"
] as const;

export type ExecutionStrategy = (typeof EXECUTION_STRATEGIES)[number];

export type ContextStrategy =
  | "minimal"
  | "direct_exploration"
  | "workspace_search"
  | "selected_files"
  | "repository_map"
  | "lsp_symbols"
  | "git_history"
  | "fts"
  | "vector"
  | "graph"
  | "long_context"
  | "rlm";

export type TrustPreset =
  | "read_only"
  | "supervised"
  | "workspace_write"
  | "full_access";

export type EnvironmentKind =
  | "local_checkout"
  | "git_worktree"
  | "snapshot"
  | "remote_sandbox";

export type AgentRole =
  | "controller"
  | "planner"
  | "researcher"
  | "debugger"
  | "reviewer"
  | "judge"
  | "synthesis";

export interface VerificationPlan {
  commands: string[];
  requireTests: boolean;
  requireBuild: boolean;
  requireLint: boolean;
  expectedExitCode: number;
  successCriteria: string[];
}

export interface RunVerificationSummary {
  passed: boolean;
  availableChecks: number;
  unavailableChecks: string[];
  failedChecks: string[];
  summary: string;
  completedAt: string;
}

export interface ClarificationRequest {
  id: string;
  question: string;
  reason: string;
  blocking: boolean;
  options?: string[];
  answer?: string;
}

export interface TaskSpec {
  routingObjective?: OutcomeObjectiveDimension;
  id: string;
  originalPrompt: string;
  normalizedGoal: string;
  deliverables: string[];
  acceptanceCriteria: string[];
  constraints: string[];
  excludedScope: string[];
  domain: TaskDomain;
  taskType: TaskType;
  riskLevel: RiskLevel;
  ambiguity: number;
  confidence: number;
  expectedRepositoryScope: "none" | "file" | "module" | "repository";
  requiredCapabilities: string[];
  capabilityRequirements?: CapabilityRequirement[];
  preferredContext: ContextStrategy[];
  verification: VerificationPlan;
  clarifications: ClarificationRequest[];
  requiresConfirmation: boolean;
  confirmedAt?: string;
  createdAt: string;
}

export type OutcomeObjectiveDimension =
  | "quality"
  | "cash"
  | "human_minutes"
  | "latency"
  | "risk";

export type EconomicObservationBasis =
  | "observed"
  | "estimated"
  | "counterfactual"
  | "attributed";

export type EconomicMetric =
  | "cash_usd"
  | "human_minutes"
  | "latency_ms"
  | "acceptance"
  | "quality"
  | "risk";

export interface OutcomeDeliverable {
  id: string;
  title: string;
  description: string;
  requiredArtifactKinds: string[];
  acceptanceCriteria: string[];
  material: boolean;
}

export interface OutcomeQualityFloor {
  metric: string;
  minimum: number;
  verifierIds: string[];
  humanReviewRequired: boolean;
}

export interface OutcomeDataPolicy {
  workspaceId?: string;
  classification: "public" | "workspace" | "confidential" | "restricted";
  allowedProviderIds: string[];
  allowedResourceIds: string[];
  allowCrossRunReuse: boolean;
  requireRunSpecificEgressApproval: boolean;
  retention: "durable_until_deleted";
}

export interface OutcomeContract {
  id: string;
  version: number;
  requestedOutcome: string;
  taskFamily: string;
  deliverables: OutcomeDeliverable[];
  acceptanceCriteria: string[];
  /** A user-readable proxy. Human attention is deliberately never monetized. */
  valueProxy: string;
  qualityFloor: OutcomeQualityFloor;
  objectivePriority: OutcomeObjectiveDimension[];
  materialityThresholds: Partial<Record<OutcomeObjectiveDimension, number>>;
  deadlineAt?: string;
  failureImpact: {
    summary: string;
    severity: RiskLevel;
    dimensions: Partial<Record<"quality" | "privacy" | "security" | "delay", number>>;
  };
  limits: {
    cashUsd: number;
    wallTimeMs: number;
    humanMinutes?: number;
  };
  permittedResources: Array<{
    id: string;
    kind: "local" | "google_drive" | "google_calendar" | "google_tasks";
    access: "read" | "write";
  }>;
  permittedProviderIds: string[];
  permittedExecutorKinds: WorkExecutorKind[];
  dataPolicy: OutcomeDataPolicy;
  createdAt: string;
  updatedAt: string;
}

export type WorkExecutorKind =
  | "verified_cache"
  | "deterministic"
  | "google_connector"
  | "routed_model"
  | "sealed_program"
  | "human_handoff"
  | "defer";

export interface WorkNodeBudget {
  maxCashUsd: number;
  maxWallTimeMs: number;
  maxHumanMinutes?: number;
  maxAttempts: number;
}

export interface WorkNodeRetryPolicy {
  maxRetries: number;
  backoffMs: number;
  allowReplan: boolean;
}

export interface PermissionEnvelope {
  resourceIds: string[];
  providerIds: string[];
  sideEffects: SideEffectClass[];
  dataClasses: OutcomeDataPolicy["classification"][];
  networkHosts: string[];
}

export type VerifierKind =
  | "content_hash"
  | "file_scope"
  | "json_schema"
  | "numeric_reconciliation"
  | "source_span"
  | "required_sections"
  | "google_readback"
  | "human_review"
  | "sealed_command";

export interface VerifierSpec {
  id: string;
  kind: VerifierKind;
  required: boolean;
  config: Record<string, unknown>;
  expectedHash?: string;
}

export type WorkNodeStatus =
  | "pending"
  | "ready"
  | "running"
  | "blocked"
  | "awaiting_approval"
  | "verifying"
  | "completed"
  | "failed"
  | "cancelled"
  | "invalidated"
  | "deferred";

export interface WorkNode {
  id: string;
  outcomeId: string;
  title: string;
  description: string;
  domain: TaskDomain;
  taskSpec: TaskSpec;
  dependsOn: string[];
  inputArtifactRequirements: Array<{ kind: string; fromNodeId?: string; required: boolean }>;
  outputArtifactRequirements: Array<{ kind: string; mimeType?: string; required: boolean }>;
  permittedExecutors: WorkExecutorKind[];
  executorConfig?: Record<string, unknown>;
  verifierChain: VerifierSpec[];
  budget: WorkNodeBudget;
  parallelSafe: boolean;
  retryPolicy: WorkNodeRetryPolicy;
  permissionEnvelope: PermissionEnvelope;
  status: WorkNodeStatus;
  attemptIds: string[];
  artifactIds: string[];
  blocker?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  kind: "dependency" | "artifact" | "permission";
  artifactKind?: string;
}

export interface WorkGraphLimits {
  maxNodes: number;
  maxDepth: number;
  maxConcurrency: number;
  maxReplans: number;
}

export interface WorkGraph {
  id: string;
  outcomeId: string;
  revision: number;
  nodes: WorkNode[];
  edges: WorkEdge[];
  deliverableNodeIds: string[];
  limits: WorkGraphLimits;
  createdAt: string;
  supersedesRevision?: number;
  changeReason?: string;
}

export interface VerificationResult {
  id: string;
  outcomeId: string;
  workNodeId: string;
  attemptId?: string;
  verifierId: string;
  kind: VerifierKind;
  status: "passed" | "failed" | "unavailable" | "requires_human";
  summary: string;
  evidenceArtifactIds: string[];
  observedAt: string;
}

export interface ExecutionAttempt {
  id: string;
  /** Links a routed outcome attempt to the durable model run that incurred usage. */
  agentRunId?: string;
  outcomeId: string;
  workNodeId: string;
  sequence: number;
  executor: WorkExecutorKind;
  executorId: string;
  modelRoute?: {
    provider: string;
    model: string;
    strategyVersion: string;
    /** Exact adapter request, not proof of the provider's internal execution. */
    requestedModelId?: string;
    selectionId?: string;
    requestedReasoningEffort?: string;
    routePlanId?: string;
  };
  inputArtifactIds: string[];
  inputHashes: string[];
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "deferred";
  cashUsd: number;
  humanMinutes: number;
  startedAt: string;
  completedAt?: string;
  escalationFromAttemptId?: string;
  recoveryOfAttemptId?: string;
  resultArtifactIds: string[];
  verificationIds: string[];
  error?: string;
}

export interface ArtifactSourceReference {
  resourceId: string;
  revisionId?: string;
  contentHash?: string;
  locator?: string;
  quoteHash?: string;
}

export interface ArtifactRef {
  id: string;
  outcomeId: string;
  producingNodeId: string;
  producingAttemptId?: string;
  kind: string;
  mimeType: string;
  contentHash: string;
  cacheKey?: string;
  dataPolicyFingerprint?: string;
  sizeBytes: number;
  localTreasuryId?: string;
  localPath?: string;
  googleResource?: GoogleResourceRef;
  provenance: "generated" | "selected" | "cache" | "deterministic" | "human";
  sourceReferences: ArtifactSourceReference[];
  verificationState: "unverified" | "verified" | "rejected" | "human_review";
  verificationIds: string[];
  preview?: { kind: "text" | "html" | "image" | "pdf" | "diff"; artifactId?: string; summary?: string };
  createdAt: string;
}

export interface EconomicObservation {
  id: string;
  outcomeId: string;
  workNodeId?: string;
  attemptId?: string;
  metric: EconomicMetric;
  basis: EconomicObservationBasis;
  value: number;
  unit: "USD" | "minutes" | "milliseconds" | "ratio" | "score";
  source: string;
  confidence?: number;
  baselineId?: string;
  methodology?: string;
  observedAt: string;
}

export interface OutcomeAssessment {
  id: string;
  /** Absent on historical assessments, which are revision 1. */
  revision?: number;
  supersedesAssessmentId?: string;
  outcomeId: string;
  graphRevision: number;
  idempotencyKey: string;
  status: "accepted" | "rejected" | "abandoned";
  userValue?: number;
  activeReviewMinutes: number;
  reworkMinutes: number;
  notes?: string;
  assessor: string;
  assessedAt: string;
}

export interface OutcomeAssessmentRequest {
  expectedGraphRevision: number;
  /** Required to correct the exact assessment the user inspected. */
  supersedesAssessmentId?: string;
  idempotencyKey: string;
  status: OutcomeAssessment["status"];
  userValue?: number;
  activeReviewMinutes: number;
  reworkMinutes: number;
  notes?: string;
}

export type AutonomyMode = "preview" | "guided" | "bounded_auto";

export interface AutonomyPolicy {
  mode: AutonomyMode;
  grantedResourceIds: string[];
  grantedProviderIds: string[];
  maxCashUsd: number;
  maxWallTimeMs: number;
  maxNodes: number;
  grantedReversibleEffects: SideEffectClass[];
  expiresAt?: string;
  /** Effects that always require an exact one-time approval regardless of mode. */
  alwaysConfirmEffects: SideEffectClass[];
}

export type GoogleConnectionKind = "content" | "calendar" | "tasks";

/**
 * One shared, exact scope set for both the desktop SecretStorage broker and
 * the router. A changed set requires an explicit Google reconnect.
 */
export const GOOGLE_CONNECTION_SCOPES = {
  content: ["https://www.googleapis.com/auth/drive.file"],
  calendar: [
    "https://www.googleapis.com/auth/calendar.events.owned",
    "https://www.googleapis.com/auth/calendar.events.freebusy",
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly"
  ],
  tasks: ["https://www.googleapis.com/auth/tasks"]
} as const satisfies Readonly<Record<GoogleConnectionKind, readonly string[]>>;

export interface GoogleConnection {
  id: string;
  kind: GoogleConnectionKind;
  accountEmail: string;
  scopes: string[];
  status: "disconnected" | "connecting" | "connected" | "expired" | "revoked" | "error";
  accessTokenExpiresAt?: string;
  oauthClientConfigured: boolean;
  connectedAt?: string;
  updatedAt: string;
  error?: string;
}

export interface GoogleResourceRef {
  connectionId: string;
  resourceId: string;
  resourceType:
    | "drive_file"
    | "doc"
    | "sheet"
    | "slide"
    | "calendar"
    | "calendar_event"
    | "task_list"
    | "task";
  name: string;
  mimeType?: string;
  revisionId?: string;
  webViewLink?: string;
  selectedByUser: boolean;
  appCreated: boolean;
  /** Opaque server proof: session-bound while drafting, then bound only to the confirmed outcome. */
  selectionHandle?: string;
}

export interface ExternalActionPreview {
  id: string;
  outcomeId: string;
  workNodeId: string;
  /** Binds approval to the exact immutable graph revision that produced it. */
  graphRevision: number;
  connectionId?: string;
  action: string;
  effect: SideEffectClass;
  resourceIds: string[];
  providerId?: string;
  dataClasses: string[];
  purpose: string;
  summary: string;
  diff?: string;
  audience?: string[];
  notifications?: string[];
  precondition?: { revisionId?: string; preimageHash?: string };
  idempotencyKey: string;
  /** Forces an exact action approval even when Bounded Auto grants the resource/effect. */
  requiresOneTimeApproval?: boolean;
  reversible: boolean;
  compensationAction?: string;
  /** Exact diff/audience/notification details are encrypted in the Context Treasury, never SQLite. */
  encryptedDetailArtifactId?: string;
  expiresAt: string;
  contentHash: string;
}

export interface ExternalActionDecision {
  previewId: string;
  decision: "approved" | "rejected";
  actor: string;
  decidedAt: string;
  reason?: string;
}

/**
 * A decision is bound to the graph revision and exact preview content the
 * reviewer inspected. The URL remains authoritative for the preview identity.
 */
export interface ExternalActionDecisionRequest {
  decision: "approved" | "rejected";
  expectedGraphRevision: number;
  expectedContentHash: string;
  reason?: string;
}

export type OutcomeStatus =
  | "draft"
  | "awaiting_confirmation"
  | "queued"
  | "running"
  | "paused"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export interface WorkAdmissionReceipt {
  version: 1;
  id: string;
  subjectId: string;
  subjectKind: "run" | "outcome";
  adapter: "runtime.submitTask.v1" | "router.tasks.http.v1" | "phone.tasks.http.v1" | "outcome.create.v1" | "outcome.legacy.v1" | "outcome.workspace.v1";
  policyVersion: "orchize-admission-v1";
  originalInputSha256: string;
  scopeSha256: string;
  admittedAt: string;
  policyModelCalls: 0;
  receiptConstructionMs: number;
}

/** Minimal, derived view of existing execution records; never a second ledger. */
export interface WorkEvidenceRecord {
  version: 1;
  id: string;
  subjectKind: "run" | "outcome";
  subjectId: string;
  outcomeId: string | null;
  admission: WorkAdmissionReceipt | null;
  status: string;
  taskFamily: string | null;
  decisionEventIds: string[];
  executionAttemptIds: string[];
  linkedRunIds: string[];
  artifactIds: string[];
  feedback: Array<{ eventId: string; graphRevision: number; reason: string; idempotencyKey: string }>;
  assessment: { id: string; status: OutcomeAssessment["status"]; activeReviewMinutes: number; reworkMinutes: number } | null;
  gaps: string[];
}

export interface OutcomeRecord {
  /** Exact request bytes hashed before contract normalization; covered by the signed preview. */
  originalInputSha256?: string;
  admission?: WorkAdmissionReceipt;
  id: string;
  status: OutcomeStatus;
  contract: OutcomeContract;
  graph: WorkGraph;
  autonomyPolicy: AutonomyPolicy;
  assessment?: OutcomeAssessment;
  replanCount: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  error?: string;
}

export interface OutcomeSummary {
  id: string;
  status: OutcomeStatus;
  requestedOutcome: string;
  taskFamily: string;
  graphRevision: number;
  nodeCounts: Partial<Record<WorkNodeStatus, number>>;
  actualCashUsd: number;
  actualHumanMinutes: number;
  forecastCashUsd: number;
  budgetCashUsd: number;
  updatedAt: string;
}

export interface OutcomeEvent {
  id: string;
  outcomeId: string;
  sequence: number;
  graphRevision: number;
  type: string;
  payload: Record<string, unknown>;
  timestamp: string;
}

export interface OutcomePreviewRequest {
  executionMode?: "result" | "workspace_code";
  prompt: string;
  workspaceId?: string;
  selectedResources?: GoogleResourceRef[];
  /** Opaque Calendar/Tasks selections resolved by the router; callers never assert their IDs. */
  selectedResourceHandles?: string[];
  permittedProviderIds?: string[];
  objectivePriority?: OutcomeObjectiveDimension[];
  autonomyMode?: AutonomyMode;
  limits?: Partial<OutcomeContract["limits"]>;
}

export interface OutcomePreviewResponse {
  outcome: OutcomeRecord;
  /** Opaque server proof binding this exact compiled contract and graph draft. */
  previewToken: string;
  validation: { valid: boolean; errors: string[]; warnings: string[] };
  estimates: EconomicObservation[];
  executionReadiness?: OutcomeExecutionReadiness[];
}

export interface OutcomeExecutionReadiness {
  nodeId: string;
  status: "ready" | "unavailable" | "waiting_for_inputs";
  executorId?: string;
  executor?: WorkExecutorKind;
  reason: string;
  model?: ModelSelection;
  requiresApproval?: boolean;
  cashCostBasis?: RouteCandidate["cashCostBasis"];
  routingCostBasisUsd?: number;
  routingCostBasis?: RouteCandidate["routingCostBasis"];
  taskSizing?: RoutePlan["taskSizing"];
}

export interface OutcomeCreateRequest {
  preview?: OutcomeRecord;
  previewToken?: string;
  request?: OutcomePreviewRequest;
  confirmed: boolean;
}

export interface OutcomeDetailsResponse {
  learningConsent?: OutcomeLearningConsent;
  requestLineage?: OutcomeRequestLineage;
  evidence?: WorkEvidenceRecord;
  assessmentHistory?: OutcomeAssessment[];
  learningEvidence?: OutcomeLearningEvidence;
  routingPolicyProposals?: RoutingPolicyProposal[];
  routingPolicyEvaluations?: RoutingPolicyEvaluationSummary[];
  routingPolicyArm?: {
    evaluationId: string;
    caseId: string;
    status: "current" | "stale";
    configuration: RoutingPolicyProposal["configuration"];
    maxInputTokens: number;
    maxOutputTokens: number;
    maxAdditionalApiUsd: 0;
  };
  outcome: OutcomeRecord;
  attempts: ExecutionAttempt[];
  artifacts: ArtifactRef[];
  verifications: VerificationResult[];
  economics: EconomicObservation[];
  events: OutcomeEvent[];
  externalActions: Array<{
    preview: ExternalActionPreview;
    status: "pending" | "approved" | "rejected" | "expired";
    detailAvailable: boolean;
    decision?: ExternalActionDecision;
  }>;
}

/** Local, content-free learning input derived from the current outcome revision. */
export interface OutcomeLearningConsent {
  version: 1;
  outcomeId: string;
  revision: number;
  enabled: boolean;
  scope: "local_routing_metrics";
  changedAt: string | null;
}

/** Local, content-free learning input derived from the current outcome revision. */
export interface OutcomeLearningEvidence {
  version: 1;
  outcomeId: string;
  graphRevision: number;
  scope: "local_user";
  consent: OutcomeLearningConsent;
  snapshotSha256: string;
  originalInputSha256: string | null;
  requestLineage?: OutcomeRequestLineage;
  taskFamily: string;
  assessment: { id: string; revision: number; status: OutcomeAssessment["status"]; activeReviewMinutes: number; reworkMinutes: number } | null;
  attribution: "whole_outcome";
  configurations: Array<{
    attemptId: string; nodeId: string; executor: WorkExecutorKind; status: ExecutionAttempt["status"];
    provider: string | null; requestedModelId: string | null; selectionId: string | null;
    requestedReasoningEffort: string | null; routePlanId: string | null;
  }>;
  feedback: Array<{ eventId: string; reason: string }>;
  policyStatus: "learning_disabled" | "awaiting_outcome_assessment" | "requires_separate_case_evaluation";
  gaps: string[];
}

/** A local hypothesis only; shadow observation never changes the chosen route. */
export interface RoutingPolicyProposal {
  version: 1;
  id: string;
  sourceOutcomeId: string;
  sourceSnapshotSha256: string;
  sourceInputSha256: string;
  sourceInputSha256s?: string[];
  scopeSha256: string;
  taskFamily: string;
  configuration: { provider: string; requestedModelId: string; selectionId: string; reasoningEffort: string };
  createdAt: string;
  status: "proposed" | "retired" | "invalidated";
  limitation: "hypothesis_requires_separate_case_evaluation";
}

/** Content-free request identities; history text is fetched explicitly through its read-only endpoint. */
export interface OutcomeRequestLineage {
  version: 1;
  complete: boolean;
  currentInputSha256: string | null;
  currentCodeUnitsSha256: string | null;
  observedInputSha256s: string[];
  revisions: Array<{ graphRevision: number; status: "known" | "ambiguous" | "unavailable";
    inputSha256: string | null; codeUnitsSha256: string | null; codeUnits: number | null }>;
}

export interface RoutingPolicyEvaluationSummary {
  version: 1;
  id: string;
  proposalId: string;
  manifestSha256: string;
  registeredAt: string;
  candidatePolicySha256: string;
  stablePolicySha256: string;
  status: "registered_unrun" | "collecting_execution" | "awaiting_paired_review" | "source_invalidated" | "retired";
  registeredCases: number;
  missingPairs: number;
  boundArms?: number;
  receiptedArms?: number;
  executionPairs?: number;
  promotionEligible: false;
  blockers: string[];
}

export interface OutcomeRevisionPreview {
  version: 1;
  outcomeId: string;
  baseStateSha256: string;
  expiresAt: string;
  request: OutcomeControlRequest;
  preview: OutcomePreviewResponse;
  proof: string;
}

export interface OutcomeControlRequest {
  action: "confirm" | "pause" | "resume" | "cancel" | "replan";
  expectedGraphRevision: number;
  /** Required when promoting a persisted Preview outcome into an executable run. */
  autonomyPolicy?: AutonomyPolicy;
  reason?: string;
  revisedPrompt?: string;
  /** A reviewed same-task continuation; selected prior outputs remain encrypted references. */
  followup?: { message: string; artifacts: Array<{ id: string; contentHash: string }> };
  /** Explicit same-task preference change, permitted only with bounded replan. */
  primaryObjective?: OutcomeObjectiveDimension;
  /** Explicit user signal, permitted only with pause; never inferred from behavior. */
  feedback?: {
    version: 1;
    idempotencyKey: string;
    reason: "wrong_result" | "ignoring_instructions" | "too_slow" | "too_expensive" | "too_many_interruptions";
  };
}

export interface OutcomeNodeReviewRequest {
  decision: "accepted" | "rejected";
  expectedGraphRevision: number;
  activeReviewMinutes: number;
  note?: string;
}

export const DEFAULT_WORK_GRAPH_LIMITS: Readonly<WorkGraphLimits> = {
  maxNodes: 12,
  maxDepth: 6,
  maxConcurrency: 2,
  maxReplans: 2
};

export const HARD_WORK_GRAPH_LIMITS: Readonly<WorkGraphLimits> = {
  maxNodes: 24,
  maxDepth: 8,
  maxConcurrency: 4,
  maxReplans: 2
};

export type EffortClass = "trivial" | "small" | "medium" | "large" | "saga";
export type MeaningfulnessClass = "low" | "normal" | "high" | "critical";
export type TaskDifficultyTier = "trivial" | "routine" | "demanding" | "frontier";

export interface WorkspaceTargetProbeSignals {
  queryTerms: string[];
  resolvedFiles: string[];
  definitionFiles: string[];
  referenceFiles: string[];
  affectedTestFiles: string[];
  crossModuleCount: number;
  totalMatches: number;
  hasStateOrApiCoupling: boolean;
  targetAmbiguity: "exact" | "multiple_candidates" | "not_found" | "deictic_unresolved";
  candidateSummary: string[];
  estimatedBlastRadius: "one_liner" | "single_file" | "multi_file" | "cross_module_refactor" | "unresolved";
  probeDurationMs: number;
  scanTruncated: boolean;
}

export interface WorkspaceEnvironmentSignals {
  fileCount: number;
  languageCount: number;
  manifestCount: number;
  gitDirty?: boolean;
  scanLimitReached?: boolean;
  targetProbe?: WorkspaceTargetProbeSignals;
}

export interface EffortEstimate {
  id: string;
  taskSpecId?: string;
  originalPrompt: string;
  taskType: TaskType;
  domain: TaskDomain;
  riskLevel: RiskLevel;
  effortClass: EffortClass;
  meaningfulness: MeaningfulnessClass;
  /** Prompt + workspace environment difficulty classification (0..1 score and discrete tier). */
  difficultyTier?: TaskDifficultyTier;
  difficultyScore?: number;
  /** Minimum capability lower-bound floor required before cost-to-score selection. */
  requiredPowerFloor?: number;
  environmentSignals?: WorkspaceEnvironmentSignals;
  expectedInputTokens: number;
  expectedOutputTokens: number;
  expectedTurns: number;
  expectedToolCalls: number;
  expectedHumanApprovals: number;
  expectedWallTimeMs: number;
  verificationBurden: "none" | "light" | "testable" | "manual_review";
  promptOptimizationRecommended: boolean;
  subscriptionCapacityRecommended: boolean;
  apiOnlyRecommended: boolean;
  confidence: number;
  rationale: string;
  createdAt: string;
}

export interface ContextSource {
  id: string;
  strategy: ContextStrategy;
  label: string;
  rationale: string;
  query?: string;
  paths?: string[];
  estimatedTokens: number;
  selected: boolean;
  metadata?: Record<string, unknown>;
}

export interface ContextPlan {
  id: string;
  taskSpecId: string;
  strategies: ContextStrategy[];
  sources: ContextSource[];
  tokenBudget: number;
  rationale: string;
  createdAt: string;
}

export interface ContextStrategyProvider {
  readonly id: ContextStrategy;
  plan(task: TaskSpec, workspacePath?: string): Promise<ContextSource[]>;
}

export type ContextTransformMode = "off" | "observe" | "apply";

export interface ContextTransformStats {
  provider: string;
  mode: ContextTransformMode;
  messagesExamined: number;
  messagesChanged: number;
  charactersBefore: number;
  charactersAfter: number;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  estimatedTokensSaved: number;
  retrievalTicketsIssued: number;
  strategies: string[];
}

export interface ContextOptimizationSummary {
  calls: number;
  messagesChanged: number;
  charactersBefore: number;
  charactersAfter: number;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  estimatedTokensSaved: number;
  retrievalTickets: number;
  lastMode: ContextTransformMode;
  lastStrategies: string[];
  updatedAt: string;
}

export interface ToolSelectionSummary {
  eligibleCount: number;
  selectedCount: number;
  selectedTools: ToolName[];
  omittedTools: ToolName[];
  schemaCharactersBefore: number;
  schemaCharactersAfter: number;
  schemaCharactersSaved: number;
  /** Stable hash of ordered tool names, descriptions, and schemas. */
  schemaFingerprint?: string;
  /** Whether the tool prefix remained identical to the previous model turn. */
  cacheStableAcrossTurns?: boolean;
  rationale: string;
  updatedAt: string;
}

export interface ModelCapabilities {
  chat: boolean;
  tools: boolean;
  reasoning: boolean;
  vision: boolean;
  embeddings: boolean;
  fim: boolean;
  structuredOutput: boolean;
}

export interface ModelPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cacheReadPerMillionUsd?: number;
  cacheWritePerMillionUsd?: number;
}

export interface ModelHealth {
  available: boolean;
  successRate: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  consecutiveFailures: number;
  circuitOpenUntil?: string;
  checkedAt: string;
}

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "ultra"
  | "max";

/**
 * Provider-portable execution controls that materially define a measured
 * route. This is intentionally a small validated contract rather than an
 * arbitrary bag of provider parameters.
 */
export interface ModelExecutionSettings {
  reasoningEffort?: ReasoningEffort;
}

export interface ModelDescriptor {
  id: string;
  /** Provider model ID used on the wire when this descriptor is a route variant. */
  baseModelId?: string;
  provider: string;
  displayName: string;
  executionSettings?: ModelExecutionSettings;
  /** Exact effort values this provider/model route can reproduce. */
  supportedReasoningEfforts?: ReasoningEffort[];
  capabilities: ModelCapabilities;
  contextWindow: number;
  maxOutputTokens: number;
  privacyClass: PrivacyClass;
  pricing: ModelPricing;
  health: ModelHealth;
  enabled: boolean;
  metadata?: Record<string, unknown>;
}

export type CapabilityEvidenceTier =
  | "independent_reproducible"
  | "independent_reported"
  | "verified_registry"
  | "self_reported"
  | "system_harness";

export type CapabilitySubjectKind = "model" | "model_variant" | "system";
export type ModelIdentityMatch = "exact" | "alias" | "family";

/**
 * Describes what a benchmark score actually measures. These fields prevent a
 * broad, static, model-judged aggregate from carrying the same routing weight
 * as a current executable benchmark for the exact requested realm.
 */
export interface CapabilityBenchmarkMethodology {
  maturity: "state_of_art" | "established" | "emerging";
  realmSpecificity: "direct" | "composite" | "proxy";
  evaluationMethod:
    | "executable_tests"
    | "objective_ground_truth"
    | "knowledge_qa"
    | "human_preference"
    | "model_judge"
    | "mixed";
  /**
   * What the evaluated model actually had to do. This is intentionally
   * separate from evaluationMethod: an exact-match exam answer and a patch
   * accepted by executable tests both have objective scoring, but only the
   * latter is evidence that a model can complete a software workflow.
   */
  taskShape?:
    | "knowledge_response"
    | "static_response"
    | "artifact_generation"
    | "tool_interaction"
    | "environment_interaction"
    | "mixed_workflow";
  contaminationControl: "live" | "held_out" | "static" | "unknown";
  /**
   * Whether the score isolates the model, compares models under one fixed
   * external harness, or only describes a complete agent system. Controlled
   * harness results are useful transfer priors but are discounted relative to
   * model-direct evaluations; system-only results never qualify a base model.
   */
  attributionScope?:
    | "model_direct"
    | "controlled_harness_transfer"
    | "system_only";
}

export interface CapabilityEvidenceLicense {
  id: string;
  url?: string;
  attribution: string;
  redistribution:
    | "facts_with_attribution"
    | "link_only"
    | "unknown";
  commercialRoutingAllowed?: boolean;
}

export interface CapabilityEvidenceSource {
  id: string;
  name: string;
  publisher: string;
  description: string;
  homepageUrl: string;
  methodologyUrl?: string;
  dataUrl: string;
  adapter:
    | "helm"
    | "aider_yaml"
    | "multilcb_jsonl"
    | "bfcl_csv"
    | "state_bench_js"
    | "tau2_verified_markdown"
    | "spreadsheetbench_json"
    | "data_agent_bench_json"
    | "labbench2_json"
    | "multipl_e_csv"
    | "artifacts_bench_markdown"
    | "huggingface_leaderboard"
    | "openrouter_models"
    | "terminal_bench_html"
    | "osworld_json"
    | "osworld_mcp_html"
    | "swe_rebench_html"
    | "hal_verified_html"
    | "epoch_benchmark_zip"
    | "cursorbench_html"
    | "android_bench_markdown"
    | "scbench_results"
    | "medcta_markdown"
    | "artificial_analysis_next_flight"
    | "swe_bench"
    | "static_json";
  evidenceTier: CapabilityEvidenceTier;
  independentlyEvaluated: boolean;
  reproducible: boolean;
  routeEligible: boolean;
  license: CapabilityEvidenceLicense;
  domains: CapabilityDomainId[];
  snapshotId: string;
  benchmarkVersion: string;
  publishedAt?: string;
  retrievedAt: string;
  contentSha256: string;
  notes?: string[];
}

export interface CapabilityBenchmarkObservation {
  id: string;
  sourceId: string;
  snapshotId: string;
  benchmarkId: string;
  benchmarkName: string;
  benchmarkVersion: string;
  subjectId: string;
  subjectDisplayName: string;
  subjectKind: CapabilitySubjectKind;
  modelId?: string;
  modelAliases: string[];
  domains: CapabilityDomainId[];
  metric: string;
  score: number;
  normalizedScore: number;
  higherIsBetter: boolean;
  sampleSize?: number;
  standardError?: number;
  benchmarkCostUsd?: number;
  benchmarkLatencyMs?: number;
  evaluationDate?: string;
  retrievedAt: string;
  resultUrl: string;
  evidenceTier: CapabilityEvidenceTier;
  independentlyVerified: boolean;
  routingEligible: boolean;
  methodology?: CapabilityBenchmarkMethodology;
  evaluationConfig?: Record<string, unknown>;
  notes?: string[];
}

export interface CapabilityEvidenceReference {
  observationId: string;
  sourceId: string;
  sourceName: string;
  sourcePublisher?: string;
  methodologyUrl?: string;
  benchmarkId: string;
  benchmarkName: string;
  benchmarkVersion?: string;
  subjectDisplayName?: string;
  subjectKind?: CapabilitySubjectKind;
  domain: CapabilityDomainId;
  score: number;
  normalizedScore: number;
  /**
   * Conservative score used by routing. It preserves absolute benchmark
   * performance while adding a bounded adjustment for standing against the
   * other routes evaluated in the same controlled benchmark cohort.
   */
  capabilityScore: number;
  benchmarkPercentile?: number;
  leaderRelativeScore?: number;
  benchmarkLeaderScore?: number;
  benchmarkCohortSize?: number;
  benchmarkRank?: number;
  methodology?: CapabilityBenchmarkMethodology;
  evidenceTier?: CapabilityEvidenceTier;
  evidenceQuality?:
    | "top_direct_functional"
    | "direct_functional"
    | "direct_task"
    | "direct_knowledge"
    | "direct_nonfunctional"
    | "composite"
    | "supporting";
  benchmarkCostUsd?: number;
  benchmarkCostPerTaskUsd?: number;
  benchmarkTokensPerTask?: number;
  benchmarkCachedTokenPercent?: number;
  evaluationDate?: string;
  retrievedAt?: string;
  evaluationConfig?: Record<string, unknown>;
  weight: number;
  confidence: number;
  modelMatch: ModelIdentityMatch;
  resultUrl: string;
}

export interface ModelCapabilityAssessment {
  modelId: string;
  provider?: string;
  score: number;
  rawScore?: number;
  lowerBound: number;
  confidence: number;
  coverage: number;
  /** Share of requested capability weight backed by realm-direct evidence. */
  directCoverage?: number;
  /**
   * Share backed by artifact generation, tool interaction, or execution in a
   * real environment. Objective scoring alone is not functional evidence.
   */
  functionalCoverage?: number;
  /**
   * Share backed by observations that are simultaneously realm-direct and
   * functional. Direct knowledge plus a separate cross-realm workflow result
   * must not be combined into this value.
   */
  directFunctionalCoverage?: number;
  /** Share backed by benchmarks marked state-of-the-art by their adapter. */
  stateOfArtCoverage?: number;
  /**
   * Share backed by evidence that is both functional and state-of-the-art.
   * This prevents a current knowledge quiz from laundering an old workflow
   * result through two independent routing thresholds.
   */
  functionalStateOfArtCoverage?: number;
  /** Share backed by one observation that is direct, functional, and current. */
  directFunctionalStateOfArtCoverage?: number;
  independentSourceCount?: number;
  /** Median task-level cost reported by the selected applicable benchmarks. */
  benchmarkCostPerTaskUsd?: number;
  benchmarkCostEvidenceCount?: number;
  benchmarkTokensPerTask?: number;
  benchmarkCachedTokenPercent?: number;
  evidenceCount: number;
  coveredDomains: CapabilityDomainId[];
  missingDomains: CapabilityDomainId[];
  sourceIds: string[];
  benchmarkIds: string[];
  evidence: CapabilityEvidenceReference[];
  scoringMethod?: "absolute_v1" | "benchmark_relative_v1";
  rationale: string;
}

export type CapabilityAtlasEvidenceStatus =
  | "measured_functional"
  | "measured_task"
  | "measured_knowledge"
  | "measured_preference"
  | "measured_composite"
  | "measured_supporting"
  | "unmeasured";

export interface CapabilityAtlasRealmAssessment {
  domain: CapabilityDomainId;
  status: CapabilityAtlasEvidenceStatus;
  score: number;
  lowerBound: number;
  confidence: number;
  coverage: number;
  directCoverage: number;
  functionalCoverage: number;
  directFunctionalCoverage: number;
  stateOfArtCoverage: number;
  functionalStateOfArtCoverage: number;
  directFunctionalStateOfArtCoverage: number;
  evidenceCount: number;
  sourceCount: number;
  sourceIds: string[];
  benchmarkIds: string[];
  strongestEvidenceQuality?: CapabilityEvidenceReference["evidenceQuality"];
  benchmarkCostPerTaskUsd?: number;
  benchmarkTokensPerTask?: number;
  benchmarkCachedTokenPercent?: number;
  latestEvaluationDate?: string;
  qualificationNotes?: string[];
  evidence: CapabilityEvidenceReference[];
}

export interface CapabilityAtlasModel {
  modelId: string;
  baseModelId?: string;
  provider: string;
  displayName: string;
  executionSettings?: ModelExecutionSettings;
  supportedReasoningEfforts?: ReasoningEffort[];
  benchmarkVariant?: boolean;
  enabled: boolean;
  available: boolean;
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  pricingKnown: boolean;
  measuredRealmCount: number;
  functionalRealmCount: number;
  stateOfArtRealmCount: number;
  averageLowerBound: number;
  realms: CapabilityAtlasRealmAssessment[];
}

export interface CapabilityAtlasRealmSummary {
  domain: CapabilityDomainId;
  selectableModelCount: number;
  measuredModelCount: number;
  directFunctionalModelCount: number;
  stateOfArtModelCount: number;
  directFunctionalStateOfArtModelCount: number;
  independentlyCorroboratedModelCount: number;
  pricedMeasuredModelCount: number;
  exactConfigurationModelCount: number;
  benchmarkTaskCostModelCount: number;
  bestLowerBound: number;
  evidenceState: "missing" | "partial" | "direct_current";
}

export interface CapabilityAtlasSnapshot {
  generatedAt: string;
  domains: CapabilityDomainId[];
  modelCount: number;
  models: CapabilityAtlasModel[];
  realmSummaries: CapabilityAtlasRealmSummary[];
  warnings: string[];
}

export type RouteMeasurementStatus =
  | "locally_qualified"
  | "externally_supported"
  | "partially_measured"
  | "unmeasured";

export interface RouteMeasurementDecision {
  required: boolean;
  status: RouteMeasurementStatus;
  automaticEligible: boolean;
  minimumCoverage: number;
  observedCoverage: number;
  minimumDirectCoverage: number;
  observedDirectCoverage: number;
  minimumFunctionalCoverage: number;
  observedFunctionalCoverage: number;
  minimumDirectFunctionalCoverage: number;
  observedDirectFunctionalCoverage: number;
  minimumStateOfArtCoverage: number;
  observedStateOfArtCoverage: number;
  minimumFunctionalStateOfArtCoverage: number;
  observedFunctionalStateOfArtCoverage: number;
  minimumDirectFunctionalStateOfArtCoverage: number;
  observedDirectFunctionalStateOfArtCoverage: number;
  minimumConfidence: number;
  observedConfidence: number;
  minimumSourceCount: number;
  evidenceCount: number;
  sourceCount: number;
  rationale: string;
  overriddenByUser?: boolean;
}

export interface CapabilityDomainCoverage {
  domain: CapabilityDomainId;
  modelCount: number;
  routeEligibleModelCount?: number;
  observationCount: number;
  routeEligibleObservationCount: number;
  sourceCount?: number;
  benchmarkCount?: number;
  routeEligibleSourceCount?: number;
  routeEligibleBenchmarkCount?: number;
  directObservationCount?: number;
  evidenceStrength?:
    | "strong"
    | "moderate"
    | "weak"
    | "historical_only"
    | "missing";
  latestEvaluationDate?: string;
}

export interface CapabilityEvidenceSnapshot {
  generatedAt: string;
  sourceCount: number;
  activeSnapshotCount: number;
  observationCount: number;
  routeEligibleObservationCount: number;
  modelCount: number;
  sources: CapabilityEvidenceSource[];
  domainCoverage: CapabilityDomainCoverage[];
  uncoveredCoreDomains: CapabilityDomainId[];
  warnings: string[];
}

export interface CapabilityEvidenceBundle {
  schemaVersion: 1;
  generatedAt: string;
  sources: CapabilityEvidenceSource[];
  observations: CapabilityBenchmarkObservation[];
}

export interface ModelSelection {
  id: string;
  /** Provider model ID used on the wire; id remains the auditable route ID. */
  baseModelId?: string;
  provider: string;
  role: "primary" | "advisor" | "judge" | "synthesis";
  maxTokens?: number;
  executionSettings?: ModelExecutionSettings;
}

export type ModelProfileRole =
  | "cheap"
  | "mid"
  | "frontier"
  | "judge"
  | "completion";

export interface ModelReference {
  role: ModelProfileRole;
  id: string;
  provider?: string;
  label: string;
  source: "default" | "env" | "settings" | "catalog";
}

export interface RouteCostBreakdown {
  cashUsd: number;
  capacityOpportunityUnits: number;
  expectedTurns: number;
  expectedRetryFactor: number;
  verificationOverheadUsd: number;
  switchingCostUsd: number;
  effectiveRoutingCostUsd: number;
}

export interface RouteTokenEstimate {
  input: number;
  output: number;
  /** caller: explicit constraint; local_outcomes: median of recorded runs on this route; task_heuristic: fixed per-task-type guess. */
  source: "caller" | "local_outcomes" | "task_heuristic";
  sampleSize?: number;
}

export interface RouteCandidate {
  id: string;
  /** Ranked after every alternative: flagged by the user or declared by its provider. */
  deprioritized?: boolean;
  strategy: ExecutionStrategy;
  models: ModelSelection[];
  expectedSuccess: number;
  qualityLowerBound?: number;
  expectedCostUsd: number;
  expectedLatencyMs: number;
  approvalBurden: number;
  benchmarkProfileId?: string;
  evidenceLevel?:
    | "qualified_benchmark"
    | "local_outcomes"
    | "observed_benchmark"
    | "external_benchmark_prior"
    | "catalog_estimate"
    | "fallback_estimate";
  capabilityAssessment?: ModelCapabilityAssessment;
  measurement?: RouteMeasurementDecision;
  /** Task-level cost reported by applicable benchmark evidence, when known. */
  benchmarkCostPerTaskUsd?: number;
  /** Cost used to compare capability-per-dollar across otherwise eligible routes. */
  routingCostBasisUsd?: number;
  /** Known marginal cash treatment; subscription opportunity prices remain separate. */
  cashCostBasis?: "subscription_included";
  routingCostBasis?:
    | "local_benchmark_task"
    | "external_benchmark_task"
    | "request_token_estimate"
    | "local_outcome_tokens"
    | "subscription_opportunity_estimate";
  /**
   * Token volume this route is expected to consume. For subscription routes this is the
   * allowance-burn basis, since the marginal cash cost is $0.
   */
  expectedTokens?: RouteTokenEstimate;
  expectedCostPerSuccessUsd?: number;
  /** Effective cost divided by conservative capability score (lower is more cost-efficient). */
  costToScoreRatio?: number;
  /** Conservative capability score per effective dollar/compute unit (higher is more efficient). */
  scorePerDollar?: number;
  /** Penalty applied when a route over-provisions frontier/high-effort compute beyond task difficulty. */
  overkillPenalty?: number;
  costBreakdown?: RouteCostBreakdown;
  paretoOptimal?: boolean;
  eligible: boolean;
  rejectionReasons: string[];
  utility: number;
}

export interface BenchmarkScoreTableEntry {
  modelKey: string;
  provider: string;
  modelId: string;
  baseModelId?: string;
  displayName: string;
  reasoningEffort?: ReasoningEffort;
  category: CapabilityDomainId;
  benchmarkScore: number;
  confidenceLowerBound: number;
  coverage: number;
  effectiveCostUsd: number;
  effortComputeWeight: number;
  costToScoreRatio: number;
  scorePerDollar: number;
  overallPower: number;
  sourceIds: string[];
  benchmarkIds: string[];
}

export interface BenchmarkScoreTableSnapshot {
  version: 1;
  generatedAt: string;
  modelCount: number;
  categoryCount: number;
  categories: Record<string, BenchmarkScoreTableEntry[]>;
}

export interface RoutePlan {
  id: string;
  domain: TaskDomain;
  taskType: TaskType;
  riskLevel: RiskLevel;
  strategy: ExecutionStrategy;
  modelStrategy: ExecutionStrategy;
  models: ModelSelection[];
  maxBudgetUsd: number;
  confidenceTarget: number;
  requiredPowerFloor?: number;
  taskSizing?: Pick<EffortEstimate, "effortClass" | "difficultyTier" | "requiredPowerFloor" | "expectedInputTokens" | "expectedOutputTokens" | "environmentSignals" | "rationale">;
  contextStrategy: ContextStrategy;
  requiresApproval: boolean;
  benchmarkProfileUsed?: string;
  expectedQuality: number;
  expectedQualityLowerBound?: number;
  expectedCostUsd: number;
  costBreakdown?: RouteCostBreakdown;
  expectedLatencyMs: number;
  rationale: string;
  selectionObjective?: "lowest_expected_cost_per_verified_outcome" | OutcomeObjectiveDimension;
  selectionEvidence?: RouteCandidate["evidenceLevel"];
  routingCostBasisUsd?: number;
  routingCostBasis?: RouteCandidate["routingCostBasis"];
  cashCostBasis?: RouteCandidate["cashCostBasis"];
  capabilityRequirements?: CapabilityRequirement[];
  capabilityEvidenceUsed?: string[];
  measurement?: RouteMeasurementDecision;
  candidates: RouteCandidate[];
  shadowCandidates: string[];
  createdAt: string;
}

export type ExecutionPlan = RoutePlan;

export interface AdaptiveRoutingPreferences {
  /** Exact executable catalogue variant IDs; these are priors, not qualification. */
  routineModelId: string;
  reviewModelId: string;
}

export interface AdaptiveRoutingEnvelope {
  version: 1;
  provider: "codex";
  trustPreset: "read_only";
  paidApiBudgetUsd: 0;
  hash: string;
  routineCandidateId: string;
  reviewCandidateId: string;
  candidates: Array<{ candidateId: string; selection: ModelSelection }>;
  createdAt: string;
  approvedAt?: string;
}

export interface AdaptiveStepDecision {
  invocationId: string;
  sequence: number;
  lastSwitchSequence: number;
  candidateId: string;
  selection: ModelSelection;
  intent: "routine" | "review" | "repair" | "synthesis";
  trigger: string;
  evidenceIds: string[];
  changed: boolean;
  switchedBaseModel: boolean;
  reason: string;
  evidenceLevel: NonNullable<RouteCandidate["evidenceLevel"]>;
  qualification: "automatically_eligible" | "approved_exploration";
  measurementStatus?: RouteMeasurementDecision["status"];
  switchCost: {
    basis: "unmeasured_context_replay";
    estimatedReplayInputTokens: number;
    cacheReuse: "unknown";
  };
  createdAt: string;
}

export interface AdaptiveRoutingState {
  mode: "catalog_exploration";
  preferences?: AdaptiveRoutingPreferences;
  envelope?: AdaptiveRoutingEnvelope;
  lastDecision?: AdaptiveStepDecision;
  pendingEscalation?: string;
}

export interface FusionPanel {
  id: string;
  name: string;
  models: string[];
  judgeModel?: string;
  synthesisModel: string;
  maxBudgetUsd: number;
  confidenceTarget?: number;
  allowedTaskTypes: TaskType[];
  enabled: boolean;
  origin?: "configured" | "generated_benchmark";
  capabilityDomains?: CapabilityDomainId[];
  rationale?: string;
  generatedAt?: string;
}

export interface FusionPanelMemberEvidence {
  model: string;
  provider: string;
  aggregateLowerBound: number;
  coverage: number;
  strongestDomains: CapabilityDomainId[];
  weightedPriceIndex: number;
}

export interface FusionPanelProposal {
  panel: FusionPanel;
  taskType: TaskType;
  capabilityRequirements: CapabilityRequirement[];
  complementarityScore: number;
  expectedCapabilityLowerBound: number;
  expectedCoverage: number;
  estimatedPanelCostUsd: number;
  memberEvidence: FusionPanelMemberEvidence[];
  sourceIds: string[];
  benchmarkIds: string[];
  rationale: string;
  createdAt: string;
}

export interface RunBudget {
  maxCostUsd: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxTurns: number;
  maxToolCalls: number;
  maxWallTimeMs: number;
}

export interface SpendWindow {
  limitUsd: number;
  spentUsd: number;
  reservedUsd: number;
  remainingUsd: number;
  resetsAt: string;
}

export interface SpendSummary {
  currency: "USD";
  taskLimitUsd: number;
  daily: SpendWindow;
  monthly: SpendWindow;
  updatedAt: string;
}

export type RunStatus =
  | "queued"
  | "compiling"
  | "awaiting_spec_confirmation"
  | "planning"
  | "waiting_for_desktop"
  | "running"
  | "waiting_for_approval"
  | "paused"
  | "verifying"
  | "integrating"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskStatus = RunStatus;

/** A preregistered comparison identity, separate from the immutable source prompt. */
export interface ContextTrial {
  version: 1;
  registrationId: string;
  registrationSha256: string;
  algorithmSha256: string;
  arm: "direct-full-context" | "deterministic-retrieval" | "fixed-partitions" | "bounded-recursive";
  trialId: string;
  /** One explicit Codex subscription variant, including its reasoning effort. */
  modelId: string;
}

export interface AgentRun {
  continuation?: { version: 1; rootRunId: string; parentRunId: string; message: string; includedParentResult: boolean; parentResultSha256?: string };
  routingPreferences?: { domain?: TaskDomain; objective?: OutcomeObjectiveDimension; allowedProviders?: string[]; boundedChat?: boolean };
  admission?: WorkAdmissionReceipt;
  /** Adapter-scoped request identity; retries return the original run. */
  clientRequestId?: string;
  id: string;
  outcomeId?: string;
  workNodeId?: string;
  /** Durable parent relation for retries, plan handoffs, and replayed runs. */
  sourceRunId?: string;
  runPurpose?: "retry" | "plan_implementation" | "benchmark" | "followup";
  /** Durable ownership link used to recover or cancel only campaign-owned runs. */
  benchmarkCampaignId?: string;
  forkedFromEventSequence?: number;
  forkReason?: string;
  originalPrompt: string;
  workspacePath?: string;
  /** Explicit lack of project authority for prompt-only work; legacy runs omit this field. */
  workspaceAccess?: "none" | "selected";
  status: RunStatus;
  taskSpec?: TaskSpec;
  effortEstimate?: EffortEstimate;
  contextPlan?: ContextPlan;
  routePlan?: RoutePlan;
  capacityAdvice?: CapacityRouteAdvice;
  subscriptionReserveHold?: {
    provider: "codex" | "antigravity";
    observedAt: string;
    blockingWindowIds: string[];
    recheckAfter?: string;
    reason?: "reserve" | "usage_limit";
    awaitingExhaustedObservation?: boolean;
  };
  /** Only the failed sealed check at this durable invocation may be retried. */
  verificationHold?: {
    code: "DOCKER_UNAVAILABLE" | "IMAGE_UNAVAILABLE";
    invocationKey: string;
    state: "waiting" | "retrying" | "needs_review";
    attempts: number;
    retryAt: string;
    deadlineAt: string;
  };
  trustPreset: TrustPreset;
  environmentKind: EnvironmentKind;
  environmentPath?: string;
  integrationMode?: "manual" | "none";
  /** Runtime-issued host execution posture; never sourced from model arguments. */
  hostExecutionPolicy?: "sealed_only" | "supervised_local";
  forcedRoute?: { kind: "model" | "panel"; id: string; provider?: string };
  /** Off unless explicitly requested; its exact exploration scope requires approval. */
  adaptiveRouting?: AdaptiveRoutingState;
  /** Opt-in equal-budget context experiment; no adaptive route or hidden retries. */
  contextTrial?: ContextTrial;
  remoteNetworkApproved?: boolean;
  /** Exact, policy-bounded approvals that may be reused only within this run. */
  approvalGrants?: ApprovalGrant[];
  /** Durable native-tool batch resumed after pause, crash, or daemon restart. */
  pendingToolBatch?: ToolActionBatch;
  /** Measured request-context savings; never inferred from provider billing. */
  contextOptimization?: ContextOptimizationSummary;
  /** Latest policy-bounded model tool-schema selection. */
  toolSelection?: ToolSelectionSummary;
  /** Runtime-owned verification truth, including checks that were unavailable. */
  lastVerification?: RunVerificationSummary;
  currentStep?: string;
  budget: RunBudget;
  spendSummary?: SpendSummary;
  costUsd: number;
  inputTokens: number;
  /** Raw provider-reported input, including cache reads. */
  cachedInputTokens?: number;
  /** Provider-reported input that was not served from cache. */
  uncachedInputTokens?: number;
  /** Cache-aware input used for the run's hard token budget. */
  budgetedInputTokens?: number;
  outputTokens: number;
  turns: number;
  toolCalls: number;
  retryCount: number;
  controllerRole: AgentRole;
  activeRoles: AgentRole[];
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  error?: string;
  result?: string;
}

/** Backward-compatible task shape used by the existing mobile and workbench clients. */
export interface AgentTask extends AgentRun {
  prompt: string;
  plan?: RoutePlan;
}

export interface RunStep {
  id: string;
  runId: string;
  sequence: number;
  kind:
    | "compile"
    | "context"
    | "route"
    | "model"
    | "tool"
    | "approval"
    | "verification"
    | "integration"
    | "delegate";
  status: "pending" | "running" | "waiting" | "completed" | "failed" | "skipped";
  title: string;
  detail?: string;
  idempotencyKey: string;
  startedAt?: string;
  completedAt?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface RunEvent {
  id: string;
  runId: string;
  sequence: number;
  type: string;
  payload: Record<string, unknown>;
  timestamp: string;
}

export interface RunCheckpoint {
  id: string;
  runId: string;
  eventSequence: number;
  state: AgentRun;
  createdAt: string;
}

export interface RunConversationMessage {
  id: string;
  runId: string;
  outcomeId?: string;
  workNodeId?: string;
  channel: string;
  sequence: number;
  idempotencyKey: string;
  role: ProviderMessage["role"];
  content: string;
  /** Trusted runtime provenance; never inferred from text or model arguments. */
  contextKind?: "runtime_evidence";
  name?: string;
  toolCallId?: string;
  toolCalls?: ProviderToolCall[];
  model?: string;
  provider?: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface ModelCharge {
  id: string;
  runId: string;
  outcomeId?: string;
  workNodeId?: string;
  idempotencyKey: string;
  provider: string;
  model: string;
  role?: ModelSelection["role"];
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  uncachedInputTokens?: number;
  reasoningTokens?: number;
  costSource?: ProviderUsage["costSource"];
  createdAt: string;
}

export interface RunArtifact {
  id: string;
  runId: string;
  outcomeId?: string;
  workNodeId?: string;
  kind:
    | "prompt"
    | "context"
    | "model_response"
    | "tool_output"
    | "patch"
    | "verification"
    | "report";
  label: string;
  content?: string;
  filePath?: string;
  mimeType: string;
  sha256: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export type AgentAction =
  | {
      type: "tool";
      tool: ToolName;
      args: Record<string, unknown>;
      rationale: string;
      expectedEvidence: string;
    }
  | {
      type: "delegate";
      role: Exclude<AgentRole, "controller">;
      instruction: string;
      rationale: string;
    }
  | {
      type: "clarify";
      question: string;
      reason: string;
    }
  | {
      type: "patch";
      diff: string;
      rationale: string;
    }
  | {
      type: "replan";
      reason: string;
    }
  | {
      type: "finish";
      summary: string;
      confidence: number;
    };

export const TOOL_NAMES = [
  "list_files",
  "read_file",
  "retrieve_context",
  "write_file",
  "apply_diff",
  "execute_process",
  "run_terminal",
  "inspect_terminal_output",
  "search_workspace",
  "workspace_symbols",
  "diagnostics",
  "run_tests",
  "run_build",
  "run_lint",
  "git_status",
  "git_diff",
  "git_history",
  "git_blame",
  "web_fetch",
  "external_design_tool",
  "google_drive_pick",
  "google_drive_inspect",
  "google_drive_export",
  "google_drive_create",
  "google_drive_copy",
  "google_drive_rename",
  "google_drive_move",
  "google_docs_get",
  "google_docs_create",
  "google_docs_batch_update",
  "google_sheets_get",
  "google_sheets_batch_get",
  "google_sheets_update",
  "google_sheets_batch_update",
  "google_slides_get",
  "google_slides_create",
  "google_slides_batch_update",
  "google_slides_thumbnail",
  "google_calendar_freebusy",
  "google_calendar_get",
  "google_calendar_create",
  "google_calendar_update",
  "google_calendar_cancel",
  "google_tasks_list",
  "google_tasks_create",
  "google_tasks_update",
  "google_tasks_move",
  "google_tasks_complete",
  "gmail_compose_handoff",
  "run_sealed_program",
  "prepare_environment",
  "integrate_environment",
  "discard_environment"
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];
export type SideEffectClass =
  | "none"
  | "read_workspace"
  | "write_workspace"
  | "execute"
  | "network"
  | "credentials"
  | "publish"
  | "destructive"
  | "read_external"
  | "write_external"
  | "share_access"
  | "send_message"
  | "schedule_invite"
  | "trash_external"
  | "permanent_delete"
  | "model_egress"
  | "sealed_execute"
  | "host_execute";

export interface ToolDefinition {
  name: ToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  sideEffects: SideEffectClass[];
  minimumTrust: TrustPreset;
  approvalClass: "never" | "policy" | "always";
  timeoutMs: number;
  idempotent: boolean;
  controllerOnlyWrite: boolean;
  redactOutput: boolean;
}

export interface ToolInvocation {
  id: string;
  runId: string;
  outcomeId?: string;
  workNodeId?: string;
  stepId: string;
  tool: ToolName;
  args: Record<string, unknown>;
  idempotencyKey: string;
  definitionVersion: number;
  requestedBy: AgentRole;
  status:
    | "pending"
    | "awaiting_approval"
    | "running"
    | "completed"
    | "failed"
    | "cancelled";
  createdAt: string;
  completedAt?: string;
  result?: ToolResult;
}

export type ToolActionStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface QueuedToolAction {
  id: string;
  toolCallId: string;
  tool: ToolName;
  args: Record<string, unknown>;
  summary: string;
  phase: string;
  status: ToolActionStatus;
  createdAt: string;
  completedAt?: string;
  error?: string;
}

export interface ToolActionBatch {
  id: string;
  runId: string;
  turn: number;
  status: ToolActionStatus;
  actions: QueuedToolAction[];
  createdAt: string;
  completedAt?: string;
}

export interface ToolRequest {
  id: string;
  taskId: string;
  runId?: string;
  stepId?: string;
  idempotencyKey?: string;
  requestedBy?: AgentRole;
  tool: ToolName;
  args: Record<string, unknown>;
  summary: string;
  riskLevel: RiskLevel;
  trustPreset?: TrustPreset;
  requiresApproval: boolean;
  createdAt: string;
}

export interface ToolResult {
  requestId: string;
  taskId: string;
  ok: boolean;
  output: string;
  metadata?: Record<string, unknown>;
}

export interface PolicyContext {
  trustPreset: TrustPreset;
  riskLevel: RiskLevel;
  environmentKind: EnvironmentKind;
  tool: ToolDefinition;
  args: Record<string, unknown>;
  requestedBy: AgentRole;
}

export interface PolicyDecision {
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
  matchedRules: string[];
  effectiveTrust: TrustPreset;
}

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "cancelled";

export type ApprovalScope = "once" | "run";

export interface ApprovalGrant {
  id: string;
  scope: "run";
  tool: ToolName;
  fingerprint: string;
  summary: string;
  grantedAt: string;
}

export interface ApprovalRequest {
  id: string;
  taskId: string;
  runId?: string;
  outcomeId?: string;
  workNodeId?: string;
  externalActionPreviewId?: string;
  toolRequest: ToolRequest;
  status: ApprovalStatus;
  reason: string;
  preview?: string;
  previewArtifactId?: string;
  batchId?: string;
  batchIndex?: number;
  batchSize?: number;
  fingerprint?: string;
  scopeOptions?: ApprovalScope[];
  selectedScope?: ApprovalScope;
  cancelledReason?: string;
  feedback?: string;
  createdAt: string;
  decidedAt?: string;
}

export interface ApprovalDecision {
  approvalId: string;
  decision: "approved" | "rejected";
  scope?: ApprovalScope;
  actor: string;
  reason?: string;
  decidedAt: string;
}

export interface RunDetailsResponse {
  evidence?: WorkEvidenceRecord;
  runId: string;
  run: AgentTask;
  steps: RunStep[];
  events: RunEvent[];
  artifacts: RunArtifact[];
  messages: RunConversationMessage[];
  modelCharges: ModelCharge[];
  toolInvocations: ToolInvocation[];
  checkpoints: RunCheckpoint[];
}

/** @deprecated Use RunDetailsResponse. */
export type ActiveRunDetails = Omit<RunDetailsResponse, "run" | "artifacts" | "messages" | "checkpoints">;

export interface ExecutionEnvironment {
  id: string;
  kind: EnvironmentKind;
  runId: string;
  sourceWorkspacePath: string;
  workingPath: string;
  baseRef?: string;
  branchName?: string;
  status: "preparing" | "ready" | "integrating" | "completed" | "failed";
  createdAt: string;
}

export interface IntegrationPlan {
  runId: string;
  environmentId: string;
  sourcePath: string;
  targetPath: string;
  changedFiles: string[];
  patch: string;
  hasConflicts: boolean;
  strategy: "apply_patch" | "merge_commit" | "cherry_pick";
  requiresApproval: boolean;
}

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  uncachedInputTokens?: number;
  reasoningTokens?: number;
  costSource?:
    | "provider_reported"
    | "catalog_estimate"
    | "subscription_included"
    | "unknown";
}

export interface ProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Trusted runtime provenance; never inferred from text or model arguments. */
  contextKind?: "runtime_evidence";
  name?: string;
  toolCallId?: string;
  toolCalls?: ProviderToolCall[];
}

export interface ProviderToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
}

export interface ProviderJsonSchema {
  name: string;
  description?: string;
  schema: Record<string, unknown>;
  strict?: boolean;
}

export interface ProviderProgress {
  id: string;
  provider: string;
  model: string;
  text: string;
  phase: "commentary" | "partial_answer" | "message";
}

export interface ProviderRequest {
  /** User-visible provider messages; never reasoning or tool-output channels. */
  onProgress?: (update: ProviderProgress) => void;
  model: string;
  executionSettings?: ModelExecutionSettings;
  messages: ProviderMessage[];
  /** Workspace boundary for local execution-backed providers. */
  workspacePath?: string;
  maxTokens?: number;
  temperature?: number;
  responseFormat?: "text" | "json";
  responseJsonSchema?: ProviderJsonSchema;
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none" | "required";
  idempotencyKey?: string;
  cacheKey?: string;
  cacheTtl?: "5m" | "1h";
  signal?: AbortSignal;
}

export interface ProviderResponse {
  model: string;
  content: string;
  toolCalls?: ProviderToolCall[];
  usage: ProviderUsage;
  latencyMs: number;
  finishReason?: string;
  /** Individually metered calls that were combined into this response. */
  components?: ProviderResponseComponent[];
  raw?: unknown;
}

export interface ProviderResponseComponent {
  /** Auditable model reference requested by the route, including provider when present. */
  routeModel: string;
  /** Concrete model identifier returned by the provider. */
  model: string;
  role: ModelSelection["role"];
  usage: ProviderUsage;
  latencyMs: number;
}

export interface EmbeddingRequest {
  model: string;
  inputs: string[];
  signal?: AbortSignal;
}

export interface CompletionRequest {
  id: string;
  workspacePath?: string;
  languageId: string;
  filePath: string;
  prefix: string;
  suffix: string;
  cursorOffset: number;
  maxTokens: number;
  privacyClass: PrivacyClass;
  signal?: AbortSignal;
}

export interface CompletionCandidate {
  text: string;
  model: string;
  provider: string;
  score: number;
  latencyMs: number;
  totalCostUsd: number;
  cacheHit: boolean;
  /** Provider-reported or metered usage for the model call that produced this candidate. */
  usage?: ProviderUsage;
}

export type ProviderCredentialAccountState =
  | "free_tier"
  | "funded_or_unlimited"
  | "limit_reached"
  | "unknown";

/** A provider-authenticated account check that never contains credential material. */
export interface ProviderCredentialCheck {
  provider: string;
  valid: boolean;
  accountState: ProviderCredentialAccountState;
  creditLimitUsd?: number | null;
  creditRemainingUsd?: number | null;
  usageUsd?: number;
  usageDailyUsd?: number;
  usageWeeklyUsd?: number;
  usageMonthlyUsd?: number;
  message: string;
  checkedAt: string;
}

export interface ProviderAdapter {
  readonly id: string;
  /** Implement only when this adapter enforces read-only inference execution. */
  supportsReadOnlyExecution?(): boolean;
  /** Enforces included subscription use without metered API or credit fallback. */
  supportsSubscriptionOnlyExecution?(): boolean;
  isAvailable(): boolean;
  listModels(): Promise<ModelDescriptor[]>;
  complete(request: ProviderRequest): Promise<ProviderResponse>;
  verifyCredential?(): Promise<ProviderCredentialCheck>;
  embed?(request: EmbeddingRequest): Promise<number[][]>;
  completeFim?(request: CompletionRequest, model: string): Promise<CompletionCandidate[]>;
}

export interface ModelCatalogSnapshot {
  defaultProvider: string;
  defaults: Record<ModelProfileRole, ModelReference>;
  models: ModelDescriptor[];
  panels: FusionPanel[];
  guidance: string[];
  updatedAt: string;
}

export type GatewayMode = "shadow" | "route" | "passthrough";

export interface GatewayUsageObservation {
  id: string;
  source:
    | "gateway"
    | "completion"
    | "route_preview"
    | "pre_prompt_estimate"
    | "import"
    | "benchmark"
    | "manual"
    | "project";
  mode: GatewayMode;
  endpoint: string;
  requestedModel?: string;
  executedModel?: string;
  provider?: string;
  routePlanId?: string;
  taskType: TaskType;
  domain: TaskDomain;
  riskLevel: RiskLevel;
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  latencyMs: number;
  status: "completed" | "failed" | "shadow";
  error?: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export interface UsageImportRecord {
  id?: string;
  provider?: string;
  model: string;
  taskType?: TaskType;
  domain?: TaskDomain;
  riskLevel?: RiskLevel;
  inputTokens?: number;
  outputTokens?: number;
  totalCostUsd: number;
  latencyMs?: number;
  timestamp?: string;
  prompt?: string;
  metadata?: Record<string, unknown>;
}

export interface RoutePreviewRequest {
  allowedProviders?: string[];
  domainHint?: TaskDomain;
  objective?: OutcomeObjectiveDimension;
  workspaceId?: string;
  prompt?: string;
  messages?: ProviderMessage[];
  requestedModel?: string;
  maxBudgetUsd?: number;
  privacyClass?: PrivacyClass;
  applyCapacityRouting?: boolean;
  expectedTurns?: number;
  penalizeModelIds?: string[];
}

export interface PrePromptEstimateRequest {
  workspaceId?: string;
  prompt?: string;
  messages?: ProviderMessage[];
  requestedModel?: string;
  maxBudgetUsd?: number;
  privacyClass?: PrivacyClass;
}

export interface PrePromptEstimateResponse {
  taskSpec: TaskSpec;
  effortEstimate: EffortEstimate;
  contextPlan: ContextPlan;
  routePlan: RoutePlan;
  capacityAdvice?: CapacityRouteAdvice;
  requestedModel?: string;
  optimizationStage: "pre_prompt";
  promptOptimizationRecommended: boolean;
  subscriptionCapacityRecommended: boolean;
  generatedAt: string;
}

export interface RoutePreviewResponse {
  taskSpec: TaskSpec;
  effortEstimate?: EffortEstimate;
  contextPlan: ContextPlan;
  routePlan: RoutePlan;
  capacityAdvice?: CapacityRouteAdvice;
  requestedModel?: string;
  estimatedSavingsUsd?: number;
}

export interface SavingsOpportunity {
  id: string;
  kind:
    | "frontier_overuse"
    | "expensive_route"
    | "missing_benchmark"
    | "cache_opportunity"
    | "unclassified_usage";
  taskType: TaskType;
  model: string;
  observedCostUsd: number;
  estimatedAlternativeCostUsd: number;
  estimatedSavingsUsd: number;
  confidence: number;
  recommendation: string;
  sampleSize: number;
}

export interface SavingsReport {
  currency: "USD";
  totalRequests: number;
  totalSpendUsd: number;
  estimatedAvoidableWasteUsd: number;
  byTaskType: Array<{
    taskType: TaskType;
    requests: number;
    spendUsd: number;
    estimatedAvoidableWasteUsd: number;
  }>;
  opportunities: SavingsOpportunity[];
  generatedAt: string;
}

export interface GatewaySnapshot {
  openAiCompatibleBaseUrl: string;
  routePreviewEndpoint: string;
  usageImportEndpoint: string;
  savingsReportEndpoint: string;
  defaultMode: GatewayMode;
  availableModes: GatewayMode[];
  savingsReport: SavingsReport;
  recentObservations: GatewayUsageObservation[];
  updatedAt: string;
}

export type CapacitySourceKind =
  | "api_provider"
  | "subscription_seat"
  | "bundled_tool"
  | "local_model"
  | "enterprise_gateway"
  | "credit_pool";

export type CapacityIntegrationMode =
  | "direct_api"
  | "official_mcp"
  | "extension_bridge"
  | "assisted_saas"
  | "manual_import"
  | "admin_usage_import";

export type CapacityQuotaUnit =
  | "requests"
  | "credits"
  | "tokens"
  | "minutes"
  | "tasks"
  | "seat";

export interface CapacitySource {
  id: string;
  name: string;
  kind: CapacitySourceKind;
  integrationMode: CapacityIntegrationMode;
  provider?: string;
  planName?: string;
  seatOwner?: string;
  paidBy: "user" | "employer" | "team" | "unknown";
  monthlyCostUsd: number;
  monthlyQuota?: number;
  quotaUnit: CapacityQuotaUnit;
  resetDayOfMonth?: number;
  allowedTaskTypes: TaskType[];
  domains: TaskDomain[];
  privacyClass: PrivacyClass;
  supportsAutomation: boolean;
  canExecuteProgrammatically: boolean;
  humanInLoopRequired: boolean;
  enabled: boolean;
  notes?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CapacityPreset {
  id: string;
  name: string;
  description: string;
  badge?: string;
  source: Omit<Partial<CapacitySource>, "id" | "createdAt" | "updatedAt"> & {
    id?: string;
    name: string;
    kind: CapacitySourceKind;
    integrationMode: CapacityIntegrationMode;
    monthlyCostUsd: number;
    quotaUnit: CapacityQuotaUnit;
    allowedTaskTypes: TaskType[];
    domains: TaskDomain[];
    paidBy: CapacitySource["paidBy"];
    privacyClass: PrivacyClass;
    supportsAutomation: boolean;
    canExecuteProgrammatically: boolean;
    humanInLoopRequired: boolean;
  };
}

export interface CapacityUsageObservation {
  id: string;
  sourceId: string;
  sourceName?: string;
  sourceKind?: CapacitySourceKind;
  taskType: TaskType;
  domain: TaskDomain;
  unitsUsed: number;
  quotaUnit: CapacityQuotaUnit;
  equivalentCostUsd: number;
  directApiCostUsd?: number;
  outcome:
    | "accepted"
    | "completed"
    | "rejected"
    | "abandoned"
    | "unknown";
  userValueScore?: number;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export interface CapacityUsageImportRecord {
  id?: string;
  sourceId: string;
  taskType?: TaskType;
  domain?: TaskDomain;
  unitsUsed?: number;
  quotaUnit?: CapacityQuotaUnit;
  equivalentCostUsd?: number;
  directApiCostUsd?: number;
  outcome?: CapacityUsageObservation["outcome"];
  userValueScore?: number;
  timestamp?: string;
  prompt?: string;
  metadata?: Record<string, unknown>;
}

export interface CapacityRecommendation {
  id: string;
  kind:
    | "activate_underused_seat"
    | "route_api_to_existing_capacity"
    | "move_to_orchize_api_only"
    | "consolidate_duplicate_capacity"
    | "add_benchmark"
    | "official_integration_required"
    | "increase_adoption"
    | "rebalance_capacity_pace";
  severity: "info" | "opportunity" | "warning";
  title: string;
  recommendation: string;
  estimatedMonthlySavingsUsd: number;
  confidence: number;
  evidence: string[];
  sourceIds: string[];
  taskTypes: TaskType[];
}

export type CapacitySourceDisposition =
  | "prefer_existing_capacity"
  | "measure_more"
  | "api_only_candidate"
  | "api_only"
  | "disabled";

export type CapacityUsageState =
  | "known_available"
  | "known_exhausted"
  | "unknown_assumed_available"
  | "unmetered_or_unlimited";

export type CapacityUsageConfidence = "known" | "estimated" | "unknown";

export type CapacityWindowKind =
  | "rolling"
  | "weekly"
  | "monthly"
  | "unknown";

export type CapacityPaceStatus =
  | "underusing"
  | "on_pace"
  | "overusing"
  | "near_reset"
  | "exhausted"
  | "unknown";

export interface CapacityQuotaWindow {
  id: string;
  kind: CapacityWindowKind;
  usedPercent: number;
  remainingPercent: number;
  windowDurationMinutes?: number;
  resetsAt?: string;
  observedAt: string;
}

export interface CapacityPaceInference {
  status: CapacityPaceStatus;
  windowDurationMinutes?: number;
  usageConsumedPercent: number;
  elapsedPercent?: number;
  consumptionToTimeRatio?: number;
  projectedUsageAtResetPercent?: number;
  projectedUnusedPercent?: number;
  /** Linear extrapolation from observed quota and elapsed window, not token accounting. */
  projectedReserveAt?: string;
  hoursUntilReset?: number;
  confidence: CapacityUsageConfidence;
  recommendation: string;
}

export type CapacityNeedStatus =
  | "learning"
  | "active_demand"
  | "well_utilized"
  | "adoption_opportunity"
  | "api_candidate";

export interface CapacityNeedInference {
  status: CapacityNeedStatus;
  confidence: CapacityUsageConfidence;
  observedWindows: number;
  completedWindows: number;
  averagePeakUsagePercent?: number;
  currentUsagePercent?: number;
  recommendation: string;
  evidence: string[];
}

export type AntigravityQuotaPoolId = "gemini" | "claude_gpt" | "argon";

export interface CapacityQuotaPool {
  id: AntigravityQuotaPoolId | string;
  name: string;
  description?: string;
  windows: CapacityQuotaWindow[];
  fiveHourRemainingPercent?: number;
  weeklyRemainingPercent?: number;
  minRemainingPercent: number;
  resetsAt?: string;
  pace?: CapacityPaceInference;
}

export type CapacityProviderMeasurementStatus =
  | "connected"
  | "not_installed"
  | "not_authenticated"
  | "unavailable"
  | "error";

export interface CapacityProviderMeasurement {
  id: string;
  sourceId: string;
  provider: string;
  integrationId: string;
  status: CapacityProviderMeasurementStatus;
  planType?: string;
  windows: CapacityQuotaWindow[];
  pools?: CapacityQuotaPool[];
  selectedWindow?: CapacityQuotaWindow;
  pace?: CapacityPaceInference;
  windowPaces?: Array<{ windowId: string; pace: CapacityPaceInference }>;
  observedAt: string;
  errorCode?: string;
  message?: string;
}

export type CapacityUsageLeftSource =
  | "provider_api"
  | "codex_status"
  | "google_ai_status"
  | "admin_usage_import"
  | "manual_import"
  | "observed_outcomes"
  | "estimated_from_plan"
  | "unknown_assumed_available"
  | "unmetered"
  | "none";

export interface CapacitySourceUtilization {
  sourceId: string;
  sourceName: string;
  sourceKind: CapacitySourceKind;
  provider?: string;
  monthlyCostUsd: number;
  monthlyQuota?: number;
  quotaUnit: CapacityQuotaUnit;
  unitsUsedLast30Days: number;
  remainingUnits?: number;
  estimatedRemainingMeaningfulTasks?: number;
  usageLeftPercent?: number;
  usageLeftSource: CapacityUsageLeftSource;
  usageState: CapacityUsageState;
  usageConfidence: CapacityUsageConfidence;
  usedRatio?: number;
  quotaWindow?: CapacityQuotaWindow;
  pace?: CapacityPaceInference;
  windowPaces?: Array<{ windowId: string; pace: CapacityPaceInference }>;
  need?: CapacityNeedInference;
  underusedCommitmentUsd: number;
  observedDirectApiCostUsd: number;
  equivalentSubscriptionCostUsd: number;
  averageDirectApiCostUsd?: number;
  averageSubscriptionCostUsd?: number;
  measurementWindowDays: number;
  billingWindowsObserved: number;
  apiOnlyEvidenceSamples: number;
  apiOnlyEligibleAt?: string;
  apiOnlySavingsUsd: number;
  disposition: CapacitySourceDisposition;
  rationale: string;
  taskTypes: TaskType[];
}

export interface CapacityOptimizationPolicy {
  mode:
    | "subscription_first"
    | "balanced"
    | "orchize_api_only_candidate"
    | "orchize_api_only";
  recommendedDefault: "subscription_first" | "hybrid" | "orchize_api_only";
  meaningfulTaskDefault:
    | "existing_capacity_first"
    | "measure_then_decide"
    | "orchize_api_first";
  lookbackDays: number;
  confidence: number;
  rationale: string;
  subscriptionFirstTaskTypes: TaskType[];
  apiOnlyCandidateSourceIds: string[];
  existingCapacitySourceIds: string[];
  apiOnlyQualificationWindowDays: number;
  minimumApiOnlyEvidenceSamples: number;
  apiOnlyActiveSourceIds: string[];
  apiOnlyActivationWindowDays: number;
  minimumApiOnlyActivationEvidenceSamples: number;
}

export interface CapacityRouteSourceDetail {
  sourceId: string;
  sourceName: string;
  sourceKind: CapacitySourceKind;
  provider?: string;
  disposition: CapacitySourceDisposition;
  quotaUnit: CapacityQuotaUnit;
  monthlyQuota?: number;
  remainingUnits?: number;
  estimatedRemainingMeaningfulTasks?: number;
  usageLeftPercent?: number;
  usageLeftSource: CapacityUsageLeftSource;
  usageState: CapacityUsageState;
  usageConfidence: CapacityUsageConfidence;
  usedRatio?: number;
  quotaWindow?: CapacityQuotaWindow;
  pace?: CapacityPaceInference;
  windowPaces?: Array<{ windowId: string; pace: CapacityPaceInference }>;
  need?: CapacityNeedInference;
  monthlyCostUsd: number;
  canExecuteProgrammatically: boolean;
  humanInLoopRequired: boolean;
  apiOnlyEligibleAt?: string;
  apiOnlyEvidenceSamples: number;
  apiOnlySavingsUsd: number;
}

export type CapacitySubscriptionRecommendation =
  | "use_existing_capacity_for_meaningful_task"
  | "use_selected_subscription"
  | "use_api_because_low_value"
  | "use_api_to_preserve_capacity"
  | "use_api_because_exhausted"
  | "use_api_because_api_only_candidate"
  | "use_api_because_api_only_active"
  | "use_api_because_no_existing_capacity"
  | "measure_more";

export type CapacityApiOnlyPromotionStatus =
  | "not_applicable"
  | "watching"
  | "candidate"
  | "active";

export interface CapacitySubscriptionAwareness {
  stage: "pre_prompt_capacity_gate";
  knownProvider: boolean;
  provider?: string;
  sourceId?: string;
  sourceName?: string;
  sourceKind?: CapacitySourceKind;
  usageState: CapacityUsageState | "none";
  usageConfidence: CapacityUsageConfidence | "none";
  usageLeftSummary: string;
  usageLeftPercent?: number;
  usageLeftSource: CapacityUsageLeftSource;
  estimatedRemainingMeaningfulTasks?: number;
  quotaWindow?: CapacityQuotaWindow;
  pace?: CapacityPaceInference;
  need?: CapacityNeedInference;
  recommendation: CapacitySubscriptionRecommendation;
  apiOnlyPromotionStatus: CapacityApiOnlyPromotionStatus;
  apiOnlyEvidenceSamples: number;
  apiOnlyQualificationWindowDays: number;
  apiOnlyEligibleAt?: string;
  rationale: string;
}

export type CapacityAutopilotMode =
  | "learning"
  | "subscription_first"
  | "api_first"
  | "hybrid";

export type CapacityAutopilotAction =
  | "discover_capacity"
  | "use_existing_paid_capacity"
  | "package_human_handoff"
  | "run_official_integration"
  | "use_orchize_api_route"
  | "measure_then_decide";

export interface CapacityAutopilotDecision {
  stage: "global_capacity_policy" | "pre_prompt_task_gate";
  mode: CapacityAutopilotMode;
  action: CapacityAutopilotAction;
  userEffort:
    | "none"
    | "approval_only"
    | "handoff_required"
    | "optional_setup"
    | "policy_required";
  requiresManualUsageInput: false;
  sourceId?: string;
  sourceName?: string;
  provider?: string;
  confidence: number;
  summary: string;
  rationale: string;
  nextAction: string;
  evidence: string[];
  safeguards: string[];
}

export interface CapacityRouteAdvice {
  id: string;
  decision:
    | "existing_capacity_first"
    | "api_route"
    | "api_only_candidate"
    | "orchize_api_only"
    | "measure_more";
  taskType: TaskType;
  domain: TaskDomain;
  meaningfulTask: boolean;
  policyMode: CapacityOptimizationPolicy["mode"];
  recommendedDefault: CapacityOptimizationPolicy["recommendedDefault"];
  sourceIds: string[];
  sourceNames: string[];
  sourceDetails: CapacityRouteSourceDetail[];
  subscriptionAwareness: CapacitySubscriptionAwareness;
  routeCanExecuteProgrammatically: boolean;
  humanInLoopRequired: boolean;
  estimatedApiCostUsd: number;
  estimatedExistingCapacityMarginalCostUsd: number;
  confidence: number;
  autopilot: CapacityAutopilotDecision;
  title: string;
  rationale: string;
  recommendedAction: string;
  createdAt: string;
}

export interface CapacityHandoffPackageRequest {
  prompt: string;
  sourceId?: string;
  requestedModel?: string;
  maxBudgetUsd?: number;
  privacyClass?: PrivacyClass;
}

export interface CapacityHandoffPackage {
  id: string;
  sourceId: string;
  sourceName: string;
  sourceKind: CapacitySourceKind;
  provider?: string;
  integrationMode: CapacityIntegrationMode;
  handoffMode: "human_in_loop" | "official_integration" | "programmatic";
  taskType: TaskType;
  domain: TaskDomain;
  riskLevel: RiskLevel;
  originalPrompt: string;
  optimizedPrompt: string;
  usageLeftSummary: string;
  apiFallbackAvailable: boolean;
  expectedApiFallbackCostUsd: number;
  capabilityPerDollarRationale: string;
  checklist: string[];
  outcomeOptions: Array<CapacityUsageObservation["outcome"]>;
  capacityAdvice: CapacityRouteAdvice;
  createdAt: string;
}

export interface CapacityHandoffOutcomeRequest {
  packageId: string;
  sourceId: string;
  taskType?: TaskType;
  domain?: TaskDomain;
  prompt?: string;
  unitsUsed?: number;
  quotaUnit?: CapacityQuotaUnit;
  equivalentCostUsd?: number;
  directApiCostUsd?: number;
  outcome: CapacityUsageObservation["outcome"];
  userValueScore?: number;
  notes?: string;
  metadata?: Record<string, unknown>;
}

export interface CapacityHandoffOutcomeResponse {
  observation: CapacityUsageObservation;
  capacity: CapacitySnapshot;
}

export interface CapacityMetricSnapshot {
  totalSources: number;
  enabledSources: number;
  totalMonthlyCommittedUsd: number;
  measuredMonthlyUsageUnits: number;
  underusedMonthlyCommitmentUsd: number;
  gatewaySpendUsd: number;
  estimatedApiDisplacementUsd: number;
  estimatedMonthlySavingsUsd: number;
  adoptionScore: number;
  coverageByTaskType: Array<{
    taskType: TaskType;
    sourceCount: number;
    observedUses: number;
  }>;
}

export interface CapacityProofStatement {
  claim: string;
  currentEvidence: string;
  requiredEvidence: string;
  scalableBecause: string;
}

export interface CapacityLearningSnapshot {
  mode:
    | "needs_signal"
    | "learning"
    | "subscription_first"
    | "orchize_api_only";
  automaticDefault:
    | "observe_first"
    | "existing_capacity_for_meaningful_tasks"
    | "orchize_api_for_meaningful_tasks"
    | "hybrid";
  confidence: number;
  observedRoutePreviews: number;
  observedExecutedRequests: number;
  observedCapacityUses: number;
  learnedTaskTypes: TaskType[];
  userBurden: "none" | "low" | "manual_import_optional";
  nextAutomaticAction: string;
  evidence: string[];
}

export type OrchizeEdition = "user" | "enterprise";

export interface OrchizeProductIdentity {
  name: "Orchize.ai";
  edition: OrchizeEdition;
  tierLabel: "Orchize User" | "Orchize Enterprise";
}

export interface CapacitySnapshot {
  product: OrchizeProductIdentity;
  presets: CapacityPreset[];
  sources: CapacitySource[];
  recentUsage: CapacityUsageObservation[];
  providerMeasurements?: CapacityProviderMeasurement[];
  utilization: CapacitySourceUtilization[];
  optimizationPolicy: CapacityOptimizationPolicy;
  recommendations: CapacityRecommendation[];
  metrics: CapacityMetricSnapshot;
  learning: CapacityLearningSnapshot;
  autopilot: CapacityAutopilotDecision;
  proof: CapacityProofStatement[];
  updatedAt: string;
}

export type ProviderConnectionStatus =
  | "missing"
  | "configured"
  | "connected"
  | "test_failed";

export interface ProviderConnection {
  provider: string;
  label: string;
  status: ProviderConnectionStatus;
  credentialSource:
    | "environment"
    | "desktop_secret_storage"
    | "router_local_secret"
    | "router_memory"
    | "local_endpoint"
    | "codex_cli_login"
    | "antigravity_cli_login"
    | "missing";
  configured: boolean;
  available: boolean;
  executionReady: boolean;
  requiresSmokeTest: boolean;
  modelsDiscovered: number;
  supportsApiExecution: boolean;
  supportsSubscriptionCapacity: boolean;
  setupMode:
    | "not_required"
    | "desktop"
    | "mobile_session"
    | "local_endpoint"
    | "codex_login"
    | "antigravity_login";
  endpointUrl?: string;
  credentialVerified?: boolean;
  accountState?: ProviderCredentialAccountState;
  creditLimitUsd?: number | null;
  creditRemainingUsd?: number | null;
  usageUsd?: number;
  lastTestedAt?: string;
  lastLatencyMs?: number;
  lastError?: string;
  readinessBlocker?:
    | "ready"
    | "quota_exhausted"
    | "missing_credential"
    | "missing_endpoint"
    | "cli_missing"
    | "login_required"
    | "execution_boundary_unverified"
    | "smoke_test_required"
    | "test_failed"
    | "mock_only";
  diagnosticSummary?: string;
  requiredEnvVars?: string[];
  nextAction?: string;
  notes: string[];
}

export interface ProviderConnectionTestResult {
  provider: string;
  ok: boolean;
  model?: string;
  latencyMs: number;
  estimatedCostUsd: number;
  message: string;
  testedAt: string;
  credentialCheck?: ProviderCredentialCheck;
}

export type ProviderCredentialDetectionConfidence =
  | "high"
  | "likely"
  | "selected"
  | "unknown";

export interface ProviderCredentialDetection {
  provider?: string;
  label: string;
  confidence: ProviderCredentialDetectionConfidence;
  reason: string;
  candidateProviders: string[];
}

export interface ProviderQuickConnectRequest {
  apiKey: string;
  provider?: string | "auto";
}

export interface ProviderQuickConnectResult {
  ok: boolean;
  provider: string;
  providerLabel: string;
  detection: ProviderCredentialDetection;
  test: ProviderConnectionTestResult;
  connection: ProviderConnection;
  connections: ProviderConnection[];
  credentialStored: boolean;
  storage: "encrypted_local_secret";
  modelsDiscovered: number;
  automaticRoutingReady: boolean;
  nextAction: string;
}

export interface ProviderEnvImportCandidate {
  id: string;
  path: string;
  providerKeyNames: string[];
  providers: string[];
  source: "cwd" | "workspace" | "data_dir_parent" | "parent" | "home" | "configured";
}

export interface ProviderEnvImportResult {
  candidate: ProviderEnvImportCandidate;
  importedProviders: string[];
  importedKeyNames: string[];
  testResults: ProviderConnectionTestResult[];
  connections: ProviderConnection[];
  setupDiagnostics: ProviderSetupDiagnostics;
}

export interface OnboardingStep {
  id:
    | "connect_real_provider"
    | "add_existing_capacity"
    | "create_first_project"
    | "approve_safe_write"
    | "record_finops_evidence";
  title: string;
  status: "complete" | "current" | "pending" | "warning";
  description: string;
  actionLabel?: string;
  targetSection?: string;
  evidence: string[];
}

export interface OnboardingSnapshot {
  complete: boolean;
  readinessScore: number;
  readyForRealModels: boolean;
  readyForRealExecution: boolean;
  readyForModelGeneratedProjects: boolean;
  readyForFinOps: boolean;
  readyToBuild: boolean;
  providerConnections: ProviderConnection[];
  steps: OnboardingStep[];
  recommendedNextAction: string;
  updatedAt: string;
}

export interface ProviderSetupDiagnostics {
  processCwd: string;
  workspacePath?: string;
  dataDir: string;
  envFilePath: string;
  envFileExists: boolean;
  envFileProviderKeys: string[];
  processEnvProviderKeys: string[];
  routerLocalSecretProviders: string[];
  envImportCandidates: ProviderEnvImportCandidate[];
  realProviderReady: boolean;
  configuredButUntestedProviders: string[];
  missingProviderEnvVars: string[];
  recommendedAction: string;
  warnings: string[];
  updatedAt: string;
}

export type ReadinessProofStatus = "passed" | "warning" | "blocked";

export interface ReadinessProofCheck {
  id:
    | "real_model_execution"
    | "deterministic_build"
    | "write_approval_path"
    | "project_preview"
    | "finops_logging"
    | "capacity_policy";
  title: string;
  status: ReadinessProofStatus;
  evidence: string[];
  requiredAction?: string;
  targetSection?: string;
}

export interface ReadinessProofSnapshot {
  overallStatus: ReadinessProofStatus;
  readyForSoloProjectBuild: boolean;
  readyForRealModelBuild: boolean;
  readyForPhoneDemo: boolean;
  checks: ReadinessProofCheck[];
  generatedAt: string;
}

export type WorkspaceSource = "desktop" | "mobile_path" | "cli" | "startup";
export type WorkspaceStatus = "available" | "missing" | "inaccessible";
export type WorkspaceKind = "git_repository" | "folder";
export type WorkspaceScope = "repository_root" | "subdirectory" | "folder";

export interface WorkspaceCommand {
  kind: "test" | "build" | "lint";
  executable: string;
  args: string[];
  source: string;
}

export interface WorkspaceGitInfo {
  root: string;
  branch?: string;
  head?: string;
  dirty?: boolean;
}

/** A durable, user-authorized local directory that Orchize may work inside. */
export interface WorkspaceRecord {
  id: string;
  name: string;
  path: string;
  kind: WorkspaceKind;
  scope: WorkspaceScope;
  source: WorkspaceSource;
  status: WorkspaceStatus;
  isActive: boolean;
  git?: WorkspaceGitInfo;
  languages: string[];
  manifests: string[];
  commands: WorkspaceCommand[];
  fileCount: number;
  scanLimitReached: boolean;
  sensitiveFileCount: number;
  attachedAt: string;
  lastOpenedAt: string;
  lastInspectedAt: string;
}

export interface WorkspaceAttachRequest {
  path: string;
  name?: string;
  makeActive?: boolean;
}

export interface WorkspaceSnapshot {
  activeWorkspaceId?: string;
  activeWorkspacePath?: string;
  desktopWorkspacePath?: string;
  workspaces: WorkspaceRecord[];
  updatedAt: string;
}

export type WorkspaceEntryKind = "directory" | "file";

export interface WorkspaceDirectoryEntry {
  name: string;
  path: string;
  kind: WorkspaceEntryKind;
  sizeBytes?: number;
  modifiedAt?: string;
  sensitive: boolean;
  generated: boolean;
}

export interface WorkspaceDirectoryListing {
  workspaceId: string;
  workspaceName: string;
  workspacePath: string;
  path: string;
  parentPath?: string;
  entries: WorkspaceDirectoryEntry[];
  truncated: boolean;
}

export interface WorkspaceFilePreview {
  workspaceId: string;
  workspaceName: string;
  path: string;
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  mimeType: string;
  content?: string;
  binary: boolean;
  truncated: boolean;
}

export type ProjectTemplate = "static_web_app" | "node_cli" | "docs_project";
export type ProjectGenerationMode = "deterministic_scaffold" | "model_generated";

export interface ProjectBuildRequest {
  name: string;
  description?: string;
  template?: ProjectTemplate;
  generationMode?: ProjectGenerationMode;
  workspacePath?: string;
  maxBudgetUsd?: number;
  forcedRoute?: { kind: "model" | "panel"; id: string; provider?: string };
}

export interface ProjectAutopilotRequest {
  prompt: string;
  workspacePath?: string;
  maxBudgetUsd?: number;
  forcedRoute?: { kind: "model" | "panel"; id: string; provider?: string };
}

export interface ProjectAutopilotDecision {
  projectLike: boolean;
  name: string;
  template: ProjectTemplate;
  generationMode: ProjectGenerationMode;
  realProviderReady: boolean;
  reason: string;
}

export interface ProjectAutopilotResponse {
  task: AgentTask;
  approval: ApprovalRequest;
  plan: ProjectBuildPlan;
  autopilot: ProjectAutopilotDecision;
}

export interface ProjectBuildFile {
  path: string;
  content: string;
  purpose: string;
}

export interface ProjectBuildPlan {
  id: string;
  taskId: string;
  name: string;
  description: string;
  template: ProjectTemplate;
  generationMode?: ProjectGenerationMode;
  workspacePath: string;
  targetDirectory: string;
  files: ProjectBuildFile[];
  estimatedCostUsd: number;
  routeStrategy: ExecutionStrategy;
  routePlan?: RoutePlan;
  effortEstimate?: EffortEstimate;
  capacityAdvice?: CapacityRouteAdvice;
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
  finopsObservationId?: string;
  proof: string[];
  createdAt: string;
}

export interface ProjectIterationRequest {
  taskId: string;
  instruction: string;
  generationMode?: ProjectGenerationMode;
  maxBudgetUsd?: number;
  forcedRoute?: { kind: "model" | "panel"; id: string; provider?: string };
}

export interface ProjectIterationFileChange {
  path: string;
  action: "create" | "replace";
  content: string;
  purpose: string;
}

export interface ProjectIterationPlan {
  id: string;
  taskId: string;
  sourceTaskId: string;
  instruction: string;
  projectDirectory: string;
  summary: string;
  changes: ProjectIterationFileChange[];
  routePlan: RoutePlan;
  effortEstimate: EffortEstimate;
  capacityAdvice?: CapacityRouteAdvice;
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
  finopsObservationId: string;
  proof: string[];
  createdAt: string;
}

export interface ProjectFinopsRecord {
  observationId: string;
  taskId?: string;
  sourceTaskId?: string;
  projectDirectory?: string;
  endpoint: string;
  provider?: string;
  model?: string;
  requestedModel?: string;
  routeStrategy?: ExecutionStrategy;
  generationMode?: ProjectGenerationMode;
  taskType: TaskType;
  domain: TaskDomain;
  riskLevel: RiskLevel;
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  routeExpectedCostUsd?: number;
  estimatedBaselineCostUsd?: number;
  estimatedSavingsUsd: number;
  capabilityPerDollarScore: number;
  finopsMethod:
    | "actual_cost"
    | "deterministic_vs_api_baseline"
    | "route_expected_vs_actual";
  finopsConfidence: "measured" | "estimated" | "heuristic";
  latencyMs: number;
  approvalStatus?: string;
  workflowStatus?: string;
  verificationPassed?: boolean;
  capabilityPerDollarLabel: string;
  timestamp: string;
}

export interface ProjectProofSummary {
  taskId: string;
  title: string;
  status: RunStatus;
  projectDirectory?: string;
  pendingApprovalId?: string;
  generationMode?: ProjectGenerationMode;
  routeStrategy?: ExecutionStrategy;
  provider?: string;
  model?: string;
  fileCount: number;
  totalCostUsd: number;
  estimatedSavingsUsd: number;
  capabilityPerDollarScore: number;
  capabilityPerDollarLabel: string;
  verificationPassed?: boolean;
  previewAvailable: boolean;
  latestFinopsObservationId?: string;
  proof: string[];
  updatedAt: string;
}

export interface ProjectBuildSnapshot {
  pendingApprovals: ApprovalRequest[];
  recentTasks: AgentTask[];
  recentIterations?: AgentTask[];
  finopsRecords?: ProjectFinopsRecord[];
  proofs?: ProjectProofSummary[];
  updatedAt: string;
}

export type ProofRunKind = "solo_project_build" | "real_model_project_build";

export interface ProofRunStartResponse {
  kind: ProofRunKind;
  blocked?: false;
  task: AgentTask;
  approval: ApprovalRequest;
  plan: ProjectBuildPlan;
  finopsRecord?: ProjectFinopsRecord;
  nextAction: string;
  createdAt: string;
}

export interface ProofRunBlockerDetail {
  provider: string;
  label: string;
  status: ProviderConnectionStatus;
  readinessBlocker?: ProviderConnection["readinessBlocker"];
  diagnosticSummary?: string;
  requiredEnvVars?: string[];
  nextAction?: string;
}

export interface ProofRunBlockedResponse {
  kind: ProofRunKind;
  blocked: true;
  readyForRealExecution: false;
  blockers: ProofRunBlockerDetail[];
  nextAction: string;
  createdAt: string;
}

export type ProofRunResponse =
  | ProofRunStartResponse
  | ProofRunBlockedResponse;

export type ExternalToolKind =
  | "codex_skill"
  | "mcp_server"
  | "component_registry"
  | "cli"
  | "web_app";

export interface ExternalToolCommand {
  executable: string;
  args: string[];
  env?: string[];
  requiresApproval: boolean;
  sideEffects: SideEffectClass[];
  description: string;
}

export interface ExternalToolDescriptor {
  id: string;
  name: string;
  kind: ExternalToolKind;
  homepage: string;
  description: string;
  status:
    | "installed"
    | "available"
    | "manual_setup_required"
    | "requires_api_key"
    | "planned";
  categories: string[];
  capabilities: string[];
  allowedActions: string[];
  requiresNetwork: boolean;
  requiredSecrets?: string[];
  commands?: ExternalToolCommand[];
  mcpConfigToml?: string;
  notes: string[];
}

export interface ExternalToolCatalogSnapshot {
  tools: ExternalToolDescriptor[];
  updatedAt: string;
}

export interface BenchmarkTask {
  id: string;
  name: string;
  taskType: TaskType;
  prompt: string;
  expectedIncludes?: string[];
  expectedExact?: string;
  maxScore?: number;
  metadata?: Record<string, unknown>;
}

export interface BenchmarkSuite {
  name: string;
  description: string;
  tasks: BenchmarkTask[];
}

export interface BenchmarkRepository {
  kind: "fixture" | "git";
  path?: string;
  url?: string;
  ref?: string;
  sha256?: string;
}

export interface BenchmarkOracle {
  kind: "command" | "files" | "judge" | "static_analysis";
  command?: { executable: string; args: string[] };
  expectedExitCode?: number;
  allowedFiles?: string[];
  requiredFiles?: string[];
  rubric?: string;
  judgeModel?: string;
  weight: number;
}

export interface BenchmarkCase {
  id: string;
  taskSpec: TaskSpec;
  repository: BenchmarkRepository;
  setupCommands: Array<{ executable: string; args: string[] }>;
  allowedScope: string[];
  oracles: BenchmarkOracle[];
  timeoutMs: number;
}

export interface BenchmarkSuiteV2 {
  schemaVersion: 2;
  id: string;
  name: string;
  description: string;
  cases: BenchmarkCase[];
  harnessVersion: string;
  createdAt: string;
  defaultPriority?: number;
  /** Regression suites remain runnable by ID but stay out of the default UI. */
  visibility?: "default" | "advanced" | "regression";
  runtimeRequirements?: {
    executables?: string[];
    containerImage?: string;
    notes?: string;
  };
}

export interface BenchmarkOracleResult {
  kind: BenchmarkOracle["kind"];
  passed: boolean;
  supported: boolean;
  score: number;
  weight: number;
  durationMs: number;
  output: string;
}

export type BenchmarkEconomicCostBasis =
  | "provider_reported"
  | "catalog_estimate"
  | "local_compute_estimate"
  | "subscription_capacity_estimate"
  | "legacy_incremental_spend"
  | "mixed"
  | "unknown";

export interface BenchmarkObservation {
  id: string;
  campaignId?: string;
  suiteId: string;
  caseId: string;
  runId?: string;
  taskType: TaskType;
  /**
   * Exact capability realms exercised by this case. Functional outcomes are
   * grouped by this signature so evidence from one language or subject cannot
   * silently qualify a route for another.
   */
  capabilityDomains?: CapabilityDomainId[];
  modelOrPanel: string;
  strategy: ExecutionStrategy;
  contextStrategies: ContextStrategy[];
  contextEstimatedTokensSaved?: number;
  contextMessagesChanged?: number;
  contextRetrievalTickets?: number;
  toolSchemasSelected?: number;
  toolSchemaCharactersSaved?: number;
  providerSequence: string[];
  agentRoles: AgentRole[];
  inputTokens: number;
  outputTokens: number;
  /** Incremental provider spend. Kept separate from fixed-capacity economics. */
  incrementalCostUsd?: number;
  /** Comparable task economics used by capability-per-dollar routing. */
  economicCostUsd?: number;
  economicCostBasis?: BenchmarkEconomicCostBasis;
  /** What the same measured token use would cost through a configured API comparator. */
  apiEquivalentCostUsd?: number;
  costAssumptions?: string[];
  totalCostUsd: number;
  latencyMs: number;
  turns: number;
  toolCalls: number;
  approvals: number;
  retries: number;
  passFail: boolean;
  score: number;
  verificationFailures: number;
  /** False when infrastructure, cancellation, or unsupported verification made the result non-attributable to the route. */
  evidenceEligible?: boolean;
  evidenceExclusionReason?: string;
  environmentHash: string;
  promptHash: string;
  modelHash: string;
  harnessVersion: string;
  setupPassed?: boolean;
  scopePassed?: boolean;
  changedFiles?: string[];
  setupResults?: BenchmarkOracleResult[];
  oracleResults?: BenchmarkOracleResult[];
  notes?: string;
  timestamp: string;
}

export interface BenchmarkResult {
  id: string;
  benchmarkName: string;
  taskId: string;
  taskType: TaskType;
  modelOrPanel: string;
  strategy: ExecutionStrategy;
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  latencyMs: number;
  passFail: boolean;
  score: number;
  judgeModel?: string;
  notes?: string;
  timestamp: string;
}

export interface BenchmarkProfile {
  id: string;
  name: string;
  taskType: TaskType;
  /**
   * Capability signature shared by every functional observation in this
   * profile. An empty value denotes legacy task-type-only evidence.
   */
  capabilityDomains?: CapabilityDomainId[];
  modelOrPanel: string;
  strategy: ExecutionStrategy;
  /** Newest execution-harness cohort used to calculate this profile. */
  harnessVersion?: string;
  successRate: number;
  successLowerBound: number;
  averageScore: number;
  averageCostUsd: number;
  medianCostUsd: number;
  averageIncrementalCostUsd?: number;
  medianIncrementalCostUsd?: number;
  averageApiEquivalentCostUsd?: number;
  medianApiEquivalentCostUsd?: number;
  economicCostBases?: BenchmarkEconomicCostBasis[];
  p50LatencyMs: number;
  p95LatencyMs: number;
  averageLatencyMs: number;
  capabilityPerDollar: number;
  sampleSize: number;
  distinctCases?: number;
  pricedSampleSize?: number;
  economicSampleSize?: number;
  evidenceSource?: "functional_v2" | "smoke_legacy";
  qualificationStatus?: "qualified" | "learning" | "smoke_only";
  qualificationReason?: string;
  usableByRouter: boolean;
  updatedAt: string;
}

export interface RunForkOptions {
  prompt?: string;
  reason?: string;
  fromEventSequence?: number;
  reuseTaskSpec?: boolean;
  trustPreset?: TrustPreset;
  forcedRoute?: { kind: "model" | "panel"; id: string; provider?: string };
  budget?: Partial<RunBudget>;
}

export interface RunComparisonMetrics {
  runId: string;
  status: RunStatus;
  verified: boolean;
  route: string;
  strategy?: ExecutionStrategy;
  costUsd: number;
  inputTokens: number;
  budgetedInputTokens: number;
  outputTokens: number;
  turns: number;
  toolCalls: number;
  retries: number;
  durationMs?: number;
  contextEstimatedTokensSaved: number;
  toolSchemaCharactersSaved: number;
  artifactCounts: Partial<Record<RunArtifact["kind"], number>>;
  resultSha256?: string;
}

export interface RunComparison {
  baseline: RunComparisonMetrics;
  candidate: RunComparisonMetrics;
  lineageRelated: boolean;
  winner: "baseline" | "candidate" | "inconclusive";
  rationale: string[];
  deltas: {
    costUsd: number;
    inputTokens: number;
    budgetedInputTokens: number;
    outputTokens: number;
    turns: number;
    toolCalls: number;
    retries: number;
    durationMs?: number;
    contextEstimatedTokensSaved: number;
    toolSchemaCharactersSaved: number;
  };
  resultChanged: boolean;
  createdAt: string;
}

export interface OptimizationProofRoute {
  modelOrPanel: string;
  strategy: ExecutionStrategy;
  sampleSize: number;
  economicSampleSize?: number;
  distinctCases: number;
  successRate: number;
  successLowerBound: number;
  /** Median comparable economic cost, not necessarily incremental API spend. */
  medianCostUsd: number;
  medianIncrementalCostUsd?: number;
  medianApiEquivalentCostUsd?: number;
  economicCostBases?: BenchmarkEconomicCostBasis[];
  expectedCostPerVerifiedOutcomeUsd?: number;
}

export interface OptimizationProof {
  taskType: TaskType;
  status: "unmeasured" | "collecting" | "qualified" | "inconclusive";
  pairedCases: number;
  routeCount: number;
  baseline?: OptimizationProofRoute;
  selectedRoute?: OptimizationProofRoute;
  estimatedSavingsPercent?: number;
  qualityDeltaPercentagePoints?: number;
  claim: string;
  blockers: string[];
}

export interface BenchmarkCalibrationTarget {
  kind: "model" | "panel";
  id: string;
  role: "cheap_candidate" | "strong_reference" | "fusion_candidate";
  label: string;
  provider?: string;
  selectionEvidence?:
    | "third_party_capability"
    | "catalog_proxy"
    | "configured_panel"
    | "generated_complementary_panel"
    | "generated_exploratory_panel";
  capabilityLowerBound?: number;
  capabilityCoverage?: number;
  capabilitySourceIds?: string[];
  capabilityBenchmarkIds?: string[];
  panelProposal?: FusionPanelProposal;
}

export interface BenchmarkCalibrationPlan {
  suiteId?: string;
  suiteName?: string;
  taskType?: TaskType;
  caseCount: number;
  targets: BenchmarkCalibrationTarget[];
  totalRuns: number;
  maxBudgetUsd: number;
  perRunBudgetUsd: number;
  ready: boolean;
  blockers: string[];
  warnings: string[];
}

export type BenchmarkCalibrationCampaignStatus =
  | "queued"
  | "running"
  | "completed"
  | "budget_exhausted"
  | "cancelled"
  | "failed"
  | "interrupted";

export interface BenchmarkCalibrationCampaign {
  id: string;
  status: BenchmarkCalibrationCampaignStatus;
  plan: BenchmarkCalibrationPlan;
  completedRuns: number;
  passedRuns: number;
  /** Incremental provider spend accumulated by the campaign. */
  costUsd: number;
  economicCostUsd?: number;
  /** Runs whose comparable local, subscription, or API economics are known. */
  economicRuns?: number;
  apiEquivalentCostUsd?: number;
  /** Runs with a defensible configured API-equivalent comparison. */
  apiEquivalentRuns?: number;
  observationIds: string[];
  currentLabel?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface BenchmarkCalibrationSnapshot {
  plan: BenchmarkCalibrationPlan;
  activeCampaign?: BenchmarkCalibrationCampaign;
  recentCampaigns: BenchmarkCalibrationCampaign[];
  updatedAt: string;
}

export type StratagemEvidenceStatus =
  | "qualified"
  | "learning"
  | "unmeasured";

export interface ModelStratagemRoute {
  profileId: string;
  taskType: TaskType;
  modelOrPanel: string;
  strategy: ExecutionStrategy;
  evidenceStatus: Exclude<StratagemEvidenceStatus, "unmeasured">;
  sampleSize: number;
  successRate: number;
  successLowerBound: number;
  medianCostUsd: number;
  medianIncrementalCostUsd?: number;
  medianApiEquivalentCostUsd?: number;
  economicCostBases?: BenchmarkEconomicCostBasis[];
  expectedCostPerVerifiedOutcomeUsd?: number;
  conservativeVerifiedOutcomesAtBudget?: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  capabilityPerDollar: number;
  paretoOptimal: boolean;
  usableByRouter: boolean;
}

export interface ModelStratagemTaskCoverage {
  taskType: TaskType;
  domain: TaskDomain;
  status: StratagemEvidenceStatus;
  observedProfiles: number;
  qualifiedProfiles: number;
  pricedProfiles: number;
  leader?: ModelStratagemRoute;
  paretoRoutes: ModelStratagemRoute[];
  nextEvidence: string;
}

export interface ModelStratagemSnapshot {
  objective: "verified_outcomes_per_dollar";
  selectionRule: "lowest_expected_cost_per_verified_outcome";
  equalBudgetUsd: number;
  totalTaskTypes: number;
  measuredTaskTypes: number;
  qualifiedTaskTypes: number;
  qualifiedCoveragePercent: number;
  pricedModelCount: number;
  unpricedModelCount: number;
  metering: {
    modelCalls: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    cacheHitRate: number;
    measuredCostUsd: number;
    providerReportedCalls: number;
    catalogEstimatedCalls: number;
    unknownCostCalls: number;
  };
  routes: ModelStratagemRoute[];
  taskCoverage: ModelStratagemTaskCoverage[];
  optimizationProofs: OptimizationProof[];
  findings: string[];
  benchmarkExpansion: Array<{
    domain: TaskDomain;
    name: string;
    purpose: string;
    status: "internal_available" | "adapter_planned";
  }>;
  updatedAt: string;
}

export interface IdentityProvider {
  getActor(): Promise<{ id: string; displayName: string; organizationId?: string }>;
}

export interface PolicyProvider {
  evaluate(context: PolicyContext): Promise<PolicyDecision>;
}

export interface ManagedConfigurationProvider {
  get<T>(key: string): Promise<T | undefined>;
}

export interface SecretsProvider {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  status?(): Record<string, boolean>;
}

export interface AuditSink {
  write(event: RunEvent): Promise<void>;
}

export interface ModelGateway {
  listModels(): Promise<ModelDescriptor[]>;
  complete(request: ProviderRequest): Promise<ProviderResponse>;
}

export interface ArtifactStore {
  put(artifact: RunArtifact): Promise<void>;
  get(id: string): Promise<RunArtifact | undefined>;
}

export interface MobileHandoff {
  shareUrl: string;
  mailtoUrl: string;
  expiresAt: string;
  host: string;
  reachableOnPhone: boolean;
  instructions: string;
  taskId?: string;
  outcomeId?: string;
  taskTitle?: string;
}

export interface RouterSnapshot {
  connectedDesktop: boolean;
  activeTask?: AgentTask;
  activeRun?: AgentRun;
  activeRunDetails?: ActiveRunDetails;
  tasks: AgentTask[];
  runs: AgentRun[];
  approvals: ApprovalRequest[];
  benchmarkProfiles: BenchmarkProfile[];
  benchmarkCalibration?: BenchmarkCalibrationSnapshot;
  capabilityEvidence?: CapabilityEvidenceSnapshot;
  modelStratagem?: ModelStratagemSnapshot;
  modelCatalog: ModelCatalogSnapshot;
  externalTools: ExternalToolCatalogSnapshot;
  credentialStatus?: Record<string, boolean>;
  onboarding?: OnboardingSnapshot;
  readinessProof?: ReadinessProofSnapshot;
  setupDiagnostics?: ProviderSetupDiagnostics;
  spendSummary: SpendSummary;
  gateway?: GatewaySnapshot;
  capacity?: CapacitySnapshot;
  projects?: ProjectBuildSnapshot;
  workspaces?: WorkspaceSnapshot;
  outcomes?: OutcomeSummary[];
  activeOutcome?: OutcomeSummary;
  googleConnections?: GoogleConnection[];
  /** True only for the profile-local master controller, never a shared phone handoff. */
  localDesktopController?: boolean;
  mobileUrl: string;
}

export type DesktopToRouterMessage =
  | { type: "desktop.hello"; workspacePath?: string }
  | { type: "tool.result"; result: ToolResult }
  | {
      type: "secrets.sync";
      secrets: Record<string, string>;
      deletedProviders?: string[];
    }
  | {
      type: "google.access_token";
      requestId: string;
      connectionId: string;
      connectionKind: GoogleConnectionKind;
      accessToken: string;
      scopes: string[];
      expiresAt: string;
    }
  | {
      type: "google.connection_state";
      /** Present when this state completes a router-initiated OAuth request. */
      requestId?: string;
      connection: GoogleConnection;
    }
  | {
      type: "treasury.master_key";
      keyBase64: string;
    }
  | { type: "desktop.ping" };

export type RouterToDesktopMessage =
  | { type: "router.snapshot"; snapshot: RouterSnapshot }
  | { type: "outcome.event"; event: OutcomeEvent }
  | { type: "tool.execute"; request: ToolRequest }
  | {
      type: "google.oauth.start";
      requestId: string;
      connectionId: string;
      connectionKind: GoogleConnectionKind;
      scopes: string[];
    }
  | {
      type: "google.access_token.request";
      requestId: string;
      connectionId: string;
      connectionKind: GoogleConnectionKind;
      scopes: string[];
      purpose: string;
    }
  | {
      type: "google.oauth.revoke";
      connectionId: string;
      connectionKind: GoogleConnectionKind;
    }
  | { type: "router.shutdown" };

export type MobileToRouterMessage =
  | { type: "mobile.hello"; token?: string }
  | { type: "mobile.ping" };

export type RouterToMobileMessage =
  | { type: "router.snapshot"; snapshot: RouterSnapshot }
  | { type: "outcome.event"; event: OutcomeEvent };

export interface LocalUsageEvent {
  id: string;
  provider: string;
  surface: "codex" | "antigravity" | "orchize" | "cursor" | "claude";
  quotaPool: string;
  sessionId: string;
  parentSessionId?: string;
  isSubagent?: boolean;
  model: string;
  displayLabel?: string;
  effort?: string;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  latencyMs?: number;
  window5hUsedPercent?: number;
  window5hResetsAt?: string;
  windowWeeklyUsedPercent?: number;
  windowWeeklyResetsAt?: string;
  observedAt: string;
  sourcePath?: string;
}

export interface ProviderBurnCalibration {
  key: string;
  provider: string;
  quotaPool: string;
  model: string;
  effort?: string;
  sampleIntervals: number;
  cleanTurns: number;
  totalUncachedTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  clean5hPctSum: number;
  cleanWeeklyPctSum: number;
  pct5hPer1MWeightedTokens?: number;
  pctWeeklyPer1MWeightedTokens?: number;
  pct5hPer1MRawTokens?: number;
  pctWeeklyPer1MRawTokens?: number;
  recentPctWeeklyPer1MWeightedTokens?: number;
  priorPctWeeklyPer1MWeightedTokens?: number;
  regimeShiftRatio?: number;
  regimeShiftDetected: boolean;
  empiricalDrainWeight: number;
  confidence: number;
  calibratedAt: string;
}

export interface UsageLedgerAttributionSummary {
  clean5hPct: number;
  mixed5hPct: number;
  external5hPct: number;
  cleanWeeklyPct: number;
  mixedWeeklyPct: number;
  externalWeeklyPct: number;
}

export interface UsageLedgerReport {
  syncedAt: string;
  totalEvents: number;
  totalsBySurface: Array<{
    surface: string;
    provider: string;
    events: number;
    sessions: number;
    uncachedInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    firstObservedAt?: string;
    lastObservedAt?: string;
  }>;
  totalsByModel: Array<{
    provider: string;
    quotaPool: string;
    model: string;
    effort?: string;
    events: number;
    uncachedInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
  }>;
  calibrations: ProviderBurnCalibration[];
  attributionByPool: Record<string, UsageLedgerAttributionSummary>;
  regimeShifts: ProviderBurnCalibration[];
  observabilityLimits: string[];
}

export interface LocalUsageCursor {
  sourceKey: string;
  mtimeMs: number;
  sizeBytes: number;
  updatedAt: string;
}
