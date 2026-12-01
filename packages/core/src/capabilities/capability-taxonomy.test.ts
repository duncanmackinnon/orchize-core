import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { inferCapabilityRequirements } from "./capability-taxonomy.js";

describe("capability taxonomy", () => {
  it("recognizes composite subject, language, and interface requirements", () => {
    const requirements = inferCapabilityRequirements(
      "Build a responsive TypeScript dashboard for reviewing clinical genetics results and physics calculations.",
      "code_editing"
    );
    const domains = new Set(
      requirements.map((requirement) => requirement.domain)
    );

    assert.ok(domains.has("code_editing"));
    assert.ok(domains.has("software_engineering"));
    assert.ok(domains.has("programming_language:typescript"));
    assert.ok(domains.has("ui_implementation"));
    assert.ok(domains.has("medicine"));
    assert.ok(domains.has("biology"));
    assert.ok(domains.has("physics"));
  });

  it("adds finance and data-analysis realms from task intent", () => {
    const requirements = inferCapabilityRequirements(
      "Explain the budget variance and cash flow trend.",
      "financial_analysis"
    );
    const domains = requirements.map((requirement) => requirement.domain);

    assert.ok(domains.includes("finance"));
    assert.ok(domains.includes("data_analysis"));
  });

  it("recognizes stateful enterprise workflow realms", () => {
    const requirements = inferCapabilityRequirements(
      "Handle a customer support refund, rebook the hotel reservation, and apply a shopping cart promo code.",
      "business_analysis"
    );
    const domains = requirements.map((requirement) => requirement.domain);

    assert.ok(domains.includes("business"));
    assert.ok(domains.includes("customer_service"));
    assert.ok(domains.includes("travel"));
    assert.ok(domains.includes("commerce"));
  });

  it("treats spreadsheet execution as a specific measured realm", () => {
    const requirements = inferCapabilityRequirements(
      "Audit this workbook.",
      "spreadsheet_analysis"
    );
    const domains = requirements.map((requirement) => requirement.domain);

    assert.ok(domains.includes("spreadsheet_work"));
    assert.ok(domains.includes("data_analysis"));
    assert.ok(domains.includes("tool_use"));
  });

  it("separates practical biology workflows instead of using one broad score", () => {
    const requirements = inferCapabilityRequirements(
      "Design primers for a plasmid, inspect the DNA sequence, interpret the scientific figure, and compare the clinical trial evidence.",
      "research_synthesis"
    );
    const domains = requirements.map((requirement) => requirement.domain);

    assert.ok(domains.includes("biology"));
    assert.ok(domains.includes("biology:molecular_cloning"));
    assert.ok(domains.includes("biology:sequence_analysis"));
    assert.ok(domains.includes("biology:figure_understanding"));
    assert.ok(domains.includes("biology:clinical_trials"));
    assert.ok(domains.includes("medicine"));
  });

  it("maps single-cell analysis to functional scBench-level realms", () => {
    const domains = inferCapabilityRequirements(
      "Use Scanpy on this scRNA-seq AnnData file, run QC and normalization, cluster the cells, annotate cell types, and calculate differential expression.",
      "research_synthesis"
    ).map((requirement) => requirement.domain);

    assert.ok(domains.includes("biology"));
    assert.ok(domains.includes("biology:bioinformatics"));
    assert.ok(domains.includes("biology:single_cell_analysis"));
    assert.ok(domains.includes("biology:single_cell_quality_control"));
    assert.ok(domains.includes("biology:single_cell_normalization"));
    assert.ok(domains.includes("biology:single_cell_clustering"));
    assert.ok(domains.includes("biology:cell_typing"));
    assert.ok(domains.includes("biology:differential_expression"));
  });

  it("recognizes executable scientific coding and reproduction work", () => {
    const requirements = inferCapabilityRequirements(
      "Reproduce the published study by running its research code and implement the numerical simulation used in the paper.",
      "research_synthesis"
    );
    const domains = requirements.map((requirement) => requirement.domain);

    assert.ok(domains.includes("scientific_reproduction"));
    assert.ok(domains.includes("scientific_coding"));
    assert.ok(domains.includes("research"));
  });

  it("recognizes executable multi-database data-agent work", () => {
    const requirements = inferCapabilityRequirements(
      "Analyze data across the PostgreSQL and DuckDB databases, join the records, and answer this data question.",
      "business_analysis"
    );
    const domains = requirements.map((requirement) => requirement.domain);

    assert.ok(domains.includes("data_agent"));
    assert.ok(domains.includes("database_work"));
    assert.ok(domains.includes("business"));
  });

  it("does not turn a medical review into code-review capability", () => {
    const requirements = inferCapabilityRequirements(
      "Review this de-identified patient record for medication safety issues and produce a clinical documentation draft.",
      "review_judging"
    );
    const domains = requirements.map((requirement) => requirement.domain);

    assert.ok(domains.includes("medicine"));
    assert.ok(domains.includes("medicine:ehr"));
    assert.ok(domains.includes("medicine:safety"));
    assert.ok(domains.includes("medicine:clinical_documentation"));
    assert.ok(!domains.includes("code_review"));
  });

  it("maps multimodal clinical tool work to direct MedCTA-level realms", () => {
    const domains = inferCapabilityRequirements(
      "Choose the right OCR and search tools to inspect this de-identified radiology image, call each tool with valid arguments, and keep the clinical answer grounded in the evidence.",
      "research_synthesis"
    ).map((requirement) => requirement.domain);

    assert.ok(domains.includes("medicine"));
    assert.ok(domains.includes("medicine:clinical_tool_use"));
    assert.ok(domains.includes("medicine:clinical_tool_selection"));
    assert.ok(domains.includes("medicine:clinical_tool_arguments"));
    assert.ok(domains.includes("medicine:multimodal"));
    assert.ok(domains.includes("medicine:clinical_faithfulness"));
    assert.ok(domains.includes("tool_use"));

    const protocolDomains = inferCapabilityRequirements(
      "Follow the clinical tool protocol exactly for this patient workflow.",
      "research_synthesis"
    ).map((requirement) => requirement.domain);
    assert.ok(protocolDomains.includes("medicine:clinical_tool_protocol"));
  });

  it("retains code-review capability for an actual source review", () => {
    const requirements = inferCapabilityRequirements(
      "Review this pull request diff for source-code correctness and test regressions.",
      "review_judging"
    );
    assert.ok(
      requirements.some((requirement) => requirement.domain === "code_review")
    );
  });

  it("maps financial and UI work to benchmark-level subrealms", () => {
    const financial = inferCapabilityRequirements(
      "Repair this DCF financial model and write an investment memo with sensitivity analysis.",
      "spreadsheet_analysis"
    ).map((requirement) => requirement.domain);
    const ui = inferCapabilityRequirements(
      "Implement a responsive analytics dashboard as a React component for a web app.",
      "code_editing"
    ).map((requirement) => requirement.domain);

    assert.ok(financial.includes("finance:financial_modeling"));
    assert.ok(financial.includes("finance:market_analysis"));
    assert.ok(ui.includes("ui:website"));
    assert.ok(ui.includes("ui:component"));
    assert.ok(ui.includes("ui:data_visualization"));
  });

  it("separates mobile engineering from generic web UI work", () => {
    const domains = inferCapabilityRequirements(
      "Fix the failing Jetpack Compose screen in this Kotlin Android app and rerun the Gradle tests.",
      "bug_fixing"
    ).map((requirement) => requirement.domain);

    assert.ok(domains.includes("mobile_development"));
    assert.ok(domains.includes("ui:mobile"));
    assert.ok(domains.includes("programming_language:kotlin"));
    assert.ok(domains.includes("debugging"));
  });

  it("maps named SaaS workflows to AutomationBench-level realms", () => {
    const domains = inferCapabilityRequirements(
      "When a qualified Salesforce lead changes stage, update Google Sheets, send the account owner a Gmail message, and notify Slack without violating the company approval policy.",
      "business_analysis"
    ).map((requirement) => requirement.domain);

    assert.ok(domains.includes("business"));
    assert.ok(domains.includes("business:workflow_automation"));
    assert.ok(domains.includes("enterprise_workflows"));
    assert.ok(domains.includes("policy_adherence"));
    assert.ok(domains.includes("business:sales"));
    assert.ok(domains.includes("saas:salesforce"));
    assert.ok(domains.includes("saas:google-sheets"));
    assert.ok(domains.includes("saas:gmail"));
    assert.ok(domains.includes("saas:slack"));
    assert.ok(domains.includes("tool_use"));
  });

  it("separates finance operations automation from finance knowledge", () => {
    const domains = inferCapabilityRequirements(
      "Automate the invoice workflow between Gmail, QuickBooks, and Xero, but do not send payment without approval.",
      "financial_analysis"
    ).map((requirement) => requirement.domain);

    assert.ok(domains.includes("finance"));
    assert.ok(domains.includes("business:finance"));
    assert.ok(domains.includes("finance:workflow_automation"));
    assert.ok(domains.includes("policy_adherence"));
    assert.ok(domains.includes("saas:gmail"));
    assert.ok(domains.includes("saas:quickbooks"));
    assert.ok(domains.includes("saas:xero"));
  });

  it("infers both software and finance/spreadsheet domains on cross-domain Business + Code combos", () => {
    const domains = inferCapabilityRequirements(
      "Implement the TypeScript margin variance calculator and reconcile the Q3 GAAP revenue schedule spreadsheet.",
      "code_editing"
    ).map((requirement) => requirement.domain);

    assert.ok(domains.includes("software_engineering"));
    assert.ok(domains.includes("code_editing"));
    assert.ok(domains.includes("programming_language:typescript"));
    assert.ok(domains.includes("finance"));
    assert.ok(domains.includes("spreadsheet_work"));
  });
});
