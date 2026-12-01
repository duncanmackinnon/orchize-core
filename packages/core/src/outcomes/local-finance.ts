import { createHash } from "node:crypto";
import type { OutcomeRecord } from "@orchize/contracts";
import type { ExecutorEstimate, NodeExecutionResult, OutcomeNodeExecutionContext, OutcomeNodeExecutor } from "./outcome-service.js";

const CAPABILITY = "local_finance_v1";
const INVOICE_COMPARISON = "compare_invoice_amounts";
const MAX_BYTES = 512_000;
const MAX_ROWS = 2_000;
const MAX_CENTS = 1_000_000_000_000;
const currencies = new Set(["CAD", "USD", "EUR", "GBP"]);

const UNIT = "(?:USD|CAD|EUR|GBP|[$£€])";
const DECIMAL = "(?:0|[1-9]\\d{0,10}|[1-9]\\d{0,2}(?:,\\d{3}){1,3})(?:\\.\\d{1,2})?";
const AMOUNT = `((?:${UNIT}\\s*)?${DECIMAL}(?:\\s*${UNIT})?)`;
const invoicePair = `(?:the )?(?:two )?invoice(?: totals?| amounts?|s)?(?: of| for)?[,:]?\\s+${AMOUNT} and ${AMOUNT}`;
const purchaseOrder = `(?:(?:the|a) )?(?:purchase order|PO)(?: total| amount)?(?: for| of)?[,:]?\\s+${AMOUNT}`;
const suffix = "(?:\\. ?Flag (?:the |any )?discrepanc(?:y|ies))?\\.?";
const comparisonPattern = (first: string, second: string) =>
  new RegExp(`^(?:Compare|Reconcile) ${first},? (?:against|with|to) ${second}${suffix}$`, "iu");
const invoicesFirst = comparisonPattern(invoicePair, purchaseOrder);
const orderFirst = comparisonPattern(purchaseOrder, invoicePair);
const amountParts = new RegExp(`^(${UNIT})?\\s*(${DECIMAL})\\s*(${UNIT})?$`, "iu");

function invoiceAmount(text: string): { decimal: string; currency: string | null } | undefined {
  const parts = amountParts.exec(text);
  if (!parts || (parts[1] && parts[3])) return undefined;
  const unit = (parts[1] ?? parts[3])?.toUpperCase();
  const [whole, fraction = ""] = parts[2]!.replaceAll(",", "").split(".");
  return {
    decimal: `${whole}.${fraction.padEnd(2, "0")}`,
    currency: unit === "£" ? "GBP" : unit === "€" ? "EUR" : unit ?? null
  };
}

/** Whole-prompt guard for comparing two totals to one PO. No implicit FX or payment action. */
export function compareInvoiceAmounts(prompt: string) {
  if (prompt.length > 500) return undefined;
  const text = prompt.trim().replace(/[ \t]+/gu, " ");
  const forward = invoicesFirst.exec(text);
  const match = forward ?? orderFirst.exec(text);
  if (!match) return undefined;
  const inputs = (forward ? [match[1]!, match[2]!, match[3]!] : [match[2]!, match[3]!, match[1]!]).map(invoiceAmount);
  const [first, second, order] = inputs;
  if (!first || !second || !order || first.currency !== order.currency || second.currency !== order.currency) return undefined;
  // Validate in the same bounded decimal-cent domain as the local ledger workflow.
  if ([first, second, order].some(entry => BigInt(entry.decimal.replace(".", "")) > BigInt(MAX_CENTS))) return undefined;
  const purchaseOrderCents = cents(order.decimal);
  const invoiceCents = [cents(first.decimal), cents(second.decimal)];
  const differencesCents = invoiceCents.map(value => value - purchaseOrderCents);
  const combinedDifferenceCents = invoiceCents[0]! + invoiceCents[1]! - purchaseOrderCents;
  const orderExact = BigInt(order.decimal.replace(".", ""));
  const exact = [first, second].map(entry => BigInt(entry.decimal.replace(".", "")));
  if (differencesCents.some((value, i) => BigInt(value) !== exact[i]! - orderExact) ||
      BigInt(combinedDifferenceCents) !== exact[0]! + exact[1]! - orderExact) {
    throw new Error("Invoice comparison failed independent decimal verification.");
  }
  const currency = order.currency;
  const display = (value: number) => {
    const amount = `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
    return currency === "$" ? `$${amount}` : currency ? `${amount} ${currency}` : amount;
  };
  const relation = (delta: number) => delta === 0
    ? "matches the purchase order"
    : `is ${display(Math.abs(delta))} ${delta > 0 ? "above" : "below"} the purchase order`;
  const summary = [
    `Comparing each invoice individually with the full purchase order of ${display(purchaseOrderCents)}, assuming a common currency and the same items and tax basis.`,
    ...invoiceCents.map((value, i) => `Invoice ${i + 1} (${display(value)}) ${relation(differencesCents[i]!)}.`),
    `If both invoices are separate charges against that order, their combined total of ${display(invoiceCents[0]! + invoiceCents[1]!)} ${relation(combinedDifferenceCents)}.`,
    "Payment status, duplicate billing and the amount payable remain unresolved. Check invoice identifiers, line allocations, receipts and payment records."
  ].join("\n");
  return { kind: INVOICE_COMPARISON, purchaseOrderCents, invoiceCents, differencesCents, combinedDifferenceCents, currency, summary } as const;
}

export interface LocalFinanceInput {
  version: 1;
  synthetic: boolean;
  currency: string;
  period: { start: string; end: string };
  invoices: Array<{ id: string; category: string; date: string; currency: string; amount: string; status: "posted" | "draft" | "void" }>;
  budgets: Array<{ category: string; currency: string; amount: string }>;
}

type Exclusion = "draft" | "void" | "outside_period";
interface LedgerRow { sourceRow: number; invoiceId: string; category: string; amountCents: number; exclusion?: Exclusion }
export interface LocalFinanceReport {
  version: 1;
  synthetic: boolean;
  currency: string;
  period: LocalFinanceInput["period"];
  sourceHash: string;
  accountingBasis: "posted invoice amounts; credits negative; no tax or FX inference";
  rows: LedgerRow[];
  categories: Array<{ category: string; invoiceCount: number; spendCents: number; budgetCents: number | null; varianceCents: number | null }>;
  totals: { sourceRows: number; includedRows: number; excludedRows: number; sourceCents: number; excludedCents: number; spendCents: number; budgetCents: number; varianceCents: number; unbudgetedSpendCents: number };
}

/** Only an explicit typed block enables this executor; ordinary financial prose never does. */
export function parseLocalFinancePrompt(prompt: string): LocalFinanceInput | undefined {
  if (!prompt.includes("```orchize-finance-v1")) return undefined;
  if (Buffer.byteLength(prompt, "utf8") > MAX_BYTES) throw new Error("Local finance input exceeds the size limit.");
  const blocks = [...prompt.matchAll(/^```orchize-finance-v1\s*\r?\n([\s\S]*?)^```\s*$/gm)];
  if (blocks.length !== 1 || prompt.split("```orchize-finance-v1").length !== 2) {
    throw new Error("Provide exactly one complete orchize-finance-v1 JSON block.");
  }
  const block = blocks[0]!;
  if (prompt.slice(0, block.index).trim() || prompt.slice(block.index! + block[0].length).trim()) {
    throw new Error("Local finance accepts only the typed JSON block. Additional instructions require a separate workflow and cannot be silently ignored.");
  }
  let value: unknown;
  try { value = JSON.parse(block[1]!); }
  catch { throw new Error("Local finance input must contain valid JSON."); }
  rejectDuplicateJsonKeys(block[1]!);
  return validateLocalFinanceInput(value);
}

export function validateLocalFinanceInput(value: unknown): LocalFinanceInput {
  rejectUnsafeKeys(value);
  const input = object(value, ["version", "synthetic", "currency", "period", "invoices", "budgets"]);
  if (input.version !== 1 || typeof input.synthetic !== "boolean" || typeof input.currency !== "string" || !currencies.has(input.currency)) {
    throw new Error("Local finance requires version 1, an explicit synthetic flag, and a supported two-decimal currency (CAD, USD, EUR, GBP).");
  }
  const period = object(input.period, ["start", "end"]);
  if (!validDate(period.start) || !validDate(period.end) || period.start > period.end) throw new Error("Local finance period must contain valid ordered ISO dates.");
  if (!Array.isArray(input.invoices) || !input.invoices.length || input.invoices.length > MAX_ROWS || !Array.isArray(input.budgets) || input.budgets.length > MAX_ROWS) {
    throw new Error("Local finance requires 1–2000 invoices and at most 2000 category budgets.");
  }
  const ids = new Set<string>();
  const categories = new Set<string>();
  let absoluteCents = 0;
  for (const [index, value] of input.invoices.entries()) {
    const row = object(value, ["id", "category", "date", "currency", "amount", "status"]);
    if (typeof row.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(row.id) || ids.has(row.id)) throw new Error(`Invoice row ${index + 1} requires a unique valid ID.`);
    ids.add(row.id);
    if (!label(row.category) || !validDate(row.date) || row.currency !== input.currency || typeof row.status !== "string" || !["posted", "draft", "void"].includes(row.status)) throw new Error(`Invoice row ${index + 1} has an invalid category, date, status, or inconsistent currency.`);
    absoluteCents = checkedAdd(absoluteCents, Math.abs(cents(row.amount)));
  }
  for (const [index, value] of input.budgets.entries()) {
    const row = object(value, ["category", "currency", "amount"]);
    if (!label(row.category) || categories.has(row.category) || row.currency !== input.currency) throw new Error(`Budget row ${index + 1} requires a unique category and matching currency.`);
    categories.add(row.category);
    const amount = cents(row.amount);
    if (amount < 0) throw new Error("Category budgets cannot be negative.");
    absoluteCents = checkedAdd(absoluteCents, amount);
  }
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_BYTES) throw new Error("Local finance input exceeds the size limit.");
  return structuredClone(value) as LocalFinanceInput;
}

export function serializeFinanceInput(input: LocalFinanceInput): string { return `${JSON.stringify(input, null, 2)}\n`; }

export function buildFinanceReport(inputValue: LocalFinanceInput): LocalFinanceReport {
  const input = validateLocalFinanceInput(inputValue);
  const rows: LedgerRow[] = input.invoices.map((row, index) => ({
    sourceRow: index + 1, invoiceId: row.id, category: row.category, amountCents: cents(row.amount),
    ...(row.status !== "posted" ? { exclusion: row.status } : row.date < input.period.start || row.date > input.period.end ? { exclusion: "outside_period" as const } : {})
  }));
  const categories = new Map<string, LocalFinanceReport["categories"][number]>();
  for (const row of input.budgets) categories.set(row.category, { category: row.category, invoiceCount: 0, spendCents: 0, budgetCents: cents(row.amount), varianceCents: 0 });
  for (const row of rows.filter((row) => !row.exclusion)) {
    const category = categories.get(row.category) ?? { category: row.category, invoiceCount: 0, spendCents: 0, budgetCents: null, varianceCents: null };
    category.invoiceCount++;
    category.spendCents += row.amountCents;
    categories.set(row.category, category);
  }
  const groups = [...categories.values()].sort((a, b) => a.category < b.category ? -1 : a.category > b.category ? 1 : 0);
  for (const group of groups) group.varianceCents = group.budgetCents === null ? null : group.spendCents - group.budgetCents;
  const sum = (values: number[]) => values.reduce((total, value) => checkedAdd(total, value), 0);
  const included = rows.filter((row) => !row.exclusion);
  const spendCents = sum(included.map((row) => row.amountCents));
  const budgetCents = sum(input.budgets.map((row) => cents(row.amount)));
  return {
    version: 1, synthetic: input.synthetic, currency: input.currency, period: input.period,
    sourceHash: hash(serializeFinanceInput(input)),
    accountingBasis: "posted invoice amounts; credits negative; no tax or FX inference",
    rows, categories: groups,
    totals: { sourceRows: rows.length, includedRows: included.length, excludedRows: rows.length - included.length,
      sourceCents: sum(rows.map((row) => row.amountCents)), excludedCents: sum(rows.filter((row) => row.exclusion).map((row) => row.amountCents)),
      spendCents, budgetCents, varianceCents: spendCents - budgetCents,
      unbudgetedSpendCents: sum(groups.filter((row) => row.budgetCents === null).map((row) => row.spendCents)) }
  };
}

/** Recalculates from original decimal strings using BigInt, not the producer's cent conversion or accumulators. */
export function verifyFinanceReport(input: LocalFinanceInput, report: LocalFinanceReport): { passed: boolean; summary: string } {
  try {
    validateLocalFinanceInput(input);
    const exact = (value: string) => BigInt(value.replace(".", ""));
    if (report.version !== 1 || report.synthetic !== input.synthetic || report.currency !== input.currency || report.sourceHash !== hash(serializeFinanceInput(input)) || JSON.stringify(report.period) !== JSON.stringify(input.period) || report.accountingBasis !== "posted invoice amounts; credits negative; no tax or FX inference") throw new Error();
    if (report.rows.length !== input.invoices.length) throw new Error();
    let source = 0n, excluded = 0n, includedCount = 0;
    const groups = new Map<string, { count: number; spend: bigint; budget: bigint | null }>();
    for (const budget of input.budgets) groups.set(budget.category, { count: 0, spend: 0n, budget: exact(budget.amount) });
    for (const [index, invoice] of input.invoices.entries()) {
      const row = report.rows[index]!;
      const reason = invoice.status === "draft" ? "draft" : invoice.status === "void" ? "void" : invoice.date >= input.period.start && invoice.date <= input.period.end ? undefined : "outside_period";
      const amount = exact(invoice.amount);
      if (row.sourceRow !== index + 1 || row.invoiceId !== invoice.id || row.category !== invoice.category || !Number.isSafeInteger(row.amountCents) || BigInt(row.amountCents) !== amount || row.exclusion !== reason) throw new Error();
      source += amount;
      if (reason) excluded += amount;
      else {
        includedCount++;
        const group = groups.get(invoice.category) ?? { count: 0, spend: 0n, budget: null };
        group.count++; group.spend += amount; groups.set(invoice.category, group);
      }
    }
    if (groups.size !== report.categories.length || new Set(report.categories.map((group) => group.category)).size !== groups.size) throw new Error();
    let budgetTotal = 0n, spendTotal = 0n, unbudgeted = 0n;
    for (const row of report.categories) {
      const group = groups.get(row.category);
      if (!group || row.invoiceCount !== group.count || row.spendCents !== Number(group.spend) || row.budgetCents !== (group.budget === null ? null : Number(group.budget)) || row.varianceCents !== (group.budget === null ? null : Number(group.spend - group.budget))) throw new Error();
      spendTotal += group.spend;
      if (group.budget === null) unbudgeted += group.spend; else budgetTotal += group.budget;
    }
    const expected = { sourceRows: input.invoices.length, includedRows: includedCount, excludedRows: input.invoices.length - includedCount,
      sourceCents: Number(source), excludedCents: Number(excluded), spendCents: Number(spendTotal), budgetCents: Number(budgetTotal),
      varianceCents: Number(spendTotal - budgetTotal), unbudgetedSpendCents: Number(unbudgeted) };
    if (Object.entries(expected).some(([key, value]) => report.totals[key as keyof typeof expected] !== value) || source !== spendTotal + excluded) throw new Error();
    return { passed: true, summary: "Independent BigInt recalculation matched every source row, exclusion, category, budget, and total; included plus excluded reconciles to source." };
  } catch { return { passed: false, summary: "Finance reconciliation failed; inspect the source and row-level evidence before accepting this output." }; }
}

export function renderFinanceMarkdown(report: LocalFinanceReport): string {
  const money = (value: number | null) => value === null ? "No budget" : `${value < 0 ? "-" : ""}${Math.floor(Math.abs(value) / 100)}.${String(Math.abs(value) % 100).padStart(2, "0")}`;
  const escape = (value: string) => value.replace(/[&<>|`*_\[\]\\]/g, (character) => `&#${character.charCodeAt(0)};`);
  return ["# Invoice spend and budget reconciliation", "", report.synthetic ? "**SYNTHETIC DATA — demonstration only.**" : "User-supplied local data snapshot.", "",
    `Period: ${report.period.start} to ${report.period.end}, inclusive. Currency: ${report.currency}.`, "",
    "Basis: posted invoice amounts; negative amounts are credits. No tax, payment timing, or exchange-rate inference. Variance is spend minus budget; positive means over budget.", "",
    "| Category | Included invoices | Spend | Budget | Variance |", "| --- | ---: | ---: | ---: | ---: |",
    ...report.categories.map((row) => `| ${escape(row.category)} | ${row.invoiceCount} | ${money(row.spendCents)} | ${money(row.budgetCents)} | ${row.varianceCents === null ? "Unbudgeted" : money(row.varianceCents)} |`), "",
    `**Total spend: ${money(report.totals.spendCents)} ${report.currency}. Budget: ${money(report.totals.budgetCents)}. Variance: ${money(report.totals.varianceCents)}.**`,
    `Unbudgeted spend: ${money(report.totals.unbudgetedSpendCents)}. Included ${report.totals.includedRows} of ${report.totals.sourceRows} rows.`, "",
    "## Exclusions", "", "| Source row | Invoice | Amount | Reason |", "| ---: | --- | ---: | --- |",
    ...report.rows.filter((row) => row.exclusion).map((row) => `| ${row.sourceRow} | ${escape(row.invoiceId)} | ${money(row.amountCents)} | ${row.exclusion} |`),
    ...(report.totals.excludedRows ? [] : ["| — | None | — | — |"]), "",
    `Reconciliation: source ${money(report.totals.sourceCents)} = included ${money(report.totals.spendCents)} + excluded ${money(report.totals.excludedCents)}.`, "",
    `Source snapshot SHA-256: \`${report.sourceHash}\`. The JSON report retains evidence for every input row.`, "",
    "Deterministic reconciliation is complete. Human acceptance remains pending in the outcome workflow.", ""].join("\n");
}

export function renderFinanceCsv(report: LocalFinanceReport): string {
  // Quote text cells and prefix formula-significant first characters. Numeric cells
  // are generated exclusively from validated integer cents, never user text.
  const text = (value: string) => `"${(/^[=+\-@]/.test(value) ? `'${value}` : value).replace(/"/g, '""')}"`;
  const money = (value: number | null) => value === null ? "" : `${value < 0 ? "-" : ""}${Math.floor(Math.abs(value) / 100)}.${String(Math.abs(value) % 100).padStart(2, "0")}`;
  const origin = report.synthetic ? "SYNTHETIC" : "User-supplied";
  const context = [text(report.currency), text(origin), text(report.period.start), text(report.period.end)];
  const rows = report.categories.map((row) => [text(row.category), row.invoiceCount, money(row.spendCents), money(row.budgetCents), money(row.varianceCents), ...context].join(","));
  rows.push([text("TOTAL"), report.totals.includedRows, money(report.totals.spendCents), money(report.totals.budgetCents), money(report.totals.varianceCents), ...context].join(","));
  return `${["Category,Included invoices,Spend,Budget,Variance (spend minus budget),Currency,Data origin,Period start,Period end", ...rows].join("\r\n")}\r\n`;
}

/** Specializes an ordinary compiled draft while retaining the service's signed-preview and review lifecycle. */
export function applyLocalFinancePlan(outcome: OutcomeRecord, input: LocalFinanceInput | NonNullable<ReturnType<typeof compareInvoiceAmounts>>): void {
  const node = outcome.graph.nodes[0];
  if (!node) throw new Error("Local finance could not compile a work node.");
  const comparison = "kind" in input;
  const title = comparison ? "Compare two invoice totals with a purchase order" : "Reconcile local invoice spend and category budgets";
  const kinds = comparison ? ["invoice-amount-comparison", "finance-summary"] : ["finance-source", "finance-report", "finance-summary", "finance-sheet"];
  const acceptanceCriteria = comparison
    ? ["Both invoice differences reconcile to the purchase order", "Individual and combined billing assumptions are explicit", "Human review accepts the resulting artifacts"]
    : ["Every invoice is included or explicitly excluded", "Category and budget totals reconcile exactly", "Human review accepts the resulting artifacts"];
  outcome.contract.taskFamily = comparison ? "invoice_amount_comparison" : "local_finance_reconciliation";
  outcome.contract.requestedOutcome = title;
  outcome.contract.deliverables = [{ id: "finance-deliverable", title, description: title, requiredArtifactKinds: kinds, acceptanceCriteria, material: true }];
  outcome.contract.acceptanceCriteria = [...outcome.contract.deliverables[0]!.acceptanceCriteria];
  outcome.contract.permittedResources = [];
  outcome.contract.permittedProviderIds = [];
  outcome.contract.permittedExecutorKinds = ["deterministic"];
  outcome.contract.qualityFloor.verifierIds = ["finance-reconciliation", "material-output-verification"];
  outcome.contract.dataPolicy.allowedProviderIds = [];
  outcome.contract.dataPolicy.allowedResourceIds = [];
  outcome.contract.dataPolicy.allowCrossRunReuse = false;
  outcome.contract.limits.cashUsd = 0;
  node.id = "local-finance";
  node.title = title; node.description = title;
  node.taskSpec.normalizedGoal = title;
  node.taskSpec.deliverables = [...kinds];
  node.dependsOn = []; node.inputArtifactRequirements = [];
  node.outputArtifactRequirements = kinds.map((kind) => ({ kind, mimeType: kind === "finance-summary" ? "text/markdown" : kind === "finance-sheet" ? "text/csv" : "application/json", required: true }));
  node.permittedExecutors = ["deterministic"];
  node.executorConfig = { localFinance: comparison ? { capability: INVOICE_COMPARISON } : { capability: CAPABILITY, input } };
  node.verifierChain = [
    { id: "content-hash", kind: "content_hash", required: true, config: {} },
    { id: "finance-reconciliation", kind: "numeric_reconciliation", required: true, config: {} },
    { id: "material-output-verification", kind: "human_review", required: true, config: {} }
  ];
  node.permissionEnvelope = { resourceIds: [], providerIds: [], sideEffects: [], dataClasses: [outcome.contract.dataPolicy.classification], networkHosts: [] };
  node.budget = { ...node.budget, maxCashUsd: 0, maxAttempts: 1, maxHumanMinutes: outcome.contract.limits.humanMinutes };
  node.retryPolicy = { maxRetries: 0, backoffMs: 0, allowReplan: false };
  outcome.graph.nodes = [node]; outcome.graph.edges = []; outcome.graph.deliverableNodeIds = [node.id];
  outcome.autonomyPolicy.maxCashUsd = 0;
  outcome.autonomyPolicy.grantedProviderIds = []; outcome.autonomyPolicy.grantedResourceIds = []; outcome.autonomyPolicy.grantedReversibleEffects = [];
}

export class LocalFinanceExecutor implements OutcomeNodeExecutor {
  readonly kind = "deterministic" as const;
  readonly id = "local-finance-v1";
  canExecute({ node }: Pick<OutcomeNodeExecutionContext, "node">): boolean {
    const plan = node.executorConfig?.localFinance as { capability?: unknown } | undefined;
    return plan?.capability === CAPABILITY || plan?.capability === INVOICE_COMPARISON;
  }
  estimate(): ExecutorEstimate {
    return { executor: this.kind, executorId: this.id, expectedQuality: 1, expectedCashUsd: 0, expectedHumanMinutes: 0, expectedLatencyMs: 100, expectedRisk: 0,
      rationale: "Bounded local cent arithmetic with independent reconciliation; human acceptance remains required. This is a functional estimate, not measured pilot efficacy." };
  }
  async execute(context: OutcomeNodeExecutionContext): Promise<NodeExecutionResult> {
    context.signal.throwIfAborted();
    if (!this.canExecute(context)) throw new Error("Unsupported local finance plan.");
    if ((context.node.executorConfig!.localFinance as { capability: string }).capability === INVOICE_COMPARISON) {
      const result = compareInvoiceAmounts(context.node.taskSpec.originalPrompt);
      if (!result) throw new Error("The request no longer matches a bounded invoice comparison.");
      return {
        artifacts: [
          { kind: "invoice-amount-comparison", mimeType: "application/json", content: JSON.stringify(result, null, 2), provenance: "deterministic" },
          { kind: "finance-summary", mimeType: "text/markdown", content: result.summary, provenance: "deterministic" }
        ],
        verifications: [{ verifierId: "finance-reconciliation", status: "passed", summary: "Independent BigInt recalculation matched both invoice variances and the conditional combined variance." }],
        cashUsd: 0, humanMinutes: 0
      };
    }
    const input = validateLocalFinanceInput((context.node.executorConfig!.localFinance as { input?: unknown }).input);
    const report = buildFinanceReport(input);
    const verification = verifyFinanceReport(input, report);
    if (!verification.passed) throw new Error(verification.summary);
    context.signal.throwIfAborted();
    return {
      artifacts: [
        { kind: "finance-source", mimeType: "application/json", content: serializeFinanceInput(input), provenance: "selected" },
        { kind: "finance-report", mimeType: "application/json", content: `${JSON.stringify(report, null, 2)}\n`, provenance: "deterministic" },
        { kind: "finance-summary", mimeType: "text/markdown", content: renderFinanceMarkdown(report), provenance: "deterministic" },
        { kind: "finance-sheet", mimeType: "text/csv", content: renderFinanceCsv(report), provenance: "deterministic" }
      ],
      verifications: [{ verifierId: "finance-reconciliation", status: "passed", summary: verification.summary }],
      cashUsd: 0, humanMinutes: 0
    };
  }
}

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
/** Syntax is already valid JSON. Track each object's keys without flattening nested objects or strings. */
export function rejectDuplicateJsonKeys(text: string): void {
  const tokens = text.match(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g) ?? [];
  const scopes: Array<Set<string> | null> = [];
  for (const [index, token] of tokens.entries()) {
    if (token === "{" || token === "[") {
      scopes.push(token === "{" ? new Set<string>() : null);
      if (scopes.length > 8) throw new Error("Local finance input is nested too deeply.");
    } else if (token === "}" || token === "]") scopes.pop();
    else if (token.startsWith('"') && tokens[index + 1] === ":") {
      const scope = scopes[scopes.length - 1];
      const key = JSON.parse(token) as string;
      if (!scope || scope.has(key)) throw new Error("Local finance JSON contains duplicate object keys.");
      scope.add(key);
    }
  }
}
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length || Object.keys(value).some((key) => !keys.includes(key))) throw new Error("Local finance input has missing or unsupported fields.");
  return value as Record<string, unknown>;
}
function rejectUnsafeKeys(value: unknown, depth = 0): void {
  if (depth > 8) throw new Error("Local finance input is nested too deeply.");
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (["__proto__", "prototype", "constructor"].includes(key)) throw new Error("Local finance input contains a prohibited key.");
    rejectUnsafeKeys(child, depth + 1);
  }
}
function label(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 80 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value); }
function validDate(value: unknown): value is string { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value; }
function cents(value: unknown): number {
  if (typeof value !== "string" || !/^-?(?:0|[1-9]\d{0,10})\.\d{2}$/.test(value) || value === "-0.00") throw new Error("Amounts must be bounded decimal strings with exactly two fractional digits; fractional cents and numeric coercion are not accepted.");
  const [whole, fraction] = value.replace("-", "").split(".");
  const amount = (Number(whole) * 100 + Number(fraction)) * (value.startsWith("-") ? -1 : 1);
  if (!Number.isSafeInteger(amount) || Math.abs(amount) > MAX_CENTS) throw new Error("Local finance amount exceeds the cent limit.");
  return amount;
}
function checkedAdd(left: number, right: number): number {
  const value = left + right;
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_CENTS) throw new Error("Local finance aggregate exceeds the cent limit.");
  return value;
}
