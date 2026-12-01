import type {
  AgentRun,
  AgentTask,
  ApprovalRequest,
  BenchmarkCalibrationCampaign,
  BenchmarkEconomicCostBasis,
  CapacityProviderMeasurement,
  CapacitySource,
  CapacityUsageObservation,
  BenchmarkObservation,
  BenchmarkProfile,
  BenchmarkResult,
  CapabilityBenchmarkObservation,
  CapabilityDomainId,
  CapabilityEvidenceSource,
  ExecutionStrategy,
  FusionPanel,
  GatewayUsageObservation,
  GoogleResourceRef,
  ModelCharge,
  ModelDescriptor,
  EconomicObservation,
  ExternalActionDecision,
  ExternalActionPreview,
  ExecutionAttempt,
  LocalUsageEvent,
  OutcomeAssessment,
  OutcomeEvent,
  OutcomeRecord,
  OutcomeSummary,
  ArtifactRef,
  ProviderBurnCalibration,
  VerificationResult,
  WorkGraph,
  RunArtifact,
  RunCheckpoint,
  RunConversationMessage,
  RunEvent,
  SpendSummary,
  LocalUsageCursor,
  RunStep,
  TaskDomain,
  TaskType,
  ToolInvocation,
  WorkspaceRecord
} from "@orchize/contracts";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { LearningConsentError, projectLearningConsent, requireLearningConsentRequest } from "../evidence/outcome-learning-consent.js";

type SqlValue = string | number | bigint | Uint8Array | null;
type Row = Record<string, SqlValue>;

const SCHEMA_VERSION = 23;
const INVALID_FUSION_HARNESS_VERSIONS = new Set(["2.2.0"]);

export interface GoogleSelectionGrantRecord {
  selectionHandle: string;
  outcomeId: string;
  workspaceId?: string;
  connectionId: string;
  kind: "calendar" | "tasks";
  resourceId: string;
  resourceType: GoogleResourceRef["resourceType"];
  boundAt: string;
}

export class TelemetryStore {
  private cachedCapabilitySources?: CapabilityEvidenceSource[];
  private cachedCapacityMeasurements?: {
    limit: number;
    rows: CapacityProviderMeasurement[];
  };
  private cachedActiveCapabilityObservations?: CapabilityBenchmarkObservation[];

  private constructor(
    private readonly db: DatabaseSync,
    readonly filePath: string
  ) {}

  static async open(filePath: string, _legacyWasmPath?: string): Promise<TelemetryStore> {
    await mkdir(path.dirname(filePath), { recursive: true });
    const db = new DatabaseSync(filePath);
    const store = new TelemetryStore(db, filePath);
    store.migrate();
    return store;
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const current = Number(
      (this.get("SELECT MAX(version) AS version FROM schema_migrations")?.version as
        | number
        | null) ?? 0
    );

    if (current < 1) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS benchmark_results (
          id TEXT PRIMARY KEY,
          benchmark_name TEXT NOT NULL,
          task_id TEXT NOT NULL,
          task_type TEXT NOT NULL,
          model_or_panel TEXT NOT NULL,
          strategy TEXT NOT NULL,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          total_cost_usd REAL NOT NULL,
          latency_ms INTEGER NOT NULL,
          pass_fail INTEGER NOT NULL,
          score REAL NOT NULL,
          judge_model TEXT,
          notes TEXT,
          timestamp TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS telemetry_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_type TEXT NOT NULL,
          payload TEXT NOT NULL,
          timestamp TEXT NOT NULL
        );
      `);
      this.recordMigration(1);
    }

    if (current < 2) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS agent_runs (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          status TEXT NOT NULL,
          workspace_path TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS run_events (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          type TEXT NOT NULL,
          payload TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          UNIQUE(run_id, sequence),
          FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS run_steps (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE,
          payload TEXT NOT NULL,
          FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS run_checkpoints (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          event_sequence INTEGER NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS run_artifacts (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS tool_invocations (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS approvals (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          decided_at TEXT,
          FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_run_events_run_sequence
          ON run_events(run_id, sequence);
        CREATE INDEX IF NOT EXISTS idx_runs_status_updated
          ON agent_runs(status, updated_at DESC);
      `);
      this.migrateLegacyTasks();
      this.recordMigration(2);
    }

    if (current < 3) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS benchmark_observations (
          id TEXT PRIMARY KEY,
          suite_id TEXT NOT NULL,
          case_id TEXT NOT NULL,
          task_type TEXT NOT NULL,
          model_or_panel TEXT NOT NULL,
          strategy TEXT NOT NULL,
          pass_fail INTEGER NOT NULL,
          score REAL NOT NULL,
          total_cost_usd REAL NOT NULL,
          latency_ms INTEGER NOT NULL,
          payload TEXT NOT NULL,
          timestamp TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS benchmark_profiles_v2 (
          id TEXT PRIMARY KEY,
          task_type TEXT NOT NULL,
          model_or_panel TEXT NOT NULL,
          strategy TEXT NOT NULL,
          success_rate REAL NOT NULL,
          success_lower_bound REAL NOT NULL,
          average_score REAL NOT NULL,
          average_cost_usd REAL NOT NULL,
          median_cost_usd REAL NOT NULL,
          p50_latency_ms REAL NOT NULL,
          p95_latency_ms REAL NOT NULL,
          capability_per_dollar REAL NOT NULL,
          sample_size INTEGER NOT NULL,
          usable_by_router INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS model_registry (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          payload TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      this.recordMigration(3);
    }

    if (current < 4) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS run_messages (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(run_id, channel, sequence),
          FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS model_charges (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          total_cost_usd REAL NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS budget_reservations (
          run_id TEXT PRIMARY KEY,
          amount_usd REAL NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          released_at TEXT,
          FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_run_messages_channel_sequence
          ON run_messages(run_id, channel, sequence);
        CREATE INDEX IF NOT EXISTS idx_model_charges_created
          ON model_charges(created_at);
        CREATE INDEX IF NOT EXISTS idx_budget_reservations_status
          ON budget_reservations(status);
      `);
      this.recordMigration(4);
    }

    if (current < 5) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS gateway_usage_observations (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          mode TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          requested_model TEXT,
          executed_model TEXT,
          provider TEXT,
          route_plan_id TEXT,
          task_type TEXT NOT NULL,
          domain TEXT NOT NULL,
          risk_level TEXT NOT NULL,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          total_cost_usd REAL NOT NULL,
          latency_ms INTEGER NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          timestamp TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_gateway_usage_timestamp
          ON gateway_usage_observations(timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_gateway_usage_task_model
          ON gateway_usage_observations(task_type, executed_model);
      `);
      this.recordMigration(5);
    }

    if (current < 6) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS capacity_sources (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          provider TEXT,
          enabled INTEGER NOT NULL,
          monthly_cost_usd REAL NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS capacity_usage_observations (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          task_type TEXT NOT NULL,
          domain TEXT NOT NULL,
          units_used REAL NOT NULL,
          equivalent_cost_usd REAL NOT NULL,
          direct_api_cost_usd REAL,
          outcome TEXT NOT NULL,
          payload TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          FOREIGN KEY(source_id) REFERENCES capacity_sources(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_capacity_sources_kind_provider
          ON capacity_sources(kind, provider);
        CREATE INDEX IF NOT EXISTS idx_capacity_usage_timestamp
          ON capacity_usage_observations(timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_capacity_usage_source_timestamp
          ON capacity_usage_observations(source_id, timestamp DESC);
      `);
      this.recordMigration(6);
    }

    if (current < 7) {
      this.db.exec(`
        ALTER TABLE model_charges
          ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE model_charges
          ADD COLUMN cache_write_input_tokens INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE model_charges
          ADD COLUMN uncached_input_tokens INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE model_charges
          ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE model_charges
          ADD COLUMN cost_source TEXT NOT NULL DEFAULT 'unknown';
      `);
      this.recordMigration(7);
    }

    if (current < 8) {
      this.db.exec(`
        ALTER TABLE benchmark_profiles_v2
          ADD COLUMN distinct_cases INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE benchmark_profiles_v2
          ADD COLUMN priced_sample_size INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE benchmark_profiles_v2
          ADD COLUMN evidence_source TEXT NOT NULL DEFAULT 'smoke_legacy';
        ALTER TABLE benchmark_profiles_v2
          ADD COLUMN qualification_status TEXT NOT NULL DEFAULT 'learning';
        ALTER TABLE benchmark_profiles_v2
          ADD COLUMN qualification_reason TEXT NOT NULL DEFAULT '';
        ALTER TABLE benchmark_profiles_v2
          ADD COLUMN manual_override INTEGER;
        UPDATE benchmark_profiles_v2
          SET manual_override = 1
          WHERE usable_by_router = 1;
        CREATE TABLE IF NOT EXISTS benchmark_campaigns (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_benchmark_campaigns_updated
          ON benchmark_campaigns(updated_at DESC);
      `);
      this.recordMigration(8);
    }

    if (current < 9) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS capacity_provider_measurements (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          integration_id TEXT NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          observed_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_capacity_measurements_source_observed
          ON capacity_provider_measurements(source_id, observed_at DESC);
        CREATE INDEX IF NOT EXISTS idx_capacity_measurements_integration_observed
          ON capacity_provider_measurements(integration_id, observed_at DESC);
      `);
      this.recordMigration(9);
    }

    if (current < 10) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS workspaces (
          id TEXT PRIMARY KEY,
          canonical_path TEXT NOT NULL UNIQUE,
          active INTEGER NOT NULL DEFAULT 0,
          payload TEXT NOT NULL,
          attached_at TEXT NOT NULL,
          last_opened_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_workspaces_active_opened
          ON workspaces(active DESC, last_opened_at DESC);
      `);
      this.recordMigration(10);
    }

    if (current < 11) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS capability_evidence_sources (
          id TEXT PRIMARY KEY,
          active_snapshot_id TEXT NOT NULL,
          payload TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS capability_evidence_snapshots (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          benchmark_version TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          payload TEXT NOT NULL,
          retrieved_at TEXT NOT NULL,
          FOREIGN KEY(source_id) REFERENCES capability_evidence_sources(id)
            ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS capability_benchmark_observations (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          snapshot_id TEXT NOT NULL,
          benchmark_id TEXT NOT NULL,
          model_id TEXT,
          subject_kind TEXT NOT NULL,
          normalized_score REAL NOT NULL,
          routing_eligible INTEGER NOT NULL DEFAULT 0,
          payload TEXT NOT NULL,
          retrieved_at TEXT NOT NULL,
          FOREIGN KEY(snapshot_id) REFERENCES capability_evidence_snapshots(id)
            ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_capability_observations_snapshot
          ON capability_benchmark_observations(snapshot_id);
        CREATE INDEX IF NOT EXISTS idx_capability_observations_model
          ON capability_benchmark_observations(model_id);
        CREATE INDEX IF NOT EXISTS idx_capability_observations_benchmark
          ON capability_benchmark_observations(benchmark_id);
        CREATE INDEX IF NOT EXISTS idx_capability_observations_routing
          ON capability_benchmark_observations(routing_eligible);
      `);
      this.recordMigration(11);
    }

    if (current < 12) {
      this.db.exec(`
        ALTER TABLE benchmark_observations
          ADD COLUMN capability_domains TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE benchmark_profiles_v2
          ADD COLUMN capability_domains TEXT NOT NULL DEFAULT '[]';
        CREATE INDEX IF NOT EXISTS idx_benchmark_observations_profile_realms
          ON benchmark_observations(
            task_type, model_or_panel, strategy, capability_domains
          );
      `);
      this.recordMigration(12);
    }

    if (current < 13) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS generated_fusion_panels (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      this.recordMigration(13);
    }

    if (current < 14) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS outcomes (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          graph_revision INTEGER NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS outcome_graph_revisions (
          outcome_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(outcome_id, revision),
          FOREIGN KEY(outcome_id) REFERENCES outcomes(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS outcome_nodes (
          outcome_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          graph_revision INTEGER NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(outcome_id, node_id),
          FOREIGN KEY(outcome_id) REFERENCES outcomes(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS execution_attempts (
          id TEXT PRIMARY KEY,
          outcome_id TEXT NOT NULL,
          work_node_id TEXT NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          FOREIGN KEY(outcome_id) REFERENCES outcomes(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS outcome_artifacts (
          id TEXT PRIMARY KEY,
          outcome_id TEXT NOT NULL,
          work_node_id TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          cache_key TEXT,
          data_policy_fingerprint TEXT,
          verification_state TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY(outcome_id) REFERENCES outcomes(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS outcome_verifications (
          id TEXT PRIMARY KEY,
          outcome_id TEXT NOT NULL,
          work_node_id TEXT NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          FOREIGN KEY(outcome_id) REFERENCES outcomes(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS outcome_assessments (
          id TEXT PRIMARY KEY,
          outcome_id TEXT NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          assessed_at TEXT NOT NULL,
          FOREIGN KEY(outcome_id) REFERENCES outcomes(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS economic_observations (
          id TEXT PRIMARY KEY,
          outcome_id TEXT NOT NULL,
          work_node_id TEXT,
          metric TEXT NOT NULL,
          basis TEXT NOT NULL,
          value REAL NOT NULL,
          payload TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          FOREIGN KEY(outcome_id) REFERENCES outcomes(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS outcome_events (
          id TEXT PRIMARY KEY,
          outcome_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          graph_revision INTEGER NOT NULL,
          type TEXT NOT NULL,
          payload TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          UNIQUE(outcome_id, sequence),
          FOREIGN KEY(outcome_id) REFERENCES outcomes(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS external_action_previews (
          id TEXT PRIMARY KEY,
          outcome_id TEXT NOT NULL,
          work_node_id TEXT NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          decision_payload TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          FOREIGN KEY(outcome_id) REFERENCES outcomes(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_outcomes_status_updated
          ON outcomes(status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_outcome_nodes_status
          ON outcome_nodes(outcome_id, status, updated_at);
        CREATE INDEX IF NOT EXISTS idx_attempts_node_sequence
          ON execution_attempts(outcome_id, work_node_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_outcome_artifacts_hash
          ON outcome_artifacts(content_hash, verification_state);
        CREATE INDEX IF NOT EXISTS idx_outcome_artifacts_cache
          ON outcome_artifacts(cache_key, data_policy_fingerprint, verification_state);
        CREATE INDEX IF NOT EXISTS idx_economics_outcome_basis
          ON economic_observations(outcome_id, basis, metric);
        CREATE INDEX IF NOT EXISTS idx_outcome_events_sequence
          ON outcome_events(outcome_id, sequence);
        CREATE INDEX IF NOT EXISTS idx_external_previews_outcome_status
          ON external_action_previews(outcome_id, status, expires_at);
      `);
      // A power loss can leave SQLite DDL applied before the migration marker.
      // Additive columns therefore have to be independently idempotent.
      for (const table of [
        "agent_runs",
        "run_messages",
        "model_charges",
        "run_artifacts",
        "approvals",
        "tool_invocations"
      ]) {
        this.addColumnIfMissing(table, "outcome_id", "TEXT");
        this.addColumnIfMissing(table, "work_node_id", "TEXT");
      }
      this.recordMigration(14);
    }

    if (current < 15) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS google_selection_grants (
          selection_handle TEXT PRIMARY KEY,
          outcome_id TEXT NOT NULL,
          workspace_id TEXT,
          connection_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('calendar', 'tasks')),
          resource_id TEXT NOT NULL,
          resource_type TEXT NOT NULL CHECK(resource_type IN ('calendar', 'task_list')),
          bound_at TEXT NOT NULL,
          FOREIGN KEY(outcome_id) REFERENCES outcomes(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_google_selection_grants_outcome
          ON google_selection_grants(outcome_id, connection_id);
      `);
      this.recordMigration(15);
    }

    if (current < 16) {
      this.addColumnIfMissing(
        "benchmark_observations",
        "economic_cost_usd",
        "REAL"
      );
      this.addColumnIfMissing(
        "benchmark_observations",
        "economic_cost_basis",
        "TEXT"
      );
      this.addColumnIfMissing(
        "benchmark_observations",
        "api_equivalent_cost_usd",
        "REAL"
      );
      this.addColumnIfMissing(
        "benchmark_profiles_v2",
        "average_incremental_cost_usd",
        "REAL"
      );
      this.addColumnIfMissing(
        "benchmark_profiles_v2",
        "median_incremental_cost_usd",
        "REAL"
      );
      this.addColumnIfMissing(
        "benchmark_profiles_v2",
        "average_api_equivalent_cost_usd",
        "REAL"
      );
      this.addColumnIfMissing(
        "benchmark_profiles_v2",
        "median_api_equivalent_cost_usd",
        "REAL"
      );
      this.addColumnIfMissing(
        "benchmark_profiles_v2",
        "economic_cost_bases",
        "TEXT"
      );
      this.addColumnIfMissing(
        "benchmark_profiles_v2",
        "economic_sample_size",
        "INTEGER"
      );
      this.db.exec(`
        UPDATE benchmark_observations
        SET economic_cost_usd = total_cost_usd,
            economic_cost_basis = 'legacy_incremental_spend',
            api_equivalent_cost_usd = total_cost_usd
        WHERE total_cost_usd > 0 AND economic_cost_usd IS NULL;
        UPDATE benchmark_profiles_v2
        SET average_incremental_cost_usd = average_cost_usd,
            median_incremental_cost_usd = median_cost_usd,
            average_api_equivalent_cost_usd = average_cost_usd,
            median_api_equivalent_cost_usd = median_cost_usd,
            economic_cost_bases = '["legacy_incremental_spend"]',
            economic_sample_size = priced_sample_size
        WHERE average_incremental_cost_usd IS NULL;
      `);
      this.recordMigration(16);
    }

    if (current < 17) {
      this.addColumnIfMissing(
        "benchmark_observations",
        "evidence_eligible",
        "INTEGER"
      );
      for (const row of this.all(
        "SELECT id, payload FROM benchmark_observations"
      )) {
        const normalized = normalizeBenchmarkEvidenceEligibility(
          JSON.parse(String(row.payload)) as BenchmarkObservation
        );
        this.run(
          "UPDATE benchmark_observations SET evidence_eligible = ?, payload = ? WHERE id = ?",
          [
            normalized.evidenceEligible === false ? 0 : 1,
            JSON.stringify(normalized),
            String(row.id)
          ]
        );
      }
      this.recordMigration(17);
      for (const row of this.all(
        "SELECT DISTINCT task_type, model_or_panel, strategy, capability_domains FROM benchmark_observations"
      )) {
        this.rebuildProfile(
          String(row.task_type) as TaskType,
          String(row.model_or_panel),
          String(row.strategy) as ExecutionStrategy,
          parseCapabilityDomains(row.capability_domains)
        );
      }
    }

    if (current < 18) {
      this.addColumnIfMissing(
        "benchmark_observations",
        "harness_version",
        "TEXT"
      );
      this.addColumnIfMissing(
        "benchmark_profiles_v2",
        "harness_version",
        "TEXT"
      );
      for (const row of this.all(
        "SELECT id, payload FROM benchmark_observations"
      )) {
        const observation = JSON.parse(
          String(row.payload)
        ) as BenchmarkObservation;
        this.run(
          "UPDATE benchmark_observations SET harness_version = ? WHERE id = ?",
          [observation.harnessVersion?.trim() || "legacy", String(row.id)]
        );
      }
      this.recordMigration(18);
      for (const row of this.all(
        "SELECT DISTINCT task_type, model_or_panel, strategy, capability_domains FROM benchmark_observations"
      )) {
        this.rebuildProfile(
          String(row.task_type) as TaskType,
          String(row.model_or_panel),
          String(row.strategy) as ExecutionStrategy,
          parseCapabilityDomains(row.capability_domains)
        );
      }
    }

    if (current < 19) {
      const invalidFusionRows = this.all(
        `SELECT id, payload
         FROM benchmark_observations
         WHERE strategy = 'fusion_panel'
           AND COALESCE(harness_version, 'legacy') = '2.2.0'`
      );
      for (const row of invalidFusionRows) {
        const normalized = normalizeBenchmarkEvidenceEligibility(
          JSON.parse(String(row.payload)) as BenchmarkObservation
        );
        this.run(
          "UPDATE benchmark_observations SET evidence_eligible = 0, payload = ? WHERE id = ?",
          [JSON.stringify(normalized), String(row.id)]
        );
      }
      this.recordMigration(19);
      for (const row of this.all(
        `SELECT DISTINCT task_type, model_or_panel, strategy, capability_domains
         FROM benchmark_observations
         WHERE strategy = 'fusion_panel'
           AND COALESCE(harness_version, 'legacy') = '2.2.0'`
      )) {
        this.rebuildProfile(
          String(row.task_type) as TaskType,
          String(row.model_or_panel),
          String(row.strategy) as ExecutionStrategy,
          parseCapabilityDomains(row.capability_domains)
        );
      }
    }

    if (current < 20) {
      this.addColumnIfMissing("model_charges", "role", "TEXT");
      this.recordMigration(20);
    }
    if (current < 21) {
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS outcome_evaluation_arm_once
        ON outcome_events(outcome_id) WHERE type = 'learning.evaluation_arm_bound'`);
      this.recordMigration(21);
    }

    if (current < 22) {
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_capacity_measurements_observed
          ON capacity_provider_measurements(observed_at DESC);
        CREATE INDEX IF NOT EXISTS idx_agent_runs_updated_at
          ON agent_runs(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_run_artifacts_run_id
          ON run_artifacts(run_id);
      `);
      this.recordMigration(22);
    }

    if (current < 23) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS local_usage_events (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          surface TEXT NOT NULL,
          quota_pool TEXT NOT NULL,
          model TEXT NOT NULL,
          effort TEXT,
          observed_at TEXT NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_local_usage_provider_time
          ON local_usage_events(provider, observed_at);
        CREATE INDEX IF NOT EXISTS idx_local_usage_pool_model
          ON local_usage_events(provider, quota_pool, model, effort);
        CREATE TABLE IF NOT EXISTS local_usage_ingest_cursors (
          source_key TEXT PRIMARY KEY,
          mtime_ms REAL NOT NULL,
          size_bytes INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS provider_burn_calibrations (
          key TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          quota_pool TEXT NOT NULL,
          model TEXT NOT NULL,
          effort TEXT,
          calibrated_at TEXT NOT NULL,
          payload TEXT NOT NULL
        );
      `);
      this.recordMigration(23);
    }

    if (current > SCHEMA_VERSION) {
      throw new Error(
        `Telemetry database schema ${current} is newer than supported ${SCHEMA_VERSION}.`
      );
    }
  }

  async saveOutcome(outcome: OutcomeRecord): Promise<void> {
    this.persistOutcome(outcome, false);
  }

  /** Atomically reserves a workflow identity with its complete initial graph. */
  async insertOutcomeIfAbsent(outcome: OutcomeRecord): Promise<boolean> {
    return this.persistOutcome(outcome, true);
  }

  private persistOutcome(outcome: OutcomeRecord, insertOnly: boolean): boolean {
    if (outcome.graph.outcomeId !== outcome.id ||
        outcome.graph.nodes.some((node) => node.outcomeId !== outcome.id)) {
      throw new Error("Outcome, graph and node identities must match before persistence.");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (insertOnly && this.get("SELECT id FROM outcomes WHERE id = ?", [outcome.id])) {
        this.db.exec("COMMIT");
        return false;
      }
      const current = this.getOutcome(outcome.id);
      if (current?.assessment) {
        // Generic execution/status saves cannot overwrite a newer user correction.
        // Only commitOutcomeAssessment changes this pointer.
        outcome = { ...outcome, assessment: current.assessment };
        if (Date.parse(current.updatedAt) > Date.parse(outcome.updatedAt)) outcome.updatedAt = current.updatedAt;
      }
      this.run(
        `INSERT INTO outcomes (
          id, status, graph_revision, payload, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          graph_revision = excluded.graph_revision,
          payload = excluded.payload,
          updated_at = excluded.updated_at`,
        [
          outcome.id,
          outcome.status,
          outcome.graph.revision,
          JSON.stringify(outcome),
          outcome.createdAt,
          outcome.updatedAt
        ]
      );
      this.run(
        `INSERT OR IGNORE INTO outcome_graph_revisions (
          outcome_id, revision, payload, created_at
        ) VALUES (?, ?, ?, ?)`,
        [
          outcome.id,
          outcome.graph.revision,
          JSON.stringify(outcome.graph),
          outcome.graph.createdAt
        ]
      );
      this.run(
        `DELETE FROM outcome_nodes
         WHERE outcome_id = ? AND graph_revision <> ?`,
        [outcome.id, outcome.graph.revision]
      );
      for (const node of outcome.graph.nodes) {
        this.run(
          `INSERT INTO outcome_nodes (
            outcome_id, node_id, graph_revision, status, payload, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(outcome_id, node_id) DO UPDATE SET
            graph_revision = excluded.graph_revision,
            status = excluded.status,
            payload = excluded.payload,
            updated_at = excluded.updated_at`,
          [
            outcome.id,
            node.id,
            outcome.graph.revision,
            node.status,
            JSON.stringify(node),
            node.updatedAt
          ]
        );
      }
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveGoogleSelectionGrant(grant: GoogleSelectionGrantRecord): void {
    this.run(
      `INSERT INTO google_selection_grants (
        selection_handle, outcome_id, workspace_id, connection_id,
        kind, resource_id, resource_type, bound_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(selection_handle) DO UPDATE SET
        outcome_id = excluded.outcome_id,
        workspace_id = excluded.workspace_id,
        connection_id = excluded.connection_id,
        kind = excluded.kind,
        resource_id = excluded.resource_id,
        resource_type = excluded.resource_type,
        bound_at = excluded.bound_at`,
      [
        grant.selectionHandle,
        grant.outcomeId,
        grant.workspaceId ?? null,
        grant.connectionId,
        grant.kind,
        grant.resourceId,
        grant.resourceType,
        grant.boundAt
      ]
    );
  }

  getGoogleSelectionGrant(selectionHandle: string): GoogleSelectionGrantRecord | undefined {
    const row = this.get(
      `SELECT selection_handle, outcome_id, workspace_id, connection_id,
              kind, resource_id, resource_type, bound_at
       FROM google_selection_grants
       WHERE selection_handle = ?`,
      [selectionHandle]
    );
    if (!row) return undefined;
    return {
      selectionHandle: String(row.selection_handle),
      outcomeId: String(row.outcome_id),
      workspaceId: row.workspace_id === null ? undefined : String(row.workspace_id),
      connectionId: String(row.connection_id),
      kind: String(row.kind) as GoogleSelectionGrantRecord["kind"],
      resourceId: String(row.resource_id),
      resourceType: String(row.resource_type) as GoogleResourceRef["resourceType"],
      boundAt: String(row.bound_at)
    };
  }

  getOutcome(id: string): OutcomeRecord | undefined {
    const row = this.get("SELECT payload FROM outcomes WHERE id = ?", [id]);
    return row ? (JSON.parse(String(row.payload)) as OutcomeRecord) : undefined;
  }

  listOutcomes(limit = 100): OutcomeRecord[] {
    return this.all(
      "SELECT payload FROM outcomes ORDER BY updated_at DESC LIMIT ?",
      [limit]
    ).map((row) => JSON.parse(String(row.payload)) as OutcomeRecord);
  }

  getOutcomeGraph(outcomeId: string, revision?: number): WorkGraph | undefined {
    const row = revision === undefined
      ? this.get(
          `SELECT payload FROM outcome_graph_revisions
           WHERE outcome_id = ? ORDER BY revision DESC LIMIT 1`,
          [outcomeId]
        )
      : this.get(
          `SELECT payload FROM outcome_graph_revisions
           WHERE outcome_id = ? AND revision = ?`,
          [outcomeId, revision]
        );
    return row ? (JSON.parse(String(row.payload)) as WorkGraph) : undefined;
  }

  async saveExecutionAttempt(attempt: ExecutionAttempt): Promise<void> {
    this.run(
      `INSERT INTO execution_attempts (
        id, outcome_id, work_node_id, status, payload, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        payload = excluded.payload,
        completed_at = excluded.completed_at`,
      [
        attempt.id,
        attempt.outcomeId,
        attempt.workNodeId,
        attempt.status,
        JSON.stringify(attempt),
        attempt.startedAt,
        attempt.completedAt ?? null
      ]
    );
  }

  listExecutionAttempts(outcomeId: string, workNodeId?: string): ExecutionAttempt[] {
    const rows = workNodeId
      ? this.all(
          `SELECT payload FROM execution_attempts
           WHERE outcome_id = ? AND work_node_id = ? ORDER BY started_at`,
          [outcomeId, workNodeId]
        )
      : this.all(
          `SELECT payload FROM execution_attempts
           WHERE outcome_id = ? ORDER BY started_at`,
          [outcomeId]
        );
    return rows.map((row) => JSON.parse(String(row.payload)) as ExecutionAttempt);
  }

  async saveOutcomeArtifact(artifact: ArtifactRef): Promise<void> {
    const existing = this.get(
      `SELECT outcome_id, work_node_id, content_hash
       FROM outcome_artifacts WHERE id = ?`,
      [artifact.id]
    );
    if (existing && (
      String(existing.outcome_id) !== artifact.outcomeId ||
      String(existing.work_node_id) !== artifact.producingNodeId ||
      String(existing.content_hash) !== artifact.contentHash
    )) {
      throw new Error("Outcome artifact identity and content hash are immutable.");
    }
    this.run(
      `INSERT INTO outcome_artifacts (
        id, outcome_id, work_node_id, content_hash, cache_key,
        data_policy_fingerprint, verification_state, payload, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        verification_state = excluded.verification_state,
        payload = excluded.payload`,
      [
        artifact.id,
        artifact.outcomeId,
        artifact.producingNodeId,
        artifact.contentHash,
        artifact.cacheKey ?? null,
        artifact.dataPolicyFingerprint ?? null,
        artifact.verificationState,
        JSON.stringify(artifact),
        artifact.createdAt
      ]
    );
  }

  getOutcomeArtifact(outcomeId: string, artifactId: string): ArtifactRef | undefined {
    const row = this.get(
      "SELECT payload FROM outcome_artifacts WHERE outcome_id = ? AND id = ?",
      [outcomeId, artifactId]
    );
    return row ? (JSON.parse(String(row.payload)) as ArtifactRef) : undefined;
  }

  getOutcomeArtifactById(artifactId: string): ArtifactRef | undefined {
    const row = this.get("SELECT payload FROM outcome_artifacts WHERE id = ?", [artifactId]);
    return row ? (JSON.parse(String(row.payload)) as ArtifactRef) : undefined;
  }

  listOutcomeArtifacts(outcomeId: string): ArtifactRef[] {
    return this.all(
      "SELECT payload FROM outcome_artifacts WHERE outcome_id = ? ORDER BY created_at",
      [outcomeId]
    ).map((row) => JSON.parse(String(row.payload)) as ArtifactRef);
  }

  findVerifiedArtifactByHash(contentHash: string): ArtifactRef | undefined {
    const row = this.get(
      `SELECT payload FROM outcome_artifacts
       WHERE content_hash = ? AND verification_state = 'verified'
       ORDER BY created_at DESC LIMIT 1`,
      [contentHash]
    );
    return row ? (JSON.parse(String(row.payload)) as ArtifactRef) : undefined;
  }

  findVerifiedArtifactByCacheKey(
    cacheKey: string,
    dataPolicyFingerprint: string
  ): ArtifactRef | undefined {
    const row = this.get(
      `SELECT payload FROM outcome_artifacts
       WHERE cache_key = ? AND data_policy_fingerprint = ?
         AND verification_state = 'verified'
       ORDER BY created_at DESC LIMIT 1`,
      [cacheKey, dataPolicyFingerprint]
    );
    return row ? (JSON.parse(String(row.payload)) as ArtifactRef) : undefined;
  }

  async saveVerification(result: VerificationResult): Promise<void> {
    this.run(
      `INSERT INTO outcome_verifications (
        id, outcome_id, work_node_id, status, payload, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, payload = excluded.payload`,
      [
        result.id,
        result.outcomeId,
        result.workNodeId,
        result.status,
        JSON.stringify(result),
        result.observedAt
      ]
    );
  }

  listVerifications(outcomeId: string, workNodeId?: string): VerificationResult[] {
    const rows = workNodeId
      ? this.all(
          `SELECT payload FROM outcome_verifications
           WHERE outcome_id = ? AND work_node_id = ? ORDER BY observed_at`,
          [outcomeId, workNodeId]
        )
      : this.all(
          `SELECT payload FROM outcome_verifications
           WHERE outcome_id = ? ORDER BY observed_at`,
          [outcomeId]
        );
    return rows.map((row) => JSON.parse(String(row.payload)) as VerificationResult);
  }

  async saveOutcomeAssessment(assessment: OutcomeAssessment): Promise<void> {
    const existing = this.get("SELECT payload FROM outcome_assessments WHERE id = ?", [assessment.id]);
    if (existing && String(existing.payload) !== JSON.stringify(assessment)) throw new Error("Assessment history is immutable; record a new correction revision.");
    this.run(
      `INSERT OR IGNORE INTO outcome_assessments (
        id, outcome_id, status, payload, assessed_at
      ) VALUES (?, ?, ?, ?, ?)`,
      [
        assessment.id,
        assessment.outcomeId,
        assessment.status,
        JSON.stringify(assessment),
        assessment.assessedAt
      ]
    );
  }

  getOutcomeAssessment(outcomeId: string, id: string): OutcomeAssessment | undefined {
    const row = this.get("SELECT payload FROM outcome_assessments WHERE outcome_id = ? AND id = ?", [outcomeId, id]);
    return row ? JSON.parse(String(row.payload)) as OutcomeAssessment : undefined;
  }

  commitOutcomeLearningConsent(outcomeId: string, value: unknown, timestamp: string) {
    const input = requireLearningConsentRequest(value);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const outcome = this.getOutcome(outcomeId);
      if (!outcome) throw new LearningConsentError("Outcome not found.", 404);
      const events = this.listOutcomeEvents(outcomeId), consent = projectLearningConsent(outcomeId, events);
      const prior = events.find(event => event.type === "learning.consent_changed" && event.payload.idempotencyKey === input.idempotencyKey);
      if (prior) {
        if (prior.payload.enabled !== input.enabled || prior.payload.expectedGraphRevision !== input.expectedGraphRevision ||
            prior.payload.expectedConsentRevision !== input.expectedConsentRevision) throw new LearningConsentError("Learning consent request identity already exists with a different choice.", 409);
        this.db.exec("COMMIT"); return { consent };
      }
      if (outcome.graph.revision !== input.expectedGraphRevision || consent.revision !== input.expectedConsentRevision) {
        throw new LearningConsentError("Learning consent changed after this view; inspect the current task and choice.", 409);
      }
      const next = { ...consent, revision: consent.revision + 1, enabled: input.enabled, changedAt: timestamp };
      const event: OutcomeEvent = { id: `learning-consent:${createHash("sha256").update(JSON.stringify([outcomeId, input.idempotencyKey])).digest("hex")}`,
        outcomeId, graphRevision: outcome.graph.revision, sequence: this.nextOutcomeEventSequence(outcomeId),
        type: "learning.consent_changed", timestamp, payload: { ...input, consent: next, source: "explicit_user" } };
      this.run("INSERT INTO outcome_events (id, outcome_id, sequence, graph_revision, type, payload, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [event.id, event.outcomeId, event.sequence, event.graphRevision, event.type, JSON.stringify(event.payload), event.timestamp]);
      this.db.exec("COMMIT"); return { consent: next, event };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  listOutcomeAssessments(outcomeId: string): OutcomeAssessment[] {
    return this.all("SELECT payload FROM outcome_assessments WHERE outcome_id = ? ORDER BY assessed_at, id", [outcomeId])
      .map(row => JSON.parse(String(row.payload)) as OutcomeAssessment)
      .sort((a, b) => (a.revision ?? 1) - (b.revision ?? 1));
  }

  /** One atomic compare-and-swap for user signals, current totals and their audit event. */
  commitOutcomeAssessment(assessment: OutcomeAssessment): { assessment: OutcomeAssessment; event?: OutcomeEvent } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getOutcomeAssessment(assessment.outcomeId, assessment.id);
      if (existing) {
        const keys = ["outcomeId", "graphRevision", "idempotencyKey", "status", "userValue", "activeReviewMinutes", "reworkMinutes", "notes", "supersedesAssessmentId"] as const;
        if (keys.some(key => existing[key] !== assessment[key])) throw new Error("Assessment idempotency key already exists with different content.");
        this.db.exec("COMMIT");
        return { assessment: existing };
      }
      const outcome = this.getOutcome(assessment.outcomeId);
      if (!outcome || outcome.graph.revision !== assessment.graphRevision) throw new Error("Stale assessment graph revision.");
      if (!(outcome.status === "completed" || outcome.status === "failed" && assessment.status !== "accepted" || outcome.status === "cancelled" && assessment.status === "abandoned")) throw new Error("Outcome assessment is allowed only after a compatible terminal outcome state.");
      const previous = outcome.assessment;
      if (previous?.id !== assessment.supersedesAssessmentId) throw new Error("Assessment changed after this correction was opened; inspect the current assessment.");
      if (assessment.revision !== (previous?.revision ?? (previous ? 1 : 0)) + 1) throw new Error("Stale assessment revision.");
      if (previous && !this.getOutcomeAssessment(outcome.id, previous.id)) {
        // Recover an older partial write from its already-durable outcome pointer.
        this.run("INSERT INTO outcome_assessments (id, outcome_id, status, payload, assessed_at) VALUES (?, ?, ?, ?, ?)", [previous.id, outcome.id, previous.status, JSON.stringify(previous), previous.assessedAt]);
      }
      // Immutable assessment rows preserve every user revision. Only derived effective economics are replaced.
      this.run("INSERT INTO outcome_assessments (id, outcome_id, status, payload, assessed_at) VALUES (?, ?, ?, ?, ?)", [assessment.id, assessment.outcomeId, assessment.status, JSON.stringify(assessment), assessment.assessedAt]);
      outcome.assessment = assessment;
      outcome.updatedAt = assessment.assessedAt;
      this.run("UPDATE outcomes SET payload = ?, updated_at = ? WHERE id = ?", [JSON.stringify(outcome), outcome.updatedAt, outcome.id]);
      for (const observation of this.listEconomicObservations(outcome.id).filter(item => item.source === "user_assessment")) {
        this.run("DELETE FROM economic_observations WHERE id = ? AND outcome_id = ?", [observation.id, outcome.id]);
      }
      const observations: EconomicObservation[] = [
        { id: `${assessment.id}:human_minutes`, outcomeId: outcome.id, metric: "human_minutes", basis: "observed", value: assessment.activeReviewMinutes + assessment.reworkMinutes, unit: "minutes", source: "user_assessment", methodology: "Current assessment only; prior revisions remain in assessment history. Review and rework remain separate in the assessment.", observedAt: assessment.assessedAt },
        { id: `${assessment.id}:acceptance`, outcomeId: outcome.id, metric: "acceptance", basis: "observed", value: assessment.status === "accepted" ? 1 : 0, unit: "ratio", source: "user_assessment", observedAt: assessment.assessedAt }
      ];
      for (const item of observations) this.run("INSERT INTO economic_observations (id, outcome_id, work_node_id, metric, basis, value, payload, observed_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)", [item.id, item.outcomeId, item.metric, item.basis, item.value, JSON.stringify(item), item.observedAt]);
      const event: OutcomeEvent = { id: `event:${assessment.id}`, outcomeId: outcome.id, graphRevision: outcome.graph.revision, sequence: this.nextOutcomeEventSequence(outcome.id), type: previous ? "outcome.assessment_corrected" : "outcome.assessed", payload: { assessmentId: assessment.id, assessmentRevision: assessment.revision, supersedesAssessmentId: previous?.id, status: assessment.status, priorLearningEvidenceInvalidated: Boolean(previous) }, timestamp: assessment.assessedAt };
      this.run("INSERT INTO outcome_events (id, outcome_id, sequence, graph_revision, type, payload, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)", [event.id, event.outcomeId, event.sequence, event.graphRevision, event.type, JSON.stringify(event.payload), event.timestamp]);
      this.db.exec("COMMIT");
      return { assessment, event };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  async saveExternalActionPreview(preview: ExternalActionPreview): Promise<void> {
    this.run(
      `INSERT OR IGNORE INTO external_action_previews (
        id, outcome_id, work_node_id, status, payload, created_at, expires_at
      ) VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
      [
        preview.id,
        preview.outcomeId,
        preview.workNodeId,
        JSON.stringify(preview),
        new Date().toISOString(),
        preview.expiresAt
      ]
    );
  }

  getExternalActionPreview(previewId: string): ExternalActionPreview | undefined {
    const row = this.get(
      "SELECT payload FROM external_action_previews WHERE id = ?",
      [previewId]
    );
    return row ? (JSON.parse(String(row.payload)) as ExternalActionPreview) : undefined;
  }

  listExternalActionPreviews(outcomeId: string): Array<{
    preview: ExternalActionPreview;
    status: "pending" | "approved" | "rejected" | "expired";
    decision?: ExternalActionDecision;
  }> {
    return this.all(
      `SELECT payload, status, decision_payload FROM external_action_previews
       WHERE outcome_id = ? ORDER BY created_at`,
      [outcomeId]
    ).map((row) => ({
      preview: JSON.parse(String(row.payload)) as ExternalActionPreview,
      status: String(row.status) as "pending" | "approved" | "rejected" | "expired",
      decision: row.decision_payload
        ? (JSON.parse(String(row.decision_payload)) as ExternalActionDecision)
        : undefined
    }));
  }

  async decideExternalAction(decision: ExternalActionDecision): Promise<void> {
    const row = this.get(
      "SELECT status, expires_at FROM external_action_previews WHERE id = ?",
      [decision.previewId]
    );
    if (!row || String(row.status) !== "pending") {
      throw new Error("External action preview is not pending.");
    }
    if (Date.parse(String(row.expires_at)) <= Date.parse(decision.decidedAt)) {
      this.run(
        "UPDATE external_action_previews SET status = 'expired' WHERE id = ?",
        [decision.previewId]
      );
      throw new Error("External action preview is stale and must be regenerated.");
    }
    this.run(
      `UPDATE external_action_previews
       SET status = ?, decision_payload = ? WHERE id = ?`,
      [decision.decision, JSON.stringify(decision), decision.previewId]
    );
  }

  async saveEconomicObservation(observation: EconomicObservation): Promise<void> {
    this.run(
      `INSERT INTO economic_observations (
        id, outcome_id, work_node_id, metric, basis, value, payload, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, value = excluded.value`,
      [
        observation.id,
        observation.outcomeId,
        observation.workNodeId ?? null,
        observation.metric,
        observation.basis,
        observation.value,
        JSON.stringify(observation),
        observation.observedAt
      ]
    );
  }

  listEconomicObservations(outcomeId: string): EconomicObservation[] {
    return this.all(
      `SELECT payload FROM economic_observations
       WHERE outcome_id = ? ORDER BY observed_at`,
      [outcomeId]
    ).map((row) => JSON.parse(String(row.payload)) as EconomicObservation);
  }

  nextOutcomeEventSequence(outcomeId: string): number {
    return Number(
      this.get(
        `SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence
         FROM outcome_events WHERE outcome_id = ?`,
        [outcomeId]
      )?.sequence ?? 1
    );
  }

  async appendOutcomeEvent(event: OutcomeEvent): Promise<void> {
    this.run(
      `INSERT INTO outcome_events (
        id, outcome_id, sequence, graph_revision, type, payload, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        event.id,
        event.outcomeId,
        event.sequence,
        event.graphRevision,
        event.type,
        JSON.stringify(event.payload),
        event.timestamp
      ]
    );
  }

  listOutcomeEvents(outcomeId: string, afterSequence = 0): OutcomeEvent[] {
    return this.all(
      `SELECT * FROM outcome_events
       WHERE outcome_id = ? AND sequence > ? ORDER BY sequence`,
      [outcomeId, afterSequence]
    ).map((row) => ({
      id: String(row.id),
      outcomeId: String(row.outcome_id),
      sequence: Number(row.sequence),
      graphRevision: Number(row.graph_revision),
      type: String(row.type),
      payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
      timestamp: String(row.timestamp)
    }));
  }

  /** Minimal event index; policies remain attached to their original outcome ledger. */
  listRoutingPolicyProposalEvents(): Array<{ outcomeId: string; payload: Record<string, unknown> }> {
    return this.all(`SELECT outcome_id, payload FROM outcome_events WHERE type = ? ORDER BY timestamp, id`,
      ["learning.policy_proposed"]).map(row => ({ outcomeId: String(row.outcome_id), payload: JSON.parse(String(row.payload)) }));
  }

  hasAdmittedInput(originalInputSha256: string): boolean {
    return Boolean(this.get(`SELECT id FROM outcomes WHERE json_extract(payload, '$.admission.originalInputSha256') = ?
      UNION ALL SELECT id FROM agent_runs WHERE json_extract(payload, '$.admission.originalInputSha256') = ? LIMIT 1`,
      [originalInputSha256, originalInputSha256]));
  }

  /** Bounded graph metadata; repeated task-spec strings are deduplicated by SQLite. */
  listOutcomeRequestInputs(outcomeId: string): { revisionCount: number; inputs: Array<{ revision: number; prompt: string | null }> } {
    const count = this.get("SELECT count(*) AS count FROM outcome_graph_revisions WHERE outcome_id = ?", [outcomeId]);
    const rows = this.all(`WITH revisions AS (SELECT revision, payload FROM outcome_graph_revisions WHERE outcome_id = ? ORDER BY revision LIMIT 100)
      SELECT DISTINCT r.revision, n.value AS node
      FROM revisions r LEFT JOIN json_each(r.payload, '$.nodes') n ORDER BY r.revision`, [outcomeId]);
    return { revisionCount: Number(count?.count ?? 0), inputs: rows.map(row => {
      const prompt = typeof row.node === "string" ? JSON.parse(row.node).taskSpec?.originalPrompt : null;
      return { revision: Number(row.revision), prompt: typeof prompt === "string" ? prompt : null };
    }) };
  }

  /** Seen-input exclusion only; no raw content is retained in the returned set or used as training data. */
  observedRequestInputHashes(): Set<string> {
    const hashes = new Set(this.all(`SELECT json_extract(payload, '$.admission.originalInputSha256') AS sha FROM outcomes
      UNION SELECT json_extract(payload, '$.admission.originalInputSha256') AS sha FROM agent_runs`).flatMap(row => typeof row.sha === "string" ? [row.sha] : []));
    for (const row of this.all(`SELECT DISTINCT n.value AS node
      FROM outcome_graph_revisions r JOIN json_each(r.payload, '$.nodes') n
      WHERE json_type(n.value, '$.taskSpec.originalPrompt') = 'text'
      UNION SELECT DISTINCT n.value AS node
      FROM outcomes o JOIN json_each(o.payload, '$.graph.nodes') n WHERE json_type(n.value, '$.taskSpec.originalPrompt') = 'text'`)) {
      const prompt = typeof row.node === "string" ? JSON.parse(row.node).taskSpec?.originalPrompt : null;
      if (typeof prompt === "string") hashes.add(createHash("sha256").update(prompt).digest("hex"));
    }
    return hashes;
  }

  listEvaluationArmBindings(sourceOutcomeId: string, evaluationId: string): Array<{ targetOutcomeId: string; payload: Record<string, unknown> }> {
    return this.all(`SELECT outcome_id, payload FROM outcome_events WHERE type = 'learning.evaluation_arm_bound'
      AND json_extract(payload, '$.sourceOutcomeId') = ? AND json_extract(payload, '$.evaluationId') = ? ORDER BY timestamp, id`,
      [sourceOutcomeId, evaluationId]).map(row => ({ targetOutcomeId: String(row.outcome_id), payload: JSON.parse(String(row.payload)) }));
  }

  pairedReviewSource(reviewId: string): string | undefined {
    const row = this.get("SELECT outcome_id FROM outcome_events WHERE id = ? AND type = 'learning.paired_review_prepared'", [reviewId]);
    return row ? String(row.outcome_id) : undefined;
  }

  listOutcomeSummaries(limit = 100): OutcomeSummary[] {
    return this.listOutcomes(limit).map((outcome) => {
      const observations = this.listEconomicObservations(outcome.id);
      const observed = (metric: EconomicObservation["metric"]) =>
        observations
          .filter((item) => item.metric === metric && item.basis === "observed")
          .reduce((sum, item) => sum + item.value, 0);
      const estimated = observations
        .filter((item) => item.metric === "cash_usd" && item.basis === "estimated")
        .reduce((sum, item) => sum + item.value, 0);
      const nodeCounts: OutcomeSummary["nodeCounts"] = {};
      for (const node of outcome.graph.nodes) {
        nodeCounts[node.status] = (nodeCounts[node.status] ?? 0) + 1;
      }
      return {
        id: outcome.id,
        status: outcome.status,
        requestedOutcome: outcome.contract.requestedOutcome,
        taskFamily: outcome.contract.taskFamily,
        graphRevision: outcome.graph.revision,
        nodeCounts,
        actualCashUsd: observed("cash_usd"),
        actualHumanMinutes: observed("human_minutes"),
        forecastCashUsd: estimated,
        budgetCashUsd: outcome.contract.limits.cashUsd,
        updatedAt: outcome.updatedAt
      };
    });
  }

  async saveWorkspace(
    workspace: WorkspaceRecord,
    makeActive = workspace.isActive
  ): Promise<void> {
    if (makeActive) {
      this.run("UPDATE workspaces SET active = 0 WHERE active <> 0");
    }
    const payload = JSON.stringify({ ...workspace, isActive: undefined });
    this.run(
      `INSERT INTO workspaces (
        id, canonical_path, active, payload, attached_at, last_opened_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        canonical_path = excluded.canonical_path,
        active = CASE WHEN excluded.active = 1 THEN 1 ELSE workspaces.active END,
        payload = excluded.payload,
        last_opened_at = excluded.last_opened_at,
        updated_at = excluded.updated_at`,
      [
        workspace.id,
        workspace.path,
        makeActive ? 1 : 0,
        payload,
        workspace.attachedAt,
        workspace.lastOpenedAt,
        workspace.lastInspectedAt
      ]
    );
  }

  getWorkspace(id: string): WorkspaceRecord | undefined {
    const row = this.get(
      "SELECT payload, active FROM workspaces WHERE id = ?",
      [id]
    );
    if (!row) return undefined;
    return {
      ...(JSON.parse(String(row.payload)) as WorkspaceRecord),
      isActive: Number(row.active) === 1
    };
  }

  listWorkspaces(): WorkspaceRecord[] {
    return this.all(
      `SELECT payload, active FROM workspaces
       ORDER BY active DESC, last_opened_at DESC`
    ).map((row) => ({
      ...(JSON.parse(String(row.payload)) as WorkspaceRecord),
      isActive: Number(row.active) === 1
    }));
  }

  async setActiveWorkspace(id: string): Promise<void> {
    if (!this.get("SELECT id FROM workspaces WHERE id = ?", [id])) {
      throw new Error("Workspace not found.");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.run("UPDATE workspaces SET active = 0 WHERE active <> 0");
      this.run(
        "UPDATE workspaces SET active = 1, last_opened_at = ? WHERE id = ?",
        [new Date().toISOString(), id]
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async deleteWorkspace(id: string): Promise<void> {
    const wasActive = Number(
      this.get("SELECT active FROM workspaces WHERE id = ?", [id])?.active ?? 0
    ) === 1;
    this.run("DELETE FROM workspaces WHERE id = ?", [id]);
    if (wasActive) {
      const fallback = this.get(
        "SELECT id FROM workspaces ORDER BY last_opened_at DESC LIMIT 1"
      );
      if (fallback?.id) {
        await this.setActiveWorkspace(String(fallback.id));
      }
    }
  }

  async saveRun(run: AgentRun): Promise<void> {
    this.run(
      `INSERT INTO agent_runs (
        id, payload, status, workspace_path, created_at, updated_at,
        outcome_id, work_node_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        payload = excluded.payload,
        status = excluded.status,
        workspace_path = excluded.workspace_path,
        updated_at = excluded.updated_at,
        outcome_id = excluded.outcome_id,
        work_node_id = excluded.work_node_id`,
      [
        run.id,
        JSON.stringify(run),
        run.status,
        run.workspacePath ?? null,
        run.createdAt,
        run.updatedAt,
        run.outcomeId ?? null,
        run.workNodeId ?? null
      ]
    );
  }

  getRun(id: string): AgentRun | undefined {
    const row = this.get("SELECT payload FROM agent_runs WHERE id = ?", [id]);
    return row ? (JSON.parse(String(row.payload)) as AgentRun) : undefined;
  }

  /** Atomically reserve a due probe across workers sharing this local SQLite store. */
  reserveVerificationProbe(run: AgentRun, nextProbeAt: string): boolean {
    const result = this.db.prepare(`UPDATE agent_runs
      SET payload = json_set(payload, '$.verificationHold.retryAt', ?)
      WHERE id = ? AND status = ? AND json_extract(payload, '$.verificationHold') = ?`)
      .run(nextProbeAt, run.id, run.status, JSON.stringify(run.verificationHold));
    return Number(result.changes) === 1;
  }

  listRuns(limit = 200): AgentRun[] {
    return this.all(
      "SELECT payload FROM agent_runs ORDER BY updated_at DESC LIMIT ?",
      [limit]
    ).map((row) => JSON.parse(String(row.payload)) as AgentRun);
  }

  listRecoverableRuns(): AgentRun[] {
    return this.all(
      `SELECT payload FROM agent_runs
       WHERE status IN (
         'queued', 'compiling', 'planning', 'waiting_for_desktop',
         'running', 'waiting_for_approval', 'verifying', 'integrating'
       )
       ORDER BY updated_at ASC`
    ).map((row) => JSON.parse(String(row.payload)) as AgentRun);
  }

  async appendRunEvent(event: RunEvent): Promise<void> {
    this.run(
      `INSERT OR IGNORE INTO run_events (
        id, run_id, sequence, type, payload, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      [
        event.id,
        event.runId,
        event.sequence,
        event.type,
        JSON.stringify(event.payload),
        event.timestamp
      ]
    );
  }

  nextEventSequence(runId: string): number {
    return (
      Number(
        this.get(
          "SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM run_events WHERE run_id = ?",
          [runId]
        )?.sequence ?? 1
      ) || 1
    );
  }

  listRunEvents(runId: string): RunEvent[] {
    return this.all(
      "SELECT * FROM run_events WHERE run_id = ? ORDER BY sequence ASC",
      [runId]
    ).map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      sequence: Number(row.sequence),
      type: String(row.type),
      payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
      timestamp: String(row.timestamp)
    }));
  }

  nextMessageSequence(runId: string, channel: string): number {
    return (
      Number(
        this.get(
          `SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence
           FROM run_messages WHERE run_id = ? AND channel = ?`,
          [runId, channel]
        )?.sequence ?? 1
      ) || 1
    );
  }

  async saveConversationMessage(
    message: RunConversationMessage
  ): Promise<void> {
    this.run(
      `INSERT INTO run_messages (
        id, run_id, channel, sequence, idempotency_key, payload, created_at,
        outcome_id, work_node_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(idempotency_key) DO UPDATE SET
        payload = excluded.payload`,
      [
        message.id,
        message.runId,
        message.channel,
        message.sequence,
        message.idempotencyKey,
        JSON.stringify(message),
        message.createdAt,
        message.outcomeId ?? null,
        message.workNodeId ?? null
      ]
    );
  }

  listConversationMessages(
    runId: string,
    channel?: string
  ): RunConversationMessage[] {
    const rows = channel
      ? this.all(
          `SELECT payload FROM run_messages
           WHERE run_id = ? AND channel = ? ORDER BY sequence ASC`,
          [runId, channel]
        )
      : this.all(
          `SELECT payload FROM run_messages
           WHERE run_id = ? ORDER BY channel, sequence ASC`,
          [runId]
        );
    return rows.map(
      (row) => JSON.parse(String(row.payload)) as RunConversationMessage
    );
  }

  async recordModelCharge(charge: ModelCharge): Promise<boolean> {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO model_charges (
          id, run_id, idempotency_key, provider, model, role, input_tokens,
          output_tokens, total_cost_usd, cached_input_tokens,
          cache_write_input_tokens, uncached_input_tokens, reasoning_tokens,
          cost_source, created_at, outcome_id, work_node_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        charge.id,
        charge.runId,
        charge.idempotencyKey,
        charge.provider,
        charge.model,
        charge.role ?? null,
        charge.inputTokens,
        charge.outputTokens,
        charge.totalCostUsd,
        charge.cachedInputTokens ?? 0,
        charge.cacheWriteInputTokens ?? 0,
        charge.uncachedInputTokens ?? charge.inputTokens,
        charge.reasoningTokens ?? 0,
        charge.costSource ?? "unknown",
        charge.createdAt,
        charge.outcomeId ?? null,
        charge.workNodeId ?? null
      );
    return Number(result.changes) > 0;
  }

  getModelEconomicsSummary(): {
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
  } {
    const row = this.get(`
      SELECT
        COUNT(*) AS model_calls,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
        COALESCE(SUM(cache_write_input_tokens), 0) AS cache_write_input_tokens,
        COALESCE(SUM(total_cost_usd), 0) AS measured_cost_usd,
        COALESCE(SUM(CASE WHEN cost_source = 'provider_reported' THEN 1 ELSE 0 END), 0)
          AS provider_reported_calls,
        COALESCE(SUM(CASE WHEN cost_source = 'catalog_estimate' THEN 1 ELSE 0 END), 0)
          AS catalog_estimated_calls,
        COALESCE(SUM(CASE WHEN cost_source = 'unknown' THEN 1 ELSE 0 END), 0)
          AS unknown_cost_calls
      FROM model_charges
    `);
    const inputTokens = Number(row?.input_tokens ?? 0);
    const cachedInputTokens = Number(row?.cached_input_tokens ?? 0);
    return {
      modelCalls: Number(row?.model_calls ?? 0),
      inputTokens,
      outputTokens: Number(row?.output_tokens ?? 0),
      cachedInputTokens,
      cacheWriteInputTokens: Number(row?.cache_write_input_tokens ?? 0),
      cacheHitRate:
        inputTokens > 0 ? cachedInputTokens / inputTokens : 0,
      measuredCostUsd: Number(row?.measured_cost_usd ?? 0),
      providerReportedCalls: Number(row?.provider_reported_calls ?? 0),
      catalogEstimatedCalls: Number(row?.catalog_estimated_calls ?? 0),
      unknownCostCalls: Number(row?.unknown_cost_calls ?? 0)
    };
  }

  getRunChargeTotals(runId: string): {
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    uncachedInputTokens: number;
    budgetedInputTokens: number;
    outputTokens: number;
    totalCostUsd: number;
  } {
    const row = this.get(
      `SELECT
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
         COALESCE(SUM(cache_write_input_tokens), 0) AS cache_write_input_tokens,
         COALESCE(SUM(
           CASE
             WHEN uncached_input_tokens = 0
               AND cached_input_tokens = 0
               AND cache_write_input_tokens = 0
               AND input_tokens > 0
             THEN input_tokens
             ELSE uncached_input_tokens
           END
         ), 0) AS uncached_input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(total_cost_usd), 0) AS total_cost_usd
       FROM model_charges WHERE run_id = ?`,
      [runId]
    );
    const cachedInputTokens = Number(row?.cached_input_tokens ?? 0);
    const cacheWriteInputTokens = Number(row?.cache_write_input_tokens ?? 0);
    const uncachedInputTokens = Number(row?.uncached_input_tokens ?? 0);
    return {
      inputTokens: Number(row?.input_tokens ?? 0),
      cachedInputTokens,
      cacheWriteInputTokens,
      uncachedInputTokens,
      // Cache reads still consume provider capacity, but treating them as fresh
      // input defeats prompt caching and can terminate an otherwise efficient
      // run. Ten percent is a conservative cross-provider equivalent until a
      // provider exposes its exact usage-limit weighting.
      budgetedInputTokens:
        uncachedInputTokens +
        cacheWriteInputTokens +
        Math.ceil(cachedInputTokens * 0.1),
      outputTokens: Number(row?.output_tokens ?? 0),
      totalCostUsd: Number(row?.total_cost_usd ?? 0)
    };
  }

  listRunModelCharges(runId: string): ModelCharge[] {
    return this.all(
      `SELECT id, run_id, outcome_id, work_node_id, idempotency_key,
              provider, model, role, input_tokens, output_tokens, total_cost_usd,
              cached_input_tokens, cache_write_input_tokens,
              uncached_input_tokens, reasoning_tokens, cost_source, created_at
       FROM model_charges WHERE run_id = ? ORDER BY created_at, id`,
      [runId]
    ).map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      outcomeId: row.outcome_id ? String(row.outcome_id) : undefined,
      workNodeId: row.work_node_id ? String(row.work_node_id) : undefined,
      idempotencyKey: String(row.idempotency_key),
      provider: String(row.provider),
      model: String(row.model),
      role: row.role
        ? (String(row.role) as ModelCharge["role"])
        : undefined,
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      totalCostUsd: Number(row.total_cost_usd),
      cachedInputTokens: Number(row.cached_input_tokens ?? 0),
      cacheWriteInputTokens: Number(row.cache_write_input_tokens ?? 0),
      uncachedInputTokens: Number(row.uncached_input_tokens ?? 0),
      reasoningTokens: Number(row.reasoning_tokens ?? 0),
      costSource: String(row.cost_source ?? "unknown") as ModelCharge["costSource"],
      createdAt: String(row.created_at)
    }));
  }

  async saveGatewayObservation(
    observation: GatewayUsageObservation
  ): Promise<void> {
    this.run(
      `INSERT OR REPLACE INTO gateway_usage_observations (
        id, source, mode, endpoint, requested_model, executed_model, provider,
        route_plan_id, task_type, domain, risk_level, input_tokens,
        output_tokens, total_cost_usd, latency_ms, status, payload, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        observation.id,
        observation.source,
        observation.mode,
        observation.endpoint,
        observation.requestedModel ?? null,
        observation.executedModel ?? null,
        observation.provider ?? null,
        observation.routePlanId ?? null,
        observation.taskType,
        observation.domain,
        observation.riskLevel,
        observation.inputTokens,
        observation.outputTokens,
        observation.totalCostUsd,
        observation.latencyMs,
        observation.status,
        JSON.stringify(observation),
        observation.timestamp
      ]
    );
  }

  listGatewayObservations(limit = 1000): GatewayUsageObservation[] {
    return this.all(
      `SELECT payload FROM gateway_usage_observations
       ORDER BY timestamp DESC LIMIT ?`,
      [limit]
    ).map((row) => JSON.parse(String(row.payload)) as GatewayUsageObservation);
  }

  async saveCapacitySource(source: CapacitySource): Promise<void> {
    this.run(
      `INSERT INTO capacity_sources (
        id, kind, provider, enabled, monthly_cost_usd, payload, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        provider = excluded.provider,
        enabled = excluded.enabled,
        monthly_cost_usd = excluded.monthly_cost_usd,
        payload = excluded.payload,
        updated_at = excluded.updated_at`,
      [
        source.id,
        source.kind,
        source.provider ?? null,
        source.enabled ? 1 : 0,
        source.monthlyCostUsd,
        JSON.stringify(source),
        source.createdAt,
        source.updatedAt
      ]
    );
  }

  listCapacitySources(): CapacitySource[] {
    return this.all(
      `SELECT payload FROM capacity_sources
       ORDER BY enabled DESC, monthly_cost_usd DESC, updated_at DESC`
    ).map((row) => JSON.parse(String(row.payload)) as CapacitySource);
  }

  getCapacitySource(id: string): CapacitySource | undefined {
    const row = this.get("SELECT payload FROM capacity_sources WHERE id = ?", [
      id
    ]);
    return row ? (JSON.parse(String(row.payload)) as CapacitySource) : undefined;
  }

  async deleteCapacitySource(id: string): Promise<void> {
    this.run("DELETE FROM capacity_sources WHERE id = ?", [id]);
  }

  async saveCapacityUsageObservation(
    observation: CapacityUsageObservation
  ): Promise<void> {
    this.run(
      `INSERT OR REPLACE INTO capacity_usage_observations (
        id, source_id, task_type, domain, units_used, equivalent_cost_usd,
        direct_api_cost_usd, outcome, payload, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        observation.id,
        observation.sourceId,
        observation.taskType,
        observation.domain,
        observation.unitsUsed,
        observation.equivalentCostUsd,
        observation.directApiCostUsd ?? null,
        observation.outcome,
        JSON.stringify(observation),
        observation.timestamp
      ]
    );
  }

  listCapacityUsageObservations(limit = 1000): CapacityUsageObservation[] {
    return this.all(
      `SELECT payload FROM capacity_usage_observations
       ORDER BY timestamp DESC LIMIT ?`,
      [limit]
    ).map((row) => JSON.parse(String(row.payload)) as CapacityUsageObservation);
  }

  async saveCapacityProviderMeasurement(
    measurement: CapacityProviderMeasurement
  ): Promise<void> {
    this.run(
      `INSERT OR REPLACE INTO capacity_provider_measurements (
        id, source_id, provider, integration_id, status, payload, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        measurement.id,
        measurement.sourceId,
        measurement.provider,
        measurement.integrationId,
        measurement.status,
        JSON.stringify(measurement),
        measurement.observedAt
      ]
    );
    this.cachedCapacityMeasurements = undefined;
  }

  listCapacityProviderMeasurements(
    limit = 250
  ): CapacityProviderMeasurement[] {
    if (
      this.cachedCapacityMeasurements &&
      this.cachedCapacityMeasurements.limit >= limit
    ) {
      return this.cachedCapacityMeasurements.rows.slice(0, limit);
    }
    const rows = this.all(
      `SELECT payload FROM capacity_provider_measurements
       ORDER BY observed_at DESC LIMIT ?`,
      [limit]
    ).map(
      (row) => JSON.parse(String(row.payload)) as CapacityProviderMeasurement
    );
    this.cachedCapacityMeasurements = { limit, rows };
    return rows.slice(0, limit);
  }

  listAllModelCharges(limit = 5_000): ModelCharge[] {
    return this.all(
      `SELECT id, run_id, outcome_id, work_node_id, idempotency_key,
              provider, model, role, input_tokens, output_tokens, total_cost_usd,
              cached_input_tokens, cache_write_input_tokens,
              uncached_input_tokens, reasoning_tokens, cost_source, created_at
       FROM model_charges ORDER BY created_at DESC LIMIT ?`,
      [limit]
    ).map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      outcomeId: row.outcome_id ? String(row.outcome_id) : undefined,
      workNodeId: row.work_node_id ? String(row.work_node_id) : undefined,
      idempotencyKey: String(row.idempotency_key),
      provider: String(row.provider),
      model: String(row.model),
      role: row.role ? (String(row.role) as ModelCharge["role"]) : undefined,
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      totalCostUsd: Number(row.total_cost_usd),
      cachedInputTokens: Number(row.cached_input_tokens ?? 0),
      cacheWriteInputTokens: Number(row.cache_write_input_tokens ?? 0),
      uncachedInputTokens: Number(row.uncached_input_tokens ?? 0),
      reasoningTokens: Number(row.reasoning_tokens ?? 0),
      costSource: String(row.cost_source ?? "unknown") as ModelCharge["costSource"],
      createdAt: String(row.created_at)
    }));
  }

  upsertLocalUsageEvents(events: LocalUsageEvent[]): number {
    if (!events.length) return 0;
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO local_usage_events (
        id, provider, surface, quota_pool, model, effort, observed_at, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const ev of events) {
        stmt.run(
          ev.id,
          ev.provider,
          ev.surface,
          ev.quotaPool,
          ev.model,
          ev.effort ?? null,
          ev.observedAt,
          JSON.stringify(ev)
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return events.length;
  }

  listLocalUsageEvents(
    options: { provider?: string; since?: string; limit?: number } = {}
  ): LocalUsageEvent[] {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (options.provider) {
      clauses.push("provider = ?");
      params.push(options.provider);
    }
    if (options.since) {
      clauses.push("observed_at >= ?");
      params.push(options.since);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200_000, options.limit ?? 100_000));
    params.push(limit);
    return this.all(
      `SELECT payload FROM local_usage_events ${where} ORDER BY observed_at ASC LIMIT ?`,
      params
    ).map((row) => JSON.parse(String(row.payload)) as LocalUsageEvent);
  }

  getLocalUsageCursors(): Map<string, LocalUsageCursor> {
    const map = new Map<string, LocalUsageCursor>();
    for (const row of this.all(
      "SELECT source_key, mtime_ms, size_bytes, updated_at FROM local_usage_ingest_cursors"
    )) {
      const sourceKey = String(row.source_key);
      map.set(sourceKey, {
        sourceKey,
        mtimeMs: Number(row.mtime_ms),
        sizeBytes: Number(row.size_bytes),
        updatedAt: String(row.updated_at)
      });
    }
    return map;
  }

  saveLocalUsageCursors(cursors: LocalUsageCursor[]): void {
    if (!cursors.length) return;
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO local_usage_ingest_cursors (
        source_key, mtime_ms, size_bytes, updated_at
      ) VALUES (?, ?, ?, ?)`
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const cursor of cursors) {
        stmt.run(
          cursor.sourceKey,
          cursor.mtimeMs,
          cursor.sizeBytes,
          cursor.updatedAt
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveProviderBurnCalibrations(calibrations: ProviderBurnCalibration[]): void {
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO provider_burn_calibrations (
        key, provider, quota_pool, model, effort, calibrated_at, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM provider_burn_calibrations");
      for (const cal of calibrations) {
        stmt.run(
          cal.key,
          cal.provider,
          cal.quotaPool,
          cal.model,
          cal.effort ?? null,
          cal.calibratedAt,
          JSON.stringify(cal)
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listProviderBurnCalibrations(provider?: string): ProviderBurnCalibration[] {
    const rows = provider
      ? this.all(
          "SELECT payload FROM provider_burn_calibrations WHERE provider = ? ORDER BY key",
          [provider]
        )
      : this.all("SELECT payload FROM provider_burn_calibrations ORDER BY key");
    return rows.map(
      (row) => JSON.parse(String(row.payload)) as ProviderBurnCalibration
    );
  }

  async reserveBudget(runId: string, amountUsd: number): Promise<void> {
    this.run(
      `INSERT INTO budget_reservations (
        run_id, amount_usd, status, created_at, released_at
      ) VALUES (?, ?, 'active', ?, NULL)
      ON CONFLICT(run_id) DO UPDATE SET
        amount_usd = excluded.amount_usd,
        status = 'active',
        released_at = NULL`,
      [runId, Math.max(0, amountUsd), new Date().toISOString()]
    );
  }

  async releaseBudget(runId: string): Promise<void> {
    this.run(
      `UPDATE budget_reservations
       SET status = 'released', released_at = ?
       WHERE run_id = ? AND status = 'active'`,
      [new Date().toISOString(), runId]
    );
  }

  getSpendSummary(
    limits: { dailyUsd: number; monthlyUsd: number },
    taskLimitUsd: number,
    now = new Date()
  ): SpendSummary {
    const dayStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate()
    );
    const dayEnd = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1
    );
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const dailySpent = this.sumChargesSince(dayStart.toISOString());
    const monthlySpent = this.sumChargesSince(monthStart.toISOString());
    const reservedUsd = Number(
      this.get(
        `SELECT COALESCE(SUM(amount_usd), 0) AS total
         FROM budget_reservations WHERE status = 'active'`
      )?.total ?? 0
    );
    return {
      currency: "USD",
      taskLimitUsd,
      daily: spendWindow(
        limits.dailyUsd,
        dailySpent,
        reservedUsd,
        dayEnd
      ),
      monthly: spendWindow(
        limits.monthlyUsd,
        monthlySpent,
        reservedUsd,
        monthEnd
      ),
      updatedAt: now.toISOString()
    };
  }

  async saveStep(step: RunStep): Promise<void> {
    this.run(
      `INSERT INTO run_steps (id, run_id, sequence, idempotency_key, payload)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`,
      [
        step.id,
        step.runId,
        step.sequence,
        step.idempotencyKey,
        JSON.stringify(step)
      ]
    );
  }

  listSteps(runId: string): RunStep[] {
    return this.all(
      "SELECT payload FROM run_steps WHERE run_id = ? ORDER BY sequence ASC",
      [runId]
    ).map((row) => JSON.parse(String(row.payload)) as RunStep);
  }

  async saveCheckpoint(checkpoint: RunCheckpoint): Promise<void> {
    this.run(
      `INSERT OR REPLACE INTO run_checkpoints (
        id, run_id, event_sequence, payload, created_at
      ) VALUES (?, ?, ?, ?, ?)`,
      [
        checkpoint.id,
        checkpoint.runId,
        checkpoint.eventSequence,
        JSON.stringify(checkpoint),
        checkpoint.createdAt
      ]
    );
  }

  latestCheckpoint(runId: string): RunCheckpoint | undefined {
    const row = this.get(
      `SELECT payload FROM run_checkpoints
       WHERE run_id = ? ORDER BY event_sequence DESC LIMIT 1`,
      [runId]
    );
    return row ? (JSON.parse(String(row.payload)) as RunCheckpoint) : undefined;
  }

  checkpointAtOrBefore(
    runId: string,
    eventSequence: number
  ): RunCheckpoint | undefined {
    const row = this.get(
      `SELECT payload FROM run_checkpoints
       WHERE run_id = ? AND event_sequence <= ?
       ORDER BY event_sequence DESC LIMIT 1`,
      [runId, eventSequence]
    );
    return row ? (JSON.parse(String(row.payload)) as RunCheckpoint) : undefined;
  }

  listCheckpoints(runId: string): RunCheckpoint[] {
    return this.all(
      `SELECT payload FROM run_checkpoints
       WHERE run_id = ? ORDER BY event_sequence ASC`,
      [runId]
    ).map((row) => JSON.parse(String(row.payload)) as RunCheckpoint);
  }

  async saveArtifact(artifact: RunArtifact): Promise<void> {
    this.run(
      `INSERT OR REPLACE INTO run_artifacts (
        id, run_id, kind, sha256, payload, created_at, outcome_id, work_node_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        artifact.id,
        artifact.runId,
        artifact.kind,
        artifact.sha256,
        JSON.stringify(artifact),
        artifact.createdAt,
        artifact.outcomeId ?? null,
        artifact.workNodeId ?? null
      ]
    );
  }

  listArtifacts(runId: string): RunArtifact[] {
    return this.all(
      "SELECT payload FROM run_artifacts WHERE run_id = ? ORDER BY created_at ASC",
      [runId]
    ).map((row) => JSON.parse(String(row.payload)) as RunArtifact);
  }

  async saveToolInvocation(invocation: ToolInvocation): Promise<void> {
    this.run(
      `INSERT INTO tool_invocations (
        id, run_id, idempotency_key, status, payload, updated_at,
        outcome_id, work_node_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        payload = excluded.payload,
        updated_at = excluded.updated_at`,
      [
        invocation.id,
        invocation.runId,
        invocation.idempotencyKey,
        invocation.status,
        JSON.stringify(invocation),
        invocation.completedAt ?? invocation.createdAt,
        invocation.outcomeId ?? null,
        invocation.workNodeId ?? null
      ]
    );
  }

  getToolInvocationByIdempotencyKey(
    idempotencyKey: string
  ): ToolInvocation | undefined {
    const row = this.get(
      "SELECT payload FROM tool_invocations WHERE idempotency_key = ?",
      [idempotencyKey]
    );
    return row ? (JSON.parse(String(row.payload)) as ToolInvocation) : undefined;
  }

  listToolInvocations(runId: string): ToolInvocation[] {
    return this.all(
      "SELECT payload FROM tool_invocations WHERE run_id = ? ORDER BY updated_at ASC",
      [runId]
    ).map((row) => JSON.parse(String(row.payload)) as ToolInvocation);
  }

  async saveApproval(approval: ApprovalRequest): Promise<void> {
    this.run(
      `INSERT INTO approvals (
        id, run_id, status, payload, created_at, decided_at,
        outcome_id, work_node_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        payload = excluded.payload,
        decided_at = excluded.decided_at`,
      [
        approval.id,
        approval.runId ?? approval.taskId,
        approval.status,
        JSON.stringify(approval),
        approval.createdAt,
        approval.decidedAt ?? null,
        approval.outcomeId ?? null,
        approval.workNodeId ?? null
      ]
    );
  }

  listApprovals(runId?: string): ApprovalRequest[] {
    const rows = runId
      ? this.all(
          "SELECT payload FROM approvals WHERE run_id = ? ORDER BY created_at DESC",
          [runId]
        )
      : this.all("SELECT payload FROM approvals ORDER BY created_at DESC");
    return rows.map((row) => JSON.parse(String(row.payload)) as ApprovalRequest);
  }

  async saveTask(task: AgentTask): Promise<void> {
    this.run(
      `INSERT INTO tasks (id, payload, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        payload = excluded.payload, updated_at = excluded.updated_at`,
      [task.id, JSON.stringify(task), task.updatedAt]
    );
    await this.saveRun(task);
  }

  listTasks(): AgentTask[] {
    const runs = this.listRuns();
    if (runs.length) {
      return runs.map(runToLegacyTask);
    }
    return this.all("SELECT payload FROM tasks ORDER BY updated_at DESC").map(
      (row) => normalizeLegacyTask(JSON.parse(String(row.payload)) as AgentTask)
    );
  }

  async logEvent(
    eventType: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    this.run(
      `INSERT INTO telemetry_events (event_type, payload, timestamp)
       VALUES (?, ?, ?)`,
      [eventType, JSON.stringify(payload), new Date().toISOString()]
    );
  }

  async saveBenchmarkResult(result: BenchmarkResult): Promise<void> {
    this.run(
      `INSERT OR REPLACE INTO benchmark_results (
        id, benchmark_name, task_id, task_type, model_or_panel, strategy,
        input_tokens, output_tokens, total_cost_usd, latency_ms, pass_fail,
        score, judge_model, notes, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        result.id,
        result.benchmarkName,
        result.taskId,
        result.taskType,
        result.modelOrPanel,
        result.strategy,
        result.inputTokens,
        result.outputTokens,
        result.totalCostUsd,
        result.latencyMs,
        result.passFail ? 1 : 0,
        result.score,
        result.judgeModel ?? null,
        result.notes ?? null,
        result.timestamp
      ]
    );
    await this.rebuildProfile(
      result.taskType,
      result.modelOrPanel,
      result.strategy
    );
  }

  async saveBenchmarkObservation(observation: BenchmarkObservation): Promise<void> {
    const capabilityDomains = normalizeCapabilityDomains(
      observation.capabilityDomains
    );
    const storedObservation = normalizeBenchmarkEvidenceEligibility(
      normalizeBenchmarkObservationEconomics({
        ...observation,
        capabilityDomains
      })
    );
    const capabilityDomainsJson = JSON.stringify(capabilityDomains);
    this.run(
      `INSERT OR REPLACE INTO benchmark_observations (
        id, suite_id, case_id, task_type, model_or_panel, strategy,
        pass_fail, score, total_cost_usd, latency_ms, capability_domains,
        economic_cost_usd, economic_cost_basis, api_equivalent_cost_usd,
        evidence_eligible, harness_version, payload, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        storedObservation.id,
        storedObservation.suiteId,
        storedObservation.caseId,
        storedObservation.taskType,
        storedObservation.modelOrPanel,
        storedObservation.strategy,
        storedObservation.passFail ? 1 : 0,
        storedObservation.score,
        storedObservation.totalCostUsd,
        storedObservation.latencyMs,
        capabilityDomainsJson,
        storedObservation.economicCostUsd ?? null,
        storedObservation.economicCostBasis ?? "unknown",
        storedObservation.apiEquivalentCostUsd ?? null,
        storedObservation.evidenceEligible === false ? 0 : 1,
        storedObservation.harnessVersion?.trim() || "legacy",
        JSON.stringify(storedObservation),
        storedObservation.timestamp
      ]
    );
    await this.rebuildProfile(
      observation.taskType,
      observation.modelOrPanel,
      observation.strategy,
      capabilityDomains
    );
  }

  listBenchmarkResults(limit = 500): BenchmarkResult[] {
    return this.all(
      "SELECT * FROM benchmark_results ORDER BY timestamp DESC LIMIT ?",
      [limit]
    ).map((row) => ({
      id: String(row.id),
      benchmarkName: String(row.benchmark_name),
      taskId: String(row.task_id),
      taskType: String(row.task_type) as TaskType,
      modelOrPanel: String(row.model_or_panel),
      strategy: String(row.strategy) as ExecutionStrategy,
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      totalCostUsd: Number(row.total_cost_usd),
      latencyMs: Number(row.latency_ms),
      passFail: Boolean(row.pass_fail),
      score: Number(row.score),
      judgeModel: row.judge_model ? String(row.judge_model) : undefined,
      notes: row.notes ? String(row.notes) : undefined,
      timestamp: String(row.timestamp)
    }));
  }

  listBenchmarkObservations(limit = 500): BenchmarkObservation[] {
    return this.all(
      `SELECT payload, total_cost_usd, economic_cost_usd,
              economic_cost_basis, api_equivalent_cost_usd,
              evidence_eligible
       FROM benchmark_observations ORDER BY timestamp DESC LIMIT ?`,
      [limit]
    ).map((row) => {
      const observation = JSON.parse(String(row.payload)) as BenchmarkObservation;
      return normalizeBenchmarkEvidenceEligibility(
        normalizeBenchmarkObservationEconomics({
          ...observation,
          totalCostUsd: Number(row.total_cost_usd),
          economicCostUsd:
            row.economic_cost_usd === null
              ? observation.economicCostUsd
              : Number(row.economic_cost_usd),
          economicCostBasis:
            row.economic_cost_basis === null
              ? observation.economicCostBasis
              : String(row.economic_cost_basis) as BenchmarkEconomicCostBasis,
          apiEquivalentCostUsd:
            row.api_equivalent_cost_usd === null
              ? observation.apiEquivalentCostUsd
              : Number(row.api_equivalent_cost_usd),
          evidenceEligible:
            row.evidence_eligible === null
              ? observation.evidenceEligible
              : Boolean(row.evidence_eligible)
        })
      );
    });
  }

  async saveBenchmarkCampaign(
    campaign: BenchmarkCalibrationCampaign
  ): Promise<void> {
    this.run(
      `INSERT INTO benchmark_campaigns (
        id, status, payload, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        payload = excluded.payload,
        updated_at = excluded.updated_at`,
      [
        campaign.id,
        campaign.status,
        JSON.stringify(campaign),
        campaign.createdAt,
        campaign.updatedAt
      ]
    );
  }

  listBenchmarkCampaigns(limit = 20): BenchmarkCalibrationCampaign[] {
    return this.all(
      "SELECT payload FROM benchmark_campaigns ORDER BY updated_at DESC LIMIT ?",
      [limit]
    ).map(
      (row) => JSON.parse(String(row.payload)) as BenchmarkCalibrationCampaign
    );
  }

  async saveModels(models: ModelDescriptor[]): Promise<void> {
    const statement = this.db.prepare(
      `INSERT INTO model_registry (id, provider, payload, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         provider = excluded.provider,
         payload = excluded.payload,
         updated_at = excluded.updated_at`
    );
    const now = new Date().toISOString();
    for (const model of models) {
      statement.run(
        `${model.provider}:${model.id}`,
        model.provider,
        JSON.stringify(model),
        now
      );
    }
  }

  listModels(): ModelDescriptor[] {
    return this.all(
      "SELECT payload FROM model_registry ORDER BY provider, id"
    ).map((row) => JSON.parse(String(row.payload)) as ModelDescriptor);
  }

  saveGeneratedFusionPanel(panel: FusionPanel): void {
    if (panel.origin !== "generated_benchmark") {
      throw new Error(
        "Only benchmark-generated fusion panels belong in the generated panel registry."
      );
    }
    this.run(
      `INSERT INTO generated_fusion_panels (id, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
      [panel.id, JSON.stringify(panel), new Date().toISOString()]
    );
  }

  listGeneratedFusionPanels(): FusionPanel[] {
    return this.all(
      "SELECT payload FROM generated_fusion_panels ORDER BY updated_at DESC, id"
    ).map((row) => JSON.parse(String(row.payload)) as FusionPanel);
  }

  async saveCapabilityEvidenceSnapshot(
    source: CapabilityEvidenceSource,
    observations: CapabilityBenchmarkObservation[]
  ): Promise<void> {
    const invalid = observations.find(
      (observation) =>
        observation.sourceId !== source.id ||
        observation.snapshotId !== source.snapshotId
    );
    if (invalid) {
      throw new Error(
        `Capability observation ${invalid.id} does not belong to ${source.id}/${source.snapshotId}.`
      );
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.run(
        `INSERT INTO capability_evidence_sources (
          id, active_snapshot_id, payload, updated_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          active_snapshot_id = excluded.active_snapshot_id,
          payload = excluded.payload,
          updated_at = excluded.updated_at`,
        [
          source.id,
          source.snapshotId,
          JSON.stringify(source),
          source.retrievedAt
        ]
      );
      this.run(
        `INSERT INTO capability_evidence_snapshots (
          id, source_id, benchmark_version, content_sha256, payload, retrieved_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          benchmark_version = excluded.benchmark_version,
          content_sha256 = excluded.content_sha256,
          payload = excluded.payload,
          retrieved_at = excluded.retrieved_at`,
        [
          source.snapshotId,
          source.id,
          source.benchmarkVersion,
          source.contentSha256,
          JSON.stringify(source),
          source.retrievedAt
        ]
      );
      this.run(
        "DELETE FROM capability_benchmark_observations WHERE snapshot_id = ?",
        [source.snapshotId]
      );
      const statement = this.db.prepare(
        `INSERT INTO capability_benchmark_observations (
          id, source_id, snapshot_id, benchmark_id, model_id, subject_kind,
          normalized_score, routing_eligible, payload, retrieved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const observation of observations) {
        statement.run(
          observation.id,
          observation.sourceId,
          observation.snapshotId,
          observation.benchmarkId,
          observation.modelId ?? null,
          observation.subjectKind,
          observation.normalizedScore,
          observation.routingEligible ? 1 : 0,
          JSON.stringify(observation),
          observation.retrievedAt
        );
      }
      this.db.exec("COMMIT");
      this.cachedCapabilitySources = undefined;
      this.cachedActiveCapabilityObservations = undefined;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listCapabilityEvidenceSources(): CapabilityEvidenceSource[] {
    if (!this.cachedCapabilitySources) {
      this.cachedCapabilitySources = this.all(
        `SELECT payload FROM capability_evidence_sources
         ORDER BY id`
      ).map(
        (row) => JSON.parse(String(row.payload)) as CapabilityEvidenceSource
      );
    }
    return [...this.cachedCapabilitySources];
  }

  listCapabilityBenchmarkObservations(
    options: { activeOnly?: boolean; limit?: number } = {}
  ): CapabilityBenchmarkObservation[] {
    const limit = Math.max(1, Math.min(options.limit ?? 100_000, 250_000));
    if (options.activeOnly === false) {
      return this.all(
        `SELECT payload FROM capability_benchmark_observations
         ORDER BY retrieved_at DESC, id
         LIMIT ?`,
        [limit]
      ).map(
        (row) =>
          JSON.parse(String(row.payload)) as CapabilityBenchmarkObservation
      );
    }
    if (!this.cachedActiveCapabilityObservations) {
      this.cachedActiveCapabilityObservations = this.all(
        `SELECT observations.payload
         FROM capability_benchmark_observations observations
         INNER JOIN capability_evidence_sources sources
           ON sources.id = observations.source_id
          AND sources.active_snapshot_id = observations.snapshot_id
         ORDER BY observations.retrieved_at DESC, observations.id`
      ).map(
        (row) =>
          JSON.parse(String(row.payload)) as CapabilityBenchmarkObservation
      );
    }
    return this.cachedActiveCapabilityObservations.slice(0, limit);
  }

  listBenchmarkProfiles(): BenchmarkProfile[] {
    return this.all(
      `SELECT * FROM benchmark_profiles_v2
       ORDER BY capability_per_dollar DESC`
    ).map((row) => ({
      id: String(row.id),
      name: benchmarkProfileName(
        String(row.task_type),
        String(row.model_or_panel),
        parseCapabilityDomains(row.capability_domains)
      ),
      taskType: String(row.task_type) as TaskType,
      capabilityDomains: parseCapabilityDomains(row.capability_domains),
      modelOrPanel: String(row.model_or_panel),
      strategy: String(row.strategy) as ExecutionStrategy,
      harnessVersion: row.harness_version
        ? String(row.harness_version)
        : undefined,
      successRate: Number(row.success_rate),
      successLowerBound: Number(row.success_lower_bound),
      averageScore: Number(row.average_score),
      averageCostUsd: Number(row.average_cost_usd),
      medianCostUsd: Number(row.median_cost_usd),
      averageIncrementalCostUsd: nullableNumber(
        row.average_incremental_cost_usd
      ),
      medianIncrementalCostUsd: nullableNumber(
        row.median_incremental_cost_usd
      ),
      averageApiEquivalentCostUsd: nullableNumber(
        row.average_api_equivalent_cost_usd
      ),
      medianApiEquivalentCostUsd: nullableNumber(
        row.median_api_equivalent_cost_usd
      ),
      economicCostBases: parseEconomicCostBases(row.economic_cost_bases),
      p50LatencyMs: Number(row.p50_latency_ms),
      p95LatencyMs: Number(row.p95_latency_ms),
      averageLatencyMs: Number(row.p50_latency_ms),
      capabilityPerDollar: Number(row.capability_per_dollar),
      sampleSize: Number(row.sample_size),
      distinctCases: Number(row.distinct_cases ?? 0),
      pricedSampleSize: Number(row.priced_sample_size ?? 0),
      economicSampleSize: Number(
        row.economic_sample_size ?? row.priced_sample_size ?? 0
      ),
      evidenceSource: String(
        row.evidence_source ?? "smoke_legacy"
      ) as BenchmarkProfile["evidenceSource"],
      qualificationStatus: String(
        row.qualification_status ?? "learning"
      ) as BenchmarkProfile["qualificationStatus"],
      qualificationReason: String(row.qualification_reason ?? ""),
      usableByRouter: Boolean(row.usable_by_router),
      updatedAt: String(row.updated_at)
    }));
  }

  async setProfileUsable(id: string, usable: boolean): Promise<void> {
    if (usable) {
      const profile = this.get(
        `SELECT task_type, model_or_panel, strategy, sample_size,
                success_lower_bound, median_cost_usd, average_cost_usd,
                capability_domains, harness_version
         FROM benchmark_profiles_v2 WHERE id = ?`,
        [id]
      );
      if (!profile) throw new Error("Benchmark profile not found.");
      const evidence = this.get(
        `SELECT COUNT(*) AS sample_size,
                COUNT(DISTINCT suite_id || ':' || case_id) AS distinct_cases,
                SUM(CASE
                  WHEN economic_cost_usd > 0
                   AND COALESCE(economic_cost_basis, 'unknown') <> 'unknown'
                  THEN 1 ELSE 0 END) AS economic_samples
         FROM benchmark_observations
         WHERE task_type = ? AND model_or_panel = ? AND strategy = ?
           AND capability_domains = ?
           AND COALESCE(evidence_eligible, 1) = 1
           AND COALESCE(harness_version, 'legacy') = ?`,
        [
          String(profile.task_type),
          String(profile.model_or_panel),
          String(profile.strategy),
          String(profile.capability_domains ?? "[]"),
          String(profile.harness_version ?? "legacy")
        ]
      );
      const sampleSize = Number(evidence?.sample_size ?? 0);
      const distinctCases = Number(evidence?.distinct_cases ?? 0);
      const economicSamples = Number(evidence?.economic_samples ?? 0);
      if (sampleSize < 5) {
        throw new Error(
          "A route needs at least five functional benchmark samples before qualification. Smoke diagnostics do not count."
        );
      }
      if (distinctCases < 5) {
        throw new Error(
          "A route needs at least five distinct functional benchmark cases before qualification. Repeating one easy case is not sufficient evidence."
        );
      }
      if (Number(profile.success_lower_bound) < 0.6) {
        throw new Error(
          "The confidence-adjusted success rate is below the minimum router threshold."
        );
      }
      if (economicSamples < sampleSize) {
        throw new Error(
          "Every qualifying sample needs known comparable task economics. Unknown remote pricing and unmeasured local compute cannot be treated as free."
        );
      }
    }
    this.run(
      `UPDATE benchmark_profiles_v2
       SET usable_by_router = ?, manual_override = ?,
           qualification_reason = ?, updated_at = ? WHERE id = ?`,
      [
        usable ? 1 : 0,
        usable ? 1 : 0,
        usable
          ? "Manually enabled after functional evidence passed every qualification floor."
          : "Manually excluded from automatic routing.",
        new Date().toISOString(),
        id
      ]
    );
  }

  private rebuildProfile(
    taskType: TaskType,
    modelOrPanel: string,
    strategy: ExecutionStrategy,
    requestedCapabilityDomains: CapabilityDomainId[] = []
  ): void {
    const capabilityDomains = normalizeCapabilityDomains(
      requestedCapabilityDomains
    );
    const capabilityDomainsJson = JSON.stringify(capabilityDomains);
    const id = profileId(
      taskType,
      modelOrPanel,
      strategy,
      capabilityDomains
    );
    const latestHarnessVersion = String(
      this.get(
        `SELECT COALESCE(harness_version, 'legacy') AS harness_version
         FROM benchmark_observations
         WHERE task_type = ? AND model_or_panel = ? AND strategy = ?
           AND capability_domains = ?
         ORDER BY timestamp DESC, id DESC
         LIMIT 1`,
        [taskType, modelOrPanel, strategy, capabilityDomainsJson]
      )?.harness_version ?? "legacy"
    );
    const legacy = capabilityDomains.length
      ? []
      : this.all(
          `SELECT pass_fail, score, total_cost_usd, latency_ms
           FROM benchmark_results
           WHERE task_type = ? AND model_or_panel = ? AND strategy = ?`,
          [taskType, modelOrPanel, strategy]
        );
    const current = this.all(
      `SELECT suite_id, case_id, pass_fail, score, total_cost_usd,
              economic_cost_usd, economic_cost_basis,
              api_equivalent_cost_usd, latency_ms
       FROM benchmark_observations
       WHERE task_type = ? AND model_or_panel = ? AND strategy = ?
         AND capability_domains = ?
         AND COALESCE(evidence_eligible, 1) = 1
         AND COALESCE(harness_version, 'legacy') = ?`,
      [
        taskType,
        modelOrPanel,
        strategy,
        capabilityDomainsJson,
        latestHarnessVersion
      ]
    );
    // Exact-output smoke checks diagnose provider wiring. They must never be
    // mixed into the functional evidence used to qualify a production route.
    const evidenceSource = current.length ? "functional_v2" : "smoke_legacy";
    const rows = current.length ? current : legacy;
    if (!rows.length) {
      this.run("DELETE FROM benchmark_profiles_v2 WHERE id = ?", [id]);
      return;
    }

    const passes = rows.reduce((sum, row) => sum + Number(row.pass_fail), 0);
    const successRate = passes / rows.length;
    const economicCosts = rows
      .filter(hasKnownBenchmarkEconomics)
      .map((row) => Number(row.economic_cost_usd))
      .sort((a, b) => a - b);
    const incrementalCosts = rows
      .map((row) => Number(row.total_cost_usd))
      .sort((a, b) => a - b);
    const apiEquivalentCosts = rows
      .map((row) => nullableNumber(row.api_equivalent_cost_usd))
      .filter((value): value is number => value !== undefined)
      .sort((a, b) => a - b);
    const latencies = rows
      .map((row) => Number(row.latency_ms))
      .sort((a, b) => a - b);
    const averageScore =
      rows.reduce((sum, row) => sum + Number(row.score), 0) / rows.length;
    const averageCost = economicCosts.length
      ? economicCosts.reduce((sum, cost) => sum + cost, 0) /
        economicCosts.length
      : 0;
    const averageIncrementalCost =
      incrementalCosts.reduce((sum, cost) => sum + cost, 0) /
      incrementalCosts.length;
    const averageApiEquivalentCost = apiEquivalentCosts.length
      ? apiEquivalentCosts.reduce((sum, cost) => sum + cost, 0) /
        apiEquivalentCosts.length
      : undefined;
    const lowerBound = wilsonLowerBound(passes, rows.length);
    const distinctCases = current.length
      ? new Set(
          current.map((row) => `${String(row.suite_id)}:${String(row.case_id)}`)
        ).size
      : 0;
    const economicSampleSize = economicCosts.length;
    const economicCostBases = [
      ...new Set(
        rows
          .filter(hasKnownBenchmarkEconomics)
          .map((row) => String(row.economic_cost_basis))
      )
    ] as BenchmarkEconomicCostBasis[];
    const autoQualified =
      evidenceSource === "functional_v2" &&
      rows.length >= 5 &&
      distinctCases >= 5 &&
      lowerBound >= 0.6 &&
      economicSampleSize === rows.length;
    const existing = this.get(
      `SELECT usable_by_router, manual_override
       FROM benchmark_profiles_v2 WHERE id = ?`,
      [id]
    );
    const manualOverride =
      existing?.manual_override === null || existing?.manual_override === undefined
        ? undefined
        : Number(existing.manual_override);
    const usableByRouter =
      manualOverride === 0 ? false : autoQualified;
    const qualificationStatus =
      evidenceSource === "smoke_legacy"
        ? "smoke_only"
        : autoQualified
          ? "qualified"
          : "learning";
    const qualificationReason = qualificationReasonFor({
      evidenceSource,
      sampleSize: rows.length,
      distinctCases,
      lowerBound,
      economicSampleSize,
      manuallyDisabled: manualOverride === 0
    });

    this.run(
      `INSERT OR REPLACE INTO benchmark_profiles_v2 (
        id, task_type, capability_domains, model_or_panel, strategy,
        harness_version, success_rate,
        success_lower_bound, average_score, average_cost_usd,
        median_cost_usd, average_incremental_cost_usd,
        median_incremental_cost_usd, average_api_equivalent_cost_usd,
        median_api_equivalent_cost_usd, economic_cost_bases,
        p50_latency_ms, p95_latency_ms,
        capability_per_dollar, sample_size, distinct_cases,
        priced_sample_size, economic_sample_size, evidence_source, qualification_status,
        qualification_reason, usable_by_router, manual_override, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        taskType,
        capabilityDomainsJson,
        modelOrPanel,
        strategy,
        current.length ? latestHarnessVersion : "legacy",
        successRate,
        lowerBound,
        averageScore,
        averageCost,
        percentile(economicCosts, 0.5),
        averageIncrementalCost,
        percentile(incrementalCosts, 0.5),
        averageApiEquivalentCost ?? null,
        apiEquivalentCosts.length
          ? percentile(apiEquivalentCosts, 0.5)
          : null,
        JSON.stringify(economicCostBases),
        percentile(latencies, 0.5),
        percentile(latencies, 0.95),
        lowerBound / Math.max(averageCost, 0.000001),
        rows.length,
        distinctCases,
        economicSampleSize,
        economicSampleSize,
        evidenceSource,
        qualificationStatus,
        qualificationReason,
        usableByRouter ? 1 : 0,
        manualOverride ?? null,
        new Date().toISOString()
      ]
    );
  }

  private migrateLegacyTasks(): void {
    const rows = this.all(
      "SELECT payload FROM tasks WHERE id NOT IN (SELECT id FROM agent_runs)"
    );
    for (const row of rows) {
      const task = normalizeLegacyTask(
        JSON.parse(String(row.payload)) as AgentTask
      );
      this.run(
        `INSERT OR IGNORE INTO agent_runs (
          id, payload, status, workspace_path, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          task.id,
          JSON.stringify(task),
          task.status,
          task.workspacePath ?? null,
          task.createdAt,
          task.updatedAt
        ]
      );
    }
  }

  private sumChargesSince(start: string): number {
    return Number(
      this.get(
        `SELECT COALESCE(SUM(total_cost_usd), 0) AS total
         FROM model_charges WHERE created_at >= ?`,
        [start]
      )?.total ?? 0
    );
  }

  private recordMigration(version: number): void {
    this.run(
      "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)",
      [version, new Date().toISOString()]
    );
  }

  private run(sql: string, values: SqlValue[] = []): void {
    this.db.prepare(sql).run(...values);
  }

  private addColumnIfMissing(table: string, column: string, definition: string): void {
    if (!/^[a-z0-9_]+$/.test(table) || !/^[a-z_]+$/.test(column) || !/^[A-Z ]+$/.test(definition)) {
      throw new Error("Invalid telemetry migration identifier.");
    }
    const exists = this.all(`PRAGMA table_info(${table})`).some(
      (row) => String(row.name) === column
    );
    if (!exists) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private get(sql: string, values: SqlValue[] = []): Row | undefined {
    return this.db.prepare(sql).get(...values) as Row | undefined;
  }

  private all(sql: string, values: SqlValue[] = []): Row[] {
    return this.db.prepare(sql).all(...values) as Row[];
  }
}

function spendWindow(
  limitUsd: number,
  spentUsd: number,
  reservedUsd: number,
  resetsAt: Date
): SpendSummary["daily"] {
  return {
    limitUsd,
    spentUsd,
    reservedUsd,
    remainingUsd: Math.max(0, limitUsd - spentUsd - reservedUsd),
    resetsAt: resetsAt.toISOString()
  };
}

export function profileId(
  taskType: TaskType,
  modelOrPanel: string,
  strategy: ExecutionStrategy,
  capabilityDomains: CapabilityDomainId[] = []
): string {
  const normalizedDomains = normalizeCapabilityDomains(capabilityDomains);
  const realmSuffix = normalizedDomains.length
    ? `:realms:${createHash("sha256")
        .update(normalizedDomains.join("|"))
        .digest("hex")
        .slice(0, 16)}`
    : "";
  return `${taskType}:${strategy}:${modelOrPanel}${realmSuffix}`
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-");
}

function normalizeCapabilityDomains(
  domains: CapabilityDomainId[] | undefined
): CapabilityDomainId[] {
  return [...new Set((domains ?? []).filter(Boolean))].sort((left, right) =>
    left.localeCompare(right)
  );
}

function parseCapabilityDomains(value: SqlValue | undefined): CapabilityDomainId[] {
  if (value === undefined || value === null) return [];
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed)
      ? normalizeCapabilityDomains(
          parsed.filter(
            (item): item is CapabilityDomainId => typeof item === "string"
          )
        )
      : [];
  } catch {
    return [];
  }
}

const BENCHMARK_ECONOMIC_COST_BASES = new Set<BenchmarkEconomicCostBasis>([
  "provider_reported",
  "catalog_estimate",
  "local_compute_estimate",
  "subscription_capacity_estimate",
  "legacy_incremental_spend",
  "mixed",
  "unknown"
]);

function normalizeBenchmarkObservationEconomics(
  observation: BenchmarkObservation
): BenchmarkObservation {
  const incrementalCostUsd =
    finiteNonnegativeNumber(observation.incrementalCostUsd) ??
    finiteNonnegativeNumber(observation.totalCostUsd) ??
    0;
  const explicitEconomicCost = finitePositiveNumber(
    observation.economicCostUsd
  );
  const explicitBasis = validBenchmarkEconomicCostBasis(
    observation.economicCostBasis
  );
  const economicCostUsd =
    explicitEconomicCost ??
    (incrementalCostUsd > 0 ? incrementalCostUsd : undefined);
  const economicCostBasis =
    economicCostUsd === undefined
      ? "unknown"
      : explicitBasis && explicitBasis !== "unknown"
        ? explicitBasis
        : "legacy_incremental_spend";
  return {
    ...observation,
    totalCostUsd: incrementalCostUsd,
    incrementalCostUsd,
    economicCostUsd,
    economicCostBasis,
    apiEquivalentCostUsd: finiteNonnegativeNumber(
      observation.apiEquivalentCostUsd
    )
  };
}

function normalizeBenchmarkEvidenceEligibility(
  observation: BenchmarkObservation
): BenchmarkObservation {
  const inferredReason =
    observation.strategy === "fusion_panel" &&
    INVALID_FUSION_HARNESS_VERSIONS.has(
      observation.harnessVersion?.trim() ?? "legacy"
    )
      ? "Fusion harness 2.2.0 did not guarantee that a disabled experimental panel executed every member; this cohort is invalidated and must be rerun."
      : observation.setupPassed === false
      ? "Fixture setup failed before route execution."
      : /Benchmark run paused for human input|Benchmark campaign cancelled/iu.test(
            observation.notes ?? ""
          )
        ? "Harness control interrupted route execution."
        : observation.oracleResults?.some((result) => !result.supported)
          ? "Required verifier infrastructure was unavailable."
          : undefined;
  const evidenceExclusionReason =
    observation.evidenceExclusionReason ?? inferredReason;
  const evidenceEligible =
    observation.evidenceEligible !== false && !inferredReason;
  return {
    ...observation,
    evidenceEligible,
    evidenceExclusionReason: evidenceEligible
      ? undefined
      : evidenceExclusionReason ??
        "The observation is not attributable to the measured route."
  };
}

function hasKnownBenchmarkEconomics(row: Row): boolean {
  const basis = validBenchmarkEconomicCostBasis(row.economic_cost_basis);
  return (
    finitePositiveNumber(row.economic_cost_usd) !== undefined &&
    basis !== undefined &&
    basis !== "unknown"
  );
}

function parseEconomicCostBases(
  value: SqlValue | undefined
): BenchmarkEconomicCostBasis[] {
  if (value === undefined || value === null) return [];
  try {
    const parsed = JSON.parse(String(value));
    if (!Array.isArray(parsed)) return [];
    return [
      ...new Set(
        parsed
          .map(validBenchmarkEconomicCostBasis)
          .filter(
            (item): item is BenchmarkEconomicCostBasis =>
              item !== undefined && item !== "unknown"
          )
      )
    ];
  } catch {
    return [];
  }
}

function validBenchmarkEconomicCostBasis(
  value: unknown
): BenchmarkEconomicCostBasis | undefined {
  const normalized = typeof value === "string" ? value : String(value ?? "");
  return BENCHMARK_ECONOMIC_COST_BASES.has(
    normalized as BenchmarkEconomicCostBasis
  )
    ? (normalized as BenchmarkEconomicCostBasis)
    : undefined;
}

function nullableNumber(value: SqlValue | undefined): number | undefined {
  return finiteNonnegativeNumber(value);
}

function finiteNonnegativeNumber(value: unknown): number | undefined {
  const parsed = Number(value);
  return value !== undefined &&
    value !== null &&
    Number.isFinite(parsed) &&
    parsed >= 0
    ? parsed
    : undefined;
}

function finitePositiveNumber(value: unknown): number | undefined {
  const parsed = finiteNonnegativeNumber(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

function benchmarkProfileName(
  taskType: string,
  modelOrPanel: string,
  domains: CapabilityDomainId[]
): string {
  if (!domains.length) return `${taskType}: ${modelOrPanel}`;
  const visible = domains.slice(0, 3).join(", ");
  const remaining =
    domains.length > 3 ? ` +${domains.length - 3}` : "";
  return `${taskType} [${visible}${remaining}]: ${modelOrPanel}`;
}

function qualificationReasonFor(input: {
  evidenceSource: "functional_v2" | "smoke_legacy";
  sampleSize: number;
  distinctCases: number;
  lowerBound: number;
  economicSampleSize: number;
  manuallyDisabled: boolean;
}): string {
  if (input.evidenceSource === "smoke_legacy") {
    return "Smoke diagnostics verify provider wiring only and cannot qualify a route.";
  }
  if (input.manuallyDisabled) {
    return "Functional evidence is present, but this route was manually excluded from automatic routing.";
  }
  const blockers: string[] = [];
  if (input.sampleSize < 5) {
    blockers.push(`${5 - input.sampleSize} more functional sample(s)`);
  }
  if (input.distinctCases < 5) {
    blockers.push(`${5 - input.distinctCases} more distinct case(s)`);
  }
  if (input.lowerBound < 0.6) {
    blockers.push("a Wilson lower bound of at least 60%");
  }
  if (input.economicSampleSize < input.sampleSize) {
    blockers.push(
      `${input.sampleSize - input.economicSampleSize} sample(s) with known task economics`
    );
  }
  return blockers.length
    ? `Learning: needs ${blockers.join(", ")}.`
    : "Automatically qualified from distinct functional cases, conservative success, and known comparable task economics.";
}

function wilsonLowerBound(successes: number, total: number, z = 1.96): number {
  if (!total) return 0;
  const proportion = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = proportion + (z * z) / (2 * total);
  const margin =
    z *
    Math.sqrt(
      (proportion * (1 - proportion)) / total +
        (z * z) / (4 * total * total)
    );
  return Math.max(0, (centre - margin) / denominator);
}

function percentile(values: number[], quantile: number): number {
  if (!values.length) return 0;
  const index = Math.min(
    values.length - 1,
    Math.max(0, Math.ceil(quantile * values.length) - 1)
  );
  return values[index] ?? 0;
}

function normalizeLegacyTask(task: AgentTask): AgentTask {
  const budget = task.budget ?? {
    maxCostUsd: task.plan?.maxBudgetUsd ?? 0.5,
    maxInputTokens: 250_000,
    maxOutputTokens: 40_000,
    maxTurns: 20,
    maxToolCalls: 50,
    maxWallTimeMs: 30 * 60_000
  };
  return {
    ...task,
    taskSpec: task.taskSpec
      ? {
          ...task.taskSpec,
          domain:
            task.taskSpec.domain ?? domainForTaskType(task.taskSpec.taskType)
        }
      : undefined,
    routePlan: task.routePlan
      ? {
          ...task.routePlan,
          modelStrategy:
            task.routePlan.modelStrategy ?? task.routePlan.strategy,
          domain:
            task.routePlan.domain ?? domainForTaskType(task.routePlan.taskType)
        }
      : undefined,
    plan: task.plan
      ? {
          ...task.plan,
          modelStrategy: task.plan.modelStrategy ?? task.plan.strategy,
          domain: task.plan.domain ?? domainForTaskType(task.plan.taskType)
        }
      : task.routePlan,
    originalPrompt: task.originalPrompt ?? task.prompt,
    prompt: task.prompt ?? task.originalPrompt,
    trustPreset: task.trustPreset ?? "supervised",
    environmentKind: task.environmentKind ?? "local_checkout",
    budget,
    inputTokens: task.inputTokens ?? 0,
    outputTokens: task.outputTokens ?? 0,
    turns: task.turns ?? 0,
    toolCalls: task.toolCalls ?? 0,
    retryCount: task.retryCount ?? 0,
    controllerRole: task.controllerRole ?? "controller",
    activeRoles: task.activeRoles ?? ["controller"]
  };
}

function domainForTaskType(taskType: TaskType): TaskDomain {
  if (
    ["code_editing", "bug_fixing", "test_repair", "repo_qa", "refactoring", "completion"].includes(
      taskType
    )
  ) {
    return "software";
  }
  if (taskType === "financial_analysis") return "finance";
  if (taskType === "research_synthesis") return "research";
  if (taskType === "spreadsheet_analysis") return "operations";
  if (taskType === "business_analysis" || taskType === "document_work") {
    return "business";
  }
  return "general";
}

function runToLegacyTask(run: AgentRun): AgentTask {
  const task = run as AgentTask;
  return normalizeLegacyTask({
    ...task,
    prompt: task.prompt ?? run.originalPrompt,
    plan: task.plan ?? run.routePlan
  });
}
