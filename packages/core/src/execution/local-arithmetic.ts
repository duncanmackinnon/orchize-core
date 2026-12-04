import { compareInvoiceAmounts } from "../outcomes/local-finance.js";
import { localAnswer } from "./local-answers.js";

// Signed integers up to twelve digits keep the sum of the middle pair exact.
const numberList = "-?\\d{1,12}(?:\\s*,\\s*-?\\d{1,12}){0,127}";
const medianRequest = new RegExp(
  "^(?:(?:public )?math example[.:]\\s+)?(?:please\\s+)?" +
  "(?:(?:show (?:me )?how to |what is (?:the )?)?(?:(?:find|calculate|compute) (?:the )?)?(?:the )?median of)\\s+" +
  "(" + numberList + ")[?.]?(?:\\s+(?:give|show) (?:the )?sorted list and (?:the )?median(?: in one sentence)?[.!]?)?$", "i");

export function localArithmetic(prompt: string) {
  const invoice = compareInvoiceAmounts(prompt);
  if (invoice) {
    const { purchaseOrderCents, invoiceCents, differencesCents, combinedDifferenceCents, currency } = invoice;
    return { executor: "invoice_amount_comparison_v1", kind: invoice.kind, domain: "finance" as const,
      taskType: "financial_analysis" as const, deliverable: "Exact decimal invoice-vs-purchase-order comparison",
      rationale: "Compare each supplied amount with the purchase order using exact decimal cents.",
      summary: invoice.summary, evidence: { purchaseOrderCents, invoiceCents, differencesCents, combinedDifferenceCents, currency } };
  }
  if (prompt.length > 2400) return;
  const input = medianRequest.exec(prompt.trim())?.[1];
  if (!input || /\d,\d{3}(?!\d)/.test(input)) return localAnswer(prompt);
  const values = input.split(",").map(Number).sort((a, b) => a - b);
  const low = values[Math.floor((values.length - 1) / 2)]!;
  const high = values[Math.floor(values.length / 2)]!;
  const median = (low + high) / 2;
  const explanation = values.length % 2 ? "the middle value" : "the average of the middle two values";
  return { executor: "median_v1", kind: "median", domain: "general" as const, taskType: "completion" as const,
    deliverable: "Sorted list and exact median", rationale: "The complete request asks for the median of explicit integers, which Orchize can sort and check locally.",
    summary: "In ascending order the list is " + values.join(", ") + ", so the median (" + explanation + ") is " + median + ".",
    evidence: { count: values.length, middleValues: [low, high], median } };
}
