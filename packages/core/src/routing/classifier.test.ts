import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyTask } from "./classifier.js";

describe("classifyTask", () => {
  it("keeps subscription adapter implementation reviews in software even when they discuss usage and API spend", () => {
    for (const prompt of ["Read-only Orchize implementation review in the repository. Inspect the MCP provider filter, subscription readiness and usage windows; retain zero API spend.", "Review the routing engine and adapter integration for Gemini subscription usage limits."]) {
      assert.equal(classifyTask(prompt).taskType, "review_judging"); assert.equal(classifyTask(prompt).domain, "software");
    }
    assert.equal(classifyTask("Prepare an AI subscription budget and compare Gemini pricing").taskType, "business_analysis");
  });
  it("keeps general evaluation separate from financial valuation", () => {
    for (const prompt of ["Repair evaluation case zero", "Prepare a model evaluation protocol", "Inspect reevaluation results"]) {
      assert.notEqual(classifyTask(prompt).taskType, "financial_analysis");
      assert.notEqual(classifyTask(prompt).domain, "finance");
    }
    for (const prompt of ["Prepare a company valuation", "Compare company valuations", "Analyze cash flows and forecasting"]) {
      assert.equal(classifyTask(prompt).taskType, "financial_analysis");
    }
  });
  it("classifies the first milestone prompt as test repair", () => {
    assert.deepEqual(
      {
        taskType: classifyTask("fix the failing test").taskType,
        riskLevel: classifyTask("fix the failing test").riskLevel
      },
      {
        taskType: "test_repair",
        riskLevel: "medium"
      }
    );
  });

  it("raises security-sensitive work to critical risk", () => {
    assert.equal(
      classifyTask("rewrite production auth credential handling").riskLevel,
      "critical"
    );
  });

  it("classifies finance and research work outside the IDE domain", () => {
    assert.deepEqual(
      {
        domain: classifyTask(
          "analyze the budget variance and cash flow forecast"
        ).domain,
        taskType: classifyTask(
          "analyze the budget variance and cash flow forecast"
        ).taskType
      },
      { domain: "finance", taskType: "financial_analysis" }
    );
    assert.equal(
      classifyTask("research and compare vendors for our finance team")
        .taskType,
      "research_synthesis"
    );
  });

  it("does not treat CFO AI adoption and cost optimization plans as code edits", () => {
    const result = classifyTask(
      "Create a CFO-ready adoption plan for using existing ChatGPT and Claude seats before API spend, with metrics for whether Orchize should move to API-only later."
    );

    assert.equal(result.domain, "finance");
    assert.equal(result.taskType, "business_analysis");
  });

  it("still classifies real app and project creation as software work", () => {
    const result = classifyTask(
      "Build a small mobile landing page app with HTML, CSS, and tests."
    );

    assert.equal(result.domain, "software");
    assert.equal(result.taskType, "code_editing");
  });

  it("classifies an Orchize infographic as document work rather than a software plan", () => {
    const result = classifyTask(
      "Generate me an infographic on what Orchize is"
    );

    assert.equal(result.domain, "business");
    assert.equal(result.taskType, "document_work");
    assert.equal(result.riskLevel, "low");
  });

  it("does not mistake software artifacts for document work when their verbs are creative", () => {
    for (const prompt of [
      "Design a document database schema for the application",
      "Generate an email API endpoint for the app"
    ]) {
      const result = classifyTask(prompt);

      assert.notEqual(result.taskType, "document_work", prompt);
      assert.notEqual(result.domain, "business", prompt);
    }
  });

  it("keeps explicit Flask test repair ahead of incidental write-policy language", () => {
    const result = classifyTask(
      "Fix the Toronto weather Flask app end to end. First run the tests and inspect every failure. Correct the broken tests, add pytest to requirements, and request approval for writes or commands when policy requires it."
    );

    assert.equal(result.domain, "software");
    assert.equal(result.taskType, "test_repair");
    assert.equal(result.riskLevel, "medium");
  });

  it("classifies a source-of-truth Flask refactor as software rather than research", () => {
    const result = classifyTask(
      "Refactor the verified Toronto weather app to one source of truth. Keep the Flask implementation in app/__init__.py, replace app.py with a thin launcher, strengthen tests, and assert requests.get is called once."
    );

    assert.equal(result.domain, "software");
    assert.equal(result.taskType, "refactoring");
    assert.equal(result.riskLevel, "medium");
  });

  it("keeps read-only repository inspection out of project creation", () => {
    const result = classifyTask(
      "Inspect package.json in this attached repository and report the package name. Do not write files."
    );

    assert.equal(result.domain, "software");
    assert.equal(result.taskType, "repo_qa");
    assert.equal(result.riskLevel, "low");
  });

  it("classifies an Orchize enhancement plan as planning, not code editing", () => {
    const result = classifyTask(
      "Build a plan to enhance the optimization tracking metrics of orchize"
    );

    assert.equal(result.domain, "software");
    assert.equal(result.taskType, "planning");
    assert.equal(result.riskLevel, "low");
  });

  it("does not mistake incidental finance and security terms in a pasted research report for intent", () => {
    const report = [
      "# Best Benchmark Resources for Orchize Model Routing",
      "The strongest benchmarking strategy combines quality, latency, throughput, and cost evaluation.",
      "x".repeat(6_000),
      "Appendix: compare financial analysis, production auth security, secrets, and database migration workloads."
    ].join("\n\n");

    const result = classifyTask(report);

    assert.equal(result.domain, "research");
    assert.equal(result.taskType, "research_synthesis");
    assert.equal(result.riskLevel, "low");
  });

  it("honors an explicit instruction attached to a long document", () => {
    const prompt = [
      "# Benchmark notes",
      "x".repeat(6_000),
      "Task: implement the approved plan in the Orchize codebase."
    ].join("\n\n");

    const result = classifyTask(prompt);

    assert.equal(result.domain, "software");
    assert.equal(result.taskType, "code_editing");
    assert.equal(result.riskLevel, "medium");
  });

  it("does not turn a read-only audit of tested behavior into test repair", () => {
    const result = classifyTask("Read-only audit of the phone approval lifecycle in this repository. Separate tested behavior from real-device evidence and identify cross-component failure cases. Do not modify any files.");
    assert.equal(result.taskType, "review_judging");
    assert.equal(result.domain, "software");
    assert.equal(result.riskLevel, "low");
  });

  it("does not select repository access from a negated inspection instruction", () => {
    const result = classifyTask("Answer from the supplied text only. Do not inspect files or access the workspace.");
    assert.notEqual(result.taskType, "repo_qa");
    assert.notEqual(result.taskType, "code_editing");
  });

  it("preserves affirmative work after a negated clause, including its risk", () => {
    for (const prompt of [
      "Do not inspect files and instead fix production auth in the app.",
      "Do not read files, fix production auth in the app.",
      "Without reading files, rewrite production auth handling."
    ]) {
      assert.equal(classifyTask(prompt).riskLevel, "critical", prompt);
    }
  });

  it("measures concrete source edits as software work rather than plans or business analysis", () => {
    const typo = classifyTask("Fix the typo in README.md title");
    assert.equal(typo.taskType, "code_editing");
    assert.equal(typo.domain, "software");
    const refactor = classifyTask("Refactor the router optimizer to support multi-pool subscription capacity with tests");
    assert.equal(refactor.taskType, "refactoring");
    assert.equal(refactor.domain, "software");
    assert.equal(classifyTask("Rename the helper in src/utils.ts").taskType, "code_editing");
    assert.equal(classifyTask("Prepare an AI subscription budget and compare Gemini pricing").taskType, "business_analysis");
    assert.equal(classifyTask("Fix our onboarding plan for new hires").domain, "general");
  });

  it("classifies UI component deletes as software code_editing at medium risk while preserving destructive high/critical deletes", () => {
    const uiBtn = classifyTask("delete this button");
    assert.equal(uiBtn.domain, "software");
    assert.equal(uiBtn.taskType, "code_editing");
    assert.equal(uiBtn.riskLevel, "medium");

    assert.equal(classifyTask("delete the production database").riskLevel, "critical");
    assert.equal(classifyTask("delete the database").riskLevel, "high");
    assert.equal(classifyTask("delete the entire repository").riskLevel, "high");
    const bizCard = classifyTask("Prepare a business card pricing budget and forecast");
    assert.notEqual(bizCard.taskType, "code_editing");
    assert.equal(bizCard.taskType, "financial_analysis");
    assert.equal(bizCard.domain, "finance");
  });

  it("does not raise non-software prose 'write' prompts to medium risk while guarding mutable file/system writes", () => {
    const prose = classifyTask(
      "Write a single customer-facing sentence explaining a 24-hour shipping delay"
    );
    assert.equal(prose.riskLevel, "low");

    const configWrite = classifyTask("Write a config file for the local server");
    assert.equal(configWrite.riskLevel, "medium");

    const dbMigration = classifyTask("Write a database migration file");
    assert.equal(dbMigration.riskLevel, "critical");
  });

  it("does not read repository work into ordinary words that contain repo or report", () => {
    const prompt = "Store policy: requests reported within 30 days get a refund and later ones get store credit. Classify each request: (1) day 12; (2) day 41. Return a JSON array.";
    assert.notEqual(classifyTask(prompt).taskType, "repo_qa");
    assert.equal(classifyTask(prompt).domain, "general");
    assert.equal(classifyTask("Find the file in the repository that defines the retry policy").taskType, "repo_qa");
    assert.equal(classifyTask("Inspect the package.json scripts and report the build command").taskType, "repo_qa");
  });

  it("treats quoted sentences as material to work on, not as instructions", () => {
    const prompt = 'Sort each customer message into billing or access. 1. "I was charged twice for my plan" 2. "The login page keeps reloading after I update my password" Return a JSON array.';
    assert.notEqual(classifyTask(prompt).taskType, "code_editing");
    assert.notEqual(classifyTask(prompt).domain, "software");
    assert.equal(classifyTask('Fix the login page redirect in src/auth.ts so "Sign in" works').taskType, "code_editing");
    assert.equal(classifyTask('Rename the "Save" button component in src/ui.tsx').taskType, "code_editing");
  });
});
