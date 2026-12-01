import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { ContextTreasury } from "./context-treasury.js";
import { OutcomeCompiler } from "./outcome-compiler.js";
import { OutcomeService } from "./outcome-service.js";
import { buildFinanceReport, compareInvoiceAmounts, LocalFinanceExecutor, parseLocalFinancePrompt, renderFinanceCsv, renderFinanceMarkdown, validateLocalFinanceInput, verifyFinanceReport, type LocalFinanceInput } from "./local-finance.js";

const invoicePrompt = "Reconcile the two invoice totals, 1840 and 1480, against the purchase order for 1840. Flag the discrepancy.";

test("compares invoice amounts to the full order in either order with exact decimal differences", () => {
  const small = compareInvoiceAmounts("Compare the purchase order for 0.30 EUR against the two invoice amounts, €0.10 and €0.20.");
  assert.ok(small);
  assert.equal(small.currency, "EUR");
  assert.deepEqual(small.differencesCents, [-20, -10]);
  assert.equal(small.combinedDifferenceCents, 0);
  const large = compareInvoiceAmounts("Compare invoices of CAD 9,999,999,999.99 and CAD 0.01 to a PO for 9,999,999,999.98 CAD.");
  assert.ok(large);
  assert.deepEqual(large.differencesCents, [1, -999999999997]);
  assert.equal(large.combinedDifferenceCents, 2);
  assert.deepEqual(compareInvoiceAmounts(invoicePrompt.replace("1840 and 1480", "1480 and 1840"))?.differencesCents, [-36000, 0]);
  assert.equal(compareInvoiceAmounts("Compare invoices of $10 and $5 with a PO for $10")?.currency, "$");
});

test("declines missing or conflicting amounts, billing actions and added conditions", () => {
  const invalid = [
    invoicePrompt.replace("1840 and 1480", "1840"), invoicePrompt.replace("1840 and 1480", "1840, 1480 and 360"),
    invoicePrompt.replace("1840 and 1480", "1840 USD and 1480 CAD"), invoicePrompt.replace("1840 and 1480", "$1840 and 1480"),
    invoicePrompt.replace("1480", "1.480"), invoicePrompt.replace("1480", "14,80"),
    invoicePrompt.replace("1480", "10000000000.01"), invoicePrompt.replace("1480", "1e3"),
    invoicePrompt + " Pay the smaller invoice.", invoicePrompt + " There are conflicting inputs and an exception to check."
  ];
  for (const request of invalid) assert.equal(compareInvoiceAmounts(request), undefined, request);
  assert.throws(() => new OutcomeCompiler().compile({ prompt: invoicePrompt, selectedResourceHandles: ["receipt"] }), /resource/i);
});

test("central outcome executes the ordinary invoice request with zero worker attempts and a verified artifact", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-invoice-compare-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  const key = randomBytes(32);
  t.after(async () => { telemetry.close(); key.fill(0); await rm(directory, { recursive: true, force: true }); });
  const treasury = new ContextTreasury(path.join(directory, "treasury"), () => Buffer.from(key));
  const service = new OutcomeService(telemetry, treasury);
  const preview = await service.preview({ prompt: invoicePrompt, permittedProviderIds: ["codex"] });
  assert.equal(preview.validation.valid, true, preview.validation.errors.join(" "));
  assert.deepEqual(preview.outcome.contract.permittedProviderIds, []);
  assert.deepEqual(preview.outcome.contract.permittedExecutorKinds, ["deterministic"]);
  const created = await service.create({ preview: preview.outcome, previewToken: preview.previewToken, confirmed: true });
  await service.start(created.id);
  const details = await service.getDetails(created.id);
  assert.deepEqual(details.attempts.map(a => [a.executor, a.cashUsd]), [["deterministic", 0]]);
  assert.equal(details.verifications.find(v => v.kind === "numeric_reconciliation")?.status, "passed");
  const artifact = details.artifacts.find(a => a.kind === "invoice-amount-comparison")!;
  const stored = await treasury.get(artifact.localTreasuryId!);
  const report = JSON.parse(stored.content.toString("utf8"));
  assert.equal(report.currency, null);
  assert.equal(report.purchaseOrderCents, 184000);
  assert.deepEqual(report.invoiceCents, [184000, 148000]);
  assert.deepEqual(report.differencesCents, [0, -36000]);
  assert.equal(report.combinedDifferenceCents, 148000);
  assert.match(report.summary, /360\.00 below/);
  assert.match(report.summary, /If both invoices are separate charges/);
  assert.match(report.summary, /Payment status, duplicate billing and the amount payable remain unresolved/);
  stored.content.fill(0);
});

async function fixture(): Promise<LocalFinanceInput> {
  return JSON.parse(await readFile(new URL("../../../../docs/verification/local-finance/synthetic-invoices.json", import.meta.url), "utf8"));
}
function prompt(input: LocalFinanceInput): string { return `\`\`\`orchize-finance-v1\n${JSON.stringify(input)}\n\`\`\``; }

test("exact cents reconcile credits, period boundaries, exclusions, missing and unused budgets", async () => {
  const input = await fixture();
  const report = buildFinanceReport(input);
  assert.deepEqual(report.totals, { sourceRows: 10, includedRows: 6, excludedRows: 4, sourceCents: 118801, excludedCents: 61200, spendCents: 57601, budgetCents: 47500, varianceCents: 10101, unbudgetedSpendCents: 9999 });
  assert.deepEqual(report.categories.map((row) => [row.category, row.spendCents, row.budgetCents, row.varianceCents]), [
    ["Marketing", 0, 2500, -2500], ["Office", 4567, 5000, -433], ["Software", 18025, 20000, -1975], ["Training", 9999, null, null], ["Travel", 25010, 20000, 5010]
  ]);
  assert.deepEqual(report.rows.filter((row) => row.exclusion).map((row) => [row.sourceRow, row.exclusion]), [[7, "void"], [8, "draft"], [9, "outside_period"], [10, "outside_period"]]);
  assert.equal(verifyFinanceReport(input, report).passed, true);
  assert.match(renderFinanceMarkdown(report), /SYNTHETIC DATA/);
});

test("malformed data fails closed instead of silently dropping rows", async () => {
  const cases: Array<(input: LocalFinanceInput) => void> = [
    (input) => { input.invoices[1]!.id = input.invoices[0]!.id; },
    (input) => { input.invoices[0]!.currency = "USD"; },
    (input) => { input.invoices[0]!.amount = "0.001"; },
    (input) => { input.invoices[0]!.amount = "NaN"; },
    (input) => { input.invoices[0]!.amount = "Infinity"; },
    (input) => { input.invoices[0]!.amount = "1e3"; },
    (input) => { input.invoices[0]!.amount = "9007199254740991.00"; },
    (input) => { input.invoices[0]!.amount = "10000000000.00"; },
    (input) => { input.invoices[0]!.date = "2026-02-30"; },
    (input) => { input.budgets[1]!.category = input.budgets[0]!.category; },
    (input) => { input.budgets[0]!.amount = "-1.00"; },
    (input) => { input.currency = "JPY"; },
    (input) => { (input.invoices[0] as unknown as Record<string, unknown>).amount = 0.1; },
    (input) => { (input.invoices[0] as unknown as Record<string, unknown>).status = ["posted"]; },
    (input) => { (input.invoices[0] as unknown as Record<string, unknown>).status = ["draft"]; },
    (input) => { (input.invoices[0] as unknown as Record<string, unknown>).status = { status: "posted" }; },
    (input) => { (input.invoices[0] as unknown as Record<string, unknown>).url = "https://example.com"; }
  ];
  for (const mutate of cases) { const input = await fixture(); mutate(input); assert.throws(() => parseLocalFinancePrompt(prompt(input))); }
  const input = await fixture();
  const unsafe = JSON.parse(JSON.stringify(input).replace('"version":1', '"version":1,"__proto__":{"polluted":true}'));
  assert.throws(() => validateLocalFinanceInput(unsafe), /prohibited key/);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("independent verifier detects plausible aggregate, source, budget and row tampering", async () => {
  const input = await fixture();
  const cases: Array<(report: ReturnType<typeof buildFinanceReport>) => void> = [
    (report) => { report.totals.spendCents++; report.totals.sourceCents++; },
    (report) => { report.rows[6]!.exclusion = undefined; },
    (report) => { report.rows[0]!.invoiceId = "OTHER"; },
    (report) => { report.categories[0]!.budgetCents = 0; },
    (report) => { report.categories[1] = structuredClone(report.categories[0]!); },
    (report) => { report.sourceHash = "0".repeat(64); },
    (report) => { report.synthetic = false; }
  ];
  for (const mutate of cases) { const report = buildFinanceReport(input); mutate(report); assert.equal(verifyFinanceReport(input, report).passed, false); }
});

test("raw JSON rejects duplicate keys including escaped equivalents before normalization", async () => {
  const text = prompt(await fixture());
  assert.throws(() => parseLocalFinancePrompt(text.replace('"amount":"120.00"', '"amount":"1.00","amount":"120.00"')), /duplicate object keys/);
  assert.throws(() => parseLocalFinancePrompt(text.replace('"amount":"120.00"', '"am\\u006funt":"1.00","amount":"120.00"')), /duplicate object keys/);
  assert.throws(() => parseLocalFinancePrompt(text.replace('"currency":"CAD"', '"currency":"USD","currency":"CAD"')), /duplicate object keys/);
  const input = await fixture();
  input.invoices[0]!.category = 'A \\"amount": "not a key", {braces}';
  assert.deepEqual(parseLocalFinancePrompt(prompt(input)), input);
});

test("typed prompt marker is explicit and bounded; normal finance prose remains unchanged", async () => {
  assert.equal(parseLocalFinancePrompt("Summarize my invoice budget totals"), undefined);
  assert.throws(() => parseLocalFinancePrompt("```orchize-finance-v1\n{}"), /complete/);
  const validPrompt = prompt(await fixture());
  assert.throws(() => parseLocalFinancePrompt(`${validPrompt}\n${validPrompt}`), /exactly one/);
  assert.throws(() => parseLocalFinancePrompt(`Do not include invoice SYN-001; only preview totals, do not execute.\n${validPrompt}`), /Additional instructions/);
  assert.throws(() => parseLocalFinancePrompt(`${validPrompt}\nExclude all Software rows and email the report.`), /Additional instructions/);
  assert.deepEqual(parseLocalFinancePrompt(`\n${validPrompt}\n\n`), await fixture());
  assert.throws(() => parseLocalFinancePrompt(`\`\`\`orchize-finance-v1\n${" ".repeat(512_001)}`), /size limit/);
  const input = await fixture(); input.invoices = Array.from({ length: 2001 }, (_, i) => ({ ...input.invoices[0]!, id: `id-${i}` }));
  assert.throws(() => validateLocalFinanceInput(input), /2000/);
});

test("compiler binds a local-only deterministic plan and preserves human acceptance", async () => {
  const input = await fixture();
  const outcome = new OutcomeCompiler().compile({ prompt: prompt(input), permittedProviderIds: ["openai"], limits: { cashUsd: 5 } });
  assert.deepEqual(outcome.contract.permittedProviderIds, []);
  assert.deepEqual(outcome.contract.permittedExecutorKinds, ["deterministic"]);
  assert.equal(outcome.contract.limits.cashUsd, 0);
  assert.equal(outcome.graph.nodes.length, 1);
  assert.deepEqual(outcome.graph.nodes[0]!.permissionEnvelope.sideEffects, []);
  assert.equal(outcome.graph.nodes[0]!.budget.maxAttempts, 1);
  assert.equal(outcome.graph.nodes[0]!.verifierChain.find((verifier) => verifier.kind === "human_review")?.required, true);
  assert.throws(() => new OutcomeCompiler().compile({ prompt: prompt(input), selectedResourceHandles: ["handle"] }));
});

test("executor observes cancellation and escapes category markup in its readable artifact", async () => {
  const input = await fixture(); input.invoices[0]!.category = "<script>|[link]";
  const outcome = new OutcomeCompiler().compile({ prompt: prompt(input) });
  const executor = new LocalFinanceExecutor();
  await assert.rejects(executor.execute({ outcome, node: outcome.graph.nodes[0]!, inputArtifacts: [], signal: AbortSignal.abort(), requestExternalApproval: async () => { throw new Error("Unexpected external approval"); } }), /abort/i);
  assert.doesNotMatch(renderFinanceMarkdown(buildFinanceReport(input)), /<script>|\[link\]/);
});

test("spreadsheet CSV quotes punctuation, neutralizes text formulas, and emits fixed decimal numbers", async () => {
  const input = await fixture();
  input.invoices[0]!.category = '=HYPERLINK("https://example.com","click")';
  const csv = renderFinanceCsv(buildFinanceReport(input));
  assert.match(csv, /"'=HYPERLINK\(""https:\/\/example.com"",""click""\)"/);
  assert.match(csv, /"TOTAL",6,576\.01,475\.00,101\.01,"CAD","SYNTHETIC"/);
  assert.match(csv, /"Training",1,99\.99,,,"CAD","SYNTHETIC"/);
  assert.match(csv, /"2026-08-01","2026-08-31"/);
  assert.ok(csv.endsWith("\r\n"));
});

test("production service executes signed preview into encrypted artifacts and durable human review without any provider", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-local-finance-"));
  let telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  const key = randomBytes(32);
  const treasury = new ContextTreasury(path.join(directory, "treasury"), () => Buffer.from(key));
  try {
    const service = new OutcomeService(telemetry, treasury);
    const preview = await service.preview({ prompt: prompt(await fixture()), autonomyMode: "guided", limits: { cashUsd: 0 } });
    assert.equal(preview.validation.valid, true, preview.validation.errors.join(" "));
    const changed = structuredClone(preview.outcome);
    (changed.graph.nodes[0]!.executorConfig!.localFinance as { input: LocalFinanceInput }).input.invoices[0]!.amount = "1.00";
    await assert.rejects(service.create({ preview: changed, previewToken: preview.previewToken, confirmed: true }), /proof/);
    const created = await service.create({ preview: preview.outcome, previewToken: preview.previewToken, confirmed: true });
    await service.start(created.id);
    const details = await service.getDetails(created.id);
    assert.equal(details.outcome.graph.nodes[0]!.status, "awaiting_approval");
    assert.equal(details.attempts.length, 1);
    assert.equal(details.attempts[0]!.executorId, "local-finance-v1");
    assert.equal(details.attempts[0]!.cashUsd, 0);
    assert.equal(details.artifacts.length, 4);
    assert.ok(details.artifacts.every((artifact) => artifact.verificationState === "human_review"));
    assert.equal(details.verifications.find((item) => item.kind === "numeric_reconciliation")?.status, "passed");
    assert.equal(details.verifications.find((item) => item.kind === "human_review")?.status, "requires_human");
    const artifact = details.artifacts.find((item) => item.kind === "finance-report")!;
    const stored = await treasury.get(artifact.localTreasuryId!);
    assert.equal(JSON.parse(stored.content.toString("utf8")).totals.spendCents, 57601);
    assert.equal(stored.metadata.contentHash, artifact.contentHash);
    stored.content.fill(0);
    telemetry.close(); telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    assert.equal(telemetry.getOutcome(created.id)!.graph.nodes[0]!.status, "awaiting_approval");
    assert.equal(telemetry.listExecutionAttempts(created.id).length, 1);
  } finally {
    telemetry.close(); key.fill(0);
    assert.ok(path.resolve(directory).startsWith(path.join(tmpdir(), "orchize-local-finance-")));
    await rm(directory, { recursive: true, force: true });
  }
});
