import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DeterministicCanaryVerifier } from "./deterministic-canary-verifier.js";

describe("DeterministicCanaryVerifier: Ground-Truth Integrity vs. Stochastic Tags", () => {
  const verifier = DeterministicCanaryVerifier.getInstance();

  it("verifies accurate citations and flags ungrounded hallucinated quotes", () => {
    const context = [
      "In Q3 2026, Orchize expanded recurring subscription margins to 42.5% through zero-model routing.",
      "The engineering team eliminated 15 redundant dev server collisions by implementing dynamic port leases."
    ];

    // Accurate quote
    const truthfulResponse =
      'According to the report, "Orchize expanded recurring subscription margins to 42.5%" during Q3.';
    const resTrue = verifier.verifyQuoteIntegrity(truthfulResponse, context);
    assert.equal(resTrue.passed, true);
    assert.equal(resTrue.matchedQuotes, 1);
    assert.equal(resTrue.ungroundedQuotes.length, 0);

    // Hallucinated quote
    const hallucinatedResponse =
      'According to the report, "Orchize achieved 99.9% market dominance across all Fortune 500 banks" during Q3.';
    const resFalse = verifier.verifyQuoteIntegrity(hallucinatedResponse, context);
    assert.equal(resFalse.passed, false);
    assert.equal(resFalse.matchedQuotes, 0);
    assert.equal(resFalse.ungroundedQuotes.length, 1);
  });

  it("reconciles true arithmetic formulas and flags mathematical calculation hallucinations", () => {
    // Valid math
    const validMath =
      "Q3 revenue reached $1,250,000 while expenses were $450,000. Therefore, operating profit is $1,250,000 - $450,000 = $800,000. Additionally, $25 * 4 = $100.";
    const resValid = verifier.verifyArithmeticReconciliation(validMath);
    assert.equal(resValid.passed, true);
    assert.equal(resValid.totalEquations, 2);
    assert.equal(resValid.reconciledEquations, 2);
    assert.equal(resValid.discrepancies.length, 0);

    // Invalid/hallucinated math ($1,250,000 - $450,000 = $950,000)
    const invalidMath =
      "Operating profit calculates as $1,250,000 - $450,000 = $950,000, yielding huge growth.";
    const resInvalid = verifier.verifyArithmeticReconciliation(invalidMath);
    assert.equal(resInvalid.passed, false);
    assert.equal(resInvalid.totalEquations, 1);
    assert.equal(resInvalid.reconciledEquations, 0);
    assert.equal(resInvalid.discrepancies.length, 1);
    assert.equal(resInvalid.discrepancies[0]?.claimed, 950000);
    assert.equal(resInvalid.discrepancies[0]?.actual, 800000);

    // Multi-term unit economics, operator precedence, percentages, and range labels
    const multiTermValid = [
      "- Total Option A cost: $100 + $36 + $69 = $205",
      "- Detailed breakdown: 5 × $20 + 200 * $0.18 + 150 * $0.46 = $205",
      "- Frontier escalation share: 150 / 800 = 18.75%",
      "- Tasks 601-800 = $36 routine overage",
      "- Relative delta: ($205 - $157) / $157 = 30.6%"
    ].join("\n");
    const resMultiValid = verifier.verifyArithmeticReconciliation(multiTermValid);
    assert.equal(resMultiValid.passed, true);
    assert.equal(resMultiValid.totalEquations, 3);
    assert.equal(resMultiValid.reconciledEquations, 3);
    assert.equal(resMultiValid.discrepancies.length, 0);

    // Multi-term arithmetic hallucination still caught
    const multiTermInvalid = "Total Option A cost: $100 + $36 + $69 = $240.";
    const resMultiInvalid = verifier.verifyArithmeticReconciliation(multiTermInvalid);
    assert.equal(resMultiInvalid.passed, false);
    assert.equal(resMultiInvalid.discrepancies[0]?.claimed, 240);
    assert.equal(resMultiInvalid.discrepancies[0]?.actual, 205);
  });

  it("validates code blocks and catches broken JSON or unclosed delimiters", () => {
    // Valid JSON & TS
    const validOutput = `
Here is the JSON config:
\`\`\`json
{
  "name": "orchize",
  "port": 43110,
  "buyerMode": true
}
\`\`\`
And the handler:
\`\`\`ts
export function handle(input: string): boolean {
  return input.length > 0;
}
\`\`\`
`;
    const resValid = verifier.verifyCodeSyntax(validOutput);
    assert.equal(resValid.passed, true);
    assert.equal(resValid.totalBlocks, 2);
    assert.equal(resValid.syntaxErrors.length, 0);

    // Invalid JSON
    const invalidJson = `
\`\`\`json
{
  "name": "orchize",
  "port": 43110, // unquoted trailing comma or comments in standard JSON
}
\`\`\`
`;
    const resInvalidJson = verifier.verifyCodeSyntax(invalidJson);
    assert.equal(resInvalidJson.passed, false);
    assert.ok(resInvalidJson.syntaxErrors.some((e) => e.includes("Invalid JSON block")));

    // Unbalanced TS delimiter
    const brokenTs = `
\`\`\`ts
export function broken() {
  if (true) {
    console.log("missing closing brace");
}
\`\`\`
`;
    const resBrokenTs = verifier.verifyCodeSyntax(brokenTs);
    assert.equal(resBrokenTs.passed, false);
    assert.ok(resBrokenTs.syntaxErrors.some((e) => e.includes("Unclosed opening delimiter")));
  });

  it("produces a comprehensive composite report with a calibrated confidence score", () => {
    const context = ["The target SLA is 99.9% uptime."];
    const flawlessOutput =
      'The company stated that "The target SLA is 99.9% uptime." With 30 * 2 = 60 servers active.';
    const reportClean = verifier.verifyAll(flawlessOutput, context);
    assert.equal(reportClean.passed, true);
    assert.equal(reportClean.confidenceScore, 1.0);
    assert.equal(reportClean.anomaliesCount, 0);

    const flawedOutput =
      'The company stated that "Our market cap exceeded one trillion dollars today." Also $10 + $20 = $50.';
    const reportFlawed = verifier.verifyAll(flawedOutput, context);
    assert.equal(reportFlawed.passed, false);
    assert.equal(typeof reportFlawed.confidenceScore, "number");
    assert.ok(reportFlawed.confidenceScore! < 0.5);
    assert.equal(reportFlawed.anomaliesCount, 2);
    assert.match(reportFlawed.failureSummary!, /ungrounded quote/);
    assert.match(reportFlawed.failureSummary!, /arithmetic reconciliation failure/);
  });

  it("does not count unchecked prose as passing verification", () => {
    const report = verifier.verifyAll("Paris is the capital of Germany.");
    assert.equal(report.passed, false);
    assert.equal(report.applicableChecks, 0);
    assert.equal(report.confidenceScore, undefined);
    assert.equal(report.anomaliesCount, 0);
  });
});
