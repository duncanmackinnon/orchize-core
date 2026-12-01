import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ModelConferenceRoom } from "./model-conference-room.js";

describe("ModelConferenceRoom: Multi-Agent Staging & User Chair Seat", () => {
  it("allows specialist agents to convene and post unique perspectives to the whiteboard", () => {
    const conference = new ModelConferenceRoom(
      "task-cross-domain-1",
      "Reconcile Q3 SaaS Invoices & Build Auto-Payment API",
      "specialist_fusion_required",
      2
    );

    // 1. Add specialist participants
    conference.addParticipant({
      id: "agent_finance",
      role: "financial_analyst",
      displayName: "Claude 3.5 Sonnet (Finance)",
      provider: "anthropic",
      model: "claude-3-5-sonnet",
      perspective: "Strict accounting reconciliation, SOX compliance, minor-unit currency checks",
      costToDateUsd: 0.045
    });

    conference.addParticipant({
      id: "agent_code",
      role: "code_implementer",
      displayName: "Codex CLI (Software)",
      provider: "codex",
      model: "gpt-4o",
      perspective: "Fast TypeScript microservice, idempotency keys, SQLite WAL storage",
      costToDateUsd: 0.038
    });

    // 2. Specialists post to the whiteboard
    conference.postToWhiteboard({
      authorId: "agent_finance",
      topic: "currency_precision",
      kind: "perspective",
      content: "All monetary amounts must be stored as integer cents (minor units) to prevent float rounding errors."
    });

    conference.postToWhiteboard({
      authorId: "agent_code",
      topic: "database_schema",
      kind: "claim",
      content: "Schema will use BIGINT for invoice_total_minor_units and indexed idempotency_key."
    });

    const snapshot = conference.getSnapshot();
    assert.equal(snapshot.participants.length, 2);
    assert.equal(snapshot.whiteboard.length, 2);
    assert.equal(snapshot.status, "convened");
    assert.equal(snapshot.hasDisagreements, false);
    assert.ok(snapshot.totalCostUsd > 0.08);
  });

  it("detects disagreements and allows the user to take the Chair Seat to rule and steer", () => {
    const conference = new ModelConferenceRoom(
      "task-auth-debate",
      "Authentication Architecture",
      "architectural_divergence",
      3
    );

    conference.addParticipant({
      id: "agent_fast",
      role: "pragmatic_engineer",
      displayName: "Llama 3.3 70B (Local)",
      provider: "local",
      model: "llama-3.3-70b",
      perspective: "Simple session cookies with HttpOnly flag",
      costToDateUsd: 0.0
    });

    conference.addParticipant({
      id: "agent_security",
      role: "security_auditor",
      displayName: "Gemini 1.5 Pro",
      provider: "google",
      model: "gemini-1.5-pro",
      perspective: "JWT with RS256 asymmetric keys and short-lived access tokens",
      costToDateUsd: 0.02
    });

    // An open disagreement arises
    conference.postToWhiteboard({
      authorId: "agent_security",
      topic: "token_strategy",
      kind: "disagreement",
      content: "Session cookies cannot be shared with mobile companion without full CORS credentials."
    });

    let snapshot = conference.getSnapshot();
    assert.equal(snapshot.hasDisagreements, true);
    assert.equal(snapshot.status, "in_debate");

    // Human User takes the Chair Seat and rules
    const intervention = conference.chairIntervention({
      action: "rule_disagreement",
      targetTopicId: "token_strategy",
      ruling: "Adopt session tokens signed via HMAC with SHA-256 for local LAN, as specified in Orchize execution plan."
    });

    assert.equal(intervention.action, "rule_disagreement");
    snapshot = conference.getSnapshot();
    assert.equal(snapshot.status, "user_intervened");
    assert.ok(snapshot.whiteboard.some((item) => item.content.includes("[User Chair Ruling]")));

    // User Chair orders adjournment and execution
    conference.chairIntervention({
      action: "adjourn_and_execute"
    });

    snapshot = conference.getSnapshot();
    assert.equal(snapshot.status, "adjourned");
  });

  it("strictly bounds maximum rounds to prevent runaway token spend", () => {
    const conference = new ModelConferenceRoom("task-bounded-loop", "Optimization Task", "review", 2);

    assert.equal(conference.advanceRound(), true); // Round 2
    assert.equal(conference.advanceRound(), false); // Cannot exceed max 2 rounds
    assert.equal(conference.getSnapshot().status, "adjourned");
  });
});
