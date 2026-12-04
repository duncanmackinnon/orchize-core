// Deterministic answers for small, fully specified requests. A handler answers
// only when it understands every sentence of the prompt: one recognised
// question plus recognised output instructions. Anything else, including a
// rounding tie or an unstated convention (inclusive date ranges, holidays),
// is declined and goes to the normal router. All arithmetic is exact: numbers
// are parsed as decimal fractions over BigInt, never as binary floats.

export interface LocalAnswer {
  executor: string;
  kind: string;
  domain: "general" | "finance";
  taskType: "completion" | "financial_analysis";
  deliverable: string;
  rationale: string;
  summary: string;
  evidence: Record<string, unknown>;
}

// ---- Exact decimal arithmetic ---------------------------------------------

/** A rational number n/d with d > 0. */
interface Exact { n: bigint; d: bigint }

const NUM = "-?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?";
const PLAIN_NUM = "-?\\d+(?:\\.\\d+)?";

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a; b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a;
}

function exact(n: bigint, d: bigint): Exact {
  if (d === 0n) throw new RangeError("division by zero");
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
}

/** Parses a decimal literal; at most 15 significant digits keeps inputs sane. */
export function parseDecimal(text: string): Exact | undefined {
  if (!new RegExp("^" + NUM + "$").test(text)) return;
  const plain = text.replaceAll(",", "");
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(plain);
  if (!match) return;
  const digits = (match[2]! + (match[3] ?? "")).replace(/^0+(?=\d)/, "");
  if (digits.length > 15) return;
  const scale = 10n ** BigInt(match[3]?.length ?? 0);
  return exact(BigInt((match[1] ?? "") + match[2]! + (match[3] ?? "")), scale);
}

const add = (a: Exact, b: Exact) => exact(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a: Exact, b: Exact) => exact(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a: Exact, b: Exact) => exact(a.n * b.n, a.d * b.d);
const div = (a: Exact, b: Exact) => exact(a.n * b.d, a.d * b.n);
const cmp = (a: Exact, b: Exact) => { const x = a.n * b.d - b.n * a.d; return x < 0n ? -1 : x > 0n ? 1 : 0; };

function fixed(value: bigint, decimals: number): string {
  const negative = value < 0n;
  let digits = (negative ? -value : value).toString();
  if (decimals > 0) {
    digits = digits.padStart(decimals + 1, "0");
    digits = digits.slice(0, -decimals) + "." + digits.slice(-decimals);
  }
  return (negative && /[1-9]/.test(digits) ? "-" : "") + digits;
}

/**
 * Rounds half away from zero. Returns undefined at an exact tie, because
 * "round to N places" does not say which tie rule the person expects.
 */
export function roundExact(value: Exact, decimals: number): string | undefined {
  const scaled = value.n * 10n ** BigInt(decimals);
  const quotient = scaled / value.d;
  const remainder = scaled % value.d;
  const twice = (remainder < 0n ? -remainder : remainder) * 2n;
  if (twice === value.d) return;
  const away = twice > value.d ? (scaled < 0n ? -1n : 1n) : 0n;
  return fixed(quotient + away, decimals);
}

/** The exact decimal expansion when it terminates within maxDecimals places. */
export function exactText(value: Exact, maxDecimals = 6): string | undefined {
  for (let places = 0; places <= maxDecimals; places++) {
    const scaled = value.n * 10n ** BigInt(places);
    if (scaled % value.d === 0n) return fixed(scaled / value.d, places);
  }
  return;
}

// ---- Output instructions ----------------------------------------------------

interface Instructions {
  numberOnly: boolean;
  decimals?: number;
  minusForDecrease: boolean;
  inclusive: boolean;
  ignoreHolidays: boolean;
}

const WORD_NUMBERS: Record<string, number> = { zero: 0, no: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };

function instructionClause(clause: string, into: Instructions): boolean {
  const c = clause.trim().replace(/^please\s+/i, "").replace(/\s+/g, " ").toLowerCase();
  if (!c) return true;
  let m: RegExpExecArray | null;
  if (/^(?:(?:reply|respond|answer)(?: with)?|return|give|output)(?: (?:only|just))? (?:the |a )?(?:number|integer|value|result|answer)(?: only)?(?: \((?:no|without(?: a)?) % ?(?:sign)?\))?$/.test(c)) {
    into.numberOnly = true; return true;
  }
  if (/^(?:do not|don't) include (?:a |the )?% ?(?:sign)?$/.test(c) || /^no % ?(?:sign)?$/.test(c)) return true;
  if ((m = /^round(?: (?:it|the (?:result|answer|percentage|value)))? to (\d|zero|no|one|two|three|four|five|six) decimal places?$/.exec(c))) {
    into.decimals = /\d/.test(m[1]!) ? Number(m[1]) : WORD_NUMBERS[m[1]!]; return into.decimals! <= 6;
  }
  if (/^round(?: (?:it|the (?:result|answer|value)))? to the nearest (?:whole number|integer)$/.test(c)) { into.decimals = 0; return true; }
  if (/^use a minus sign (?:for|if (?:it is|it's|there is)) a decrease$/.test(c)) { into.minusForDecrease = true; return true; }
  if (/^ignore (?:all )?(?:public |statutory |bank )?holidays$/.test(c)) { into.ignoreHolidays = true; return true; }
  if (/^(?:count|counting|include|including) both (?:dates|end ?dates|endpoints)(?: if they are weekdays)?$/.test(c) || c === "inclusive" || c === "inclusive of both dates") {
    into.inclusive = true; return true;
  }
  return false;
}

/** Parses everything after the question. Every clause must be understood. */
function parseInstructions(rest: string): Instructions | undefined {
  const into: Instructions = { numberOnly: false, minusForDecrease: false, inclusive: false, ignoreHolidays: false };
  const sentences = rest.trim().split(/(?<=[.!?])\s+/).map(s => s.replace(/[.!?]+$/, "").trim()).filter(Boolean);
  for (const sentence of sentences) {
    const clauses = sentence.split(/\s*,\s*(?:and\s+)?|\s+and\s+(?=(?:reply|respond|answer|return|give|use|round|ignore|count|do not|don't)\b)/i);
    for (const clause of clauses) if (!instructionClause(clause, into)) return;
  }
  return into;
}

function inclusiveTail(text: string | undefined): boolean {
  return Boolean(text && /^(?:inclusive|(?:counting|including) both (?:dates|end ?dates|endpoints)(?: if they are weekdays)?)$/i.test(text.trim()));
}

// ---- Handlers -----------------------------------------------------------------

const percentFromTo = new RegExp(
  "^(?:please\\s+)?(?:what is|what's|calculate|compute|find)\\s+the\\s+percent(?:age)?\\s+change\\s+from\\s+\\$?(" + NUM + ")\\s+to\\s+\\$?(" + NUM + ")\\s*\\?", "i");
const percentStatement = new RegExp(
  "^([A-Za-z][A-Za-z ]{0,40}?)\\s+(?:was|were)\\s+\\$?(" + NUM + ")\\s+([a-z][a-z ]{0,30}?)\\s+and\\s+\\$?(" + NUM + ")\\s+([a-z][a-z ]{0,30}?)\\.\\s+" +
  "what is the percent(?:age)? change\\s*\\?", "i");

function percentChange(prompt: string): LocalAnswer | undefined {
  let from: string | undefined, to: string | undefined, rest: string;
  const direct = percentFromTo.exec(prompt);
  const stated = direct ? null : percentStatement.exec(prompt);
  if (direct) { [, from, to] = direct; rest = prompt.slice(direct[0].length); }
  else if (stated) {
    // "last quarter ... this quarter" style labels must describe two periods, not more numbers or conditions.
    if (/\b(?:if|unless|assuming|plus|minus|after|before|excluding|including)\b/i.test(stated[1]! + " " + stated[3]! + " " + stated[5]!)) return;
    from = stated[2]; to = stated[4]; rest = prompt.slice(stated[0].length);
  } else return;
  const instructions = parseInstructions(rest);
  const a = parseDecimal(from!), b = parseDecimal(to!);
  if (!instructions || !a || !b || a.n <= 0n) return;
  const change = mul(div(sub(b, a), a), exact(100n, 1n));
  const value = instructions.decimals !== undefined ? roundExact(change, instructions.decimals) : exactText(change, 4) ?? roundExact(change, 2);
  if (value === undefined) return;
  const approximate = instructions.decimals === undefined && exactText(change, 4) === undefined;
  const direction = change.n > 0n ? "increase" : change.n < 0n ? "decrease" : "no change";
  const summary = instructions.numberOnly ? value
    : direction === "no change" ? "There is no change: both values are " + from + "."
      : "From " + from + " to " + to + " is a " + (approximate ? "change of about " : "change of ") + value + "% (" + (direction === "increase" ? "an increase" : "a decrease") + ").";
  return {
    executor: "percent_change_v1", kind: "percent_change", domain: "finance", taskType: "financial_analysis",
    deliverable: "Exact percentage change", rationale: "The request gives both values and asks only for the percentage change, which Orchize computes with exact decimal arithmetic.",
    summary, evidence: { from: from!, to: to!, exactPercent: change.n.toString() + "/" + change.d.toString(), decimals: instructions.decimals ?? null, reported: value }
  };
}

const DATE = "(\\d{4}-\\d{2}-\\d{2})";
const weekdayQuestion = new RegExp(
  "^(?:please\\s+)?how many (weekdays|business days|working days)(?:\\s*\\((?:monday|mon) ?(?:to|-|–|through) ?(?:friday|fri)\\))? (?:are there )?(?:from|between) " + DATE +
  " (?:to|and|through|until) " + DATE + "(?:,?\\s+(inclusive|(?:counting|including) both (?:dates|end ?dates|endpoints)(?: if they are weekdays)?))?\\s*\\?", "i");
const dayQuestion = new RegExp(
  "^(?:please\\s+)?how many (?:calendar )?days (?:are there )?(?:from|between) " + DATE + " (?:to|and|through|until) " + DATE +
  "(?:,?\\s+(inclusive|(?:counting|including) both (?:dates|end ?dates|endpoints)))?\\s*\\?", "i");

function isoDay(text: string): number | undefined {
  const [y, m, d] = text.split("-").map(Number) as [number, number, number];
  const time = Date.UTC(y, m - 1, d);
  const date = new Date(time);
  if (y < 1900 || y > 2200 || date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return;
  return time / 86_400_000;
}

function dateCount(prompt: string): LocalAnswer | undefined {
  const weekday = weekdayQuestion.exec(prompt);
  const plain = weekday ? null : dayQuestion.exec(prompt);
  const match = weekday ?? plain;
  if (!match) return;
  const [startText, endText, tail] = weekday ? [match[2]!, match[3]!, match[4]] : [match[1]!, match[2]!, match[3]];
  const instructions = parseInstructions(prompt.slice(match[0].length));
  const start = isoDay(startText), end = isoDay(endText);
  if (!instructions || start === undefined || end === undefined || end < start || instructions.decimals !== undefined) return;
  const inclusive = inclusiveTail(tail) || instructions.inclusive;
  if (weekday) {
    // Weekday counts need an explicit endpoint rule; business days also need an explicit holiday rule.
    if (!inclusive) return;
    if (!/^weekdays$/i.test(match[1]!) && !instructions.ignoreHolidays) return;
    let count = 0;
    for (let day = start; day <= end; day++) {
      const weekdayIndex = new Date(day * 86_400_000).getUTCDay();
      if (weekdayIndex !== 0 && weekdayIndex !== 6) count++;
    }
    const label = match[1]!.toLowerCase();
    return {
      executor: "weekday_count_v1", kind: "weekday_count", domain: "general", taskType: "completion",
      deliverable: "Exact weekday count", rationale: "The request names two ISO dates, counts both endpoints and excludes no holidays, so Orchize counts Monday to Friday locally.",
      summary: instructions.numberOnly ? String(count) : "There are " + count + " " + label + " from " + startText + " to " + endText + ", counting both dates (Monday to Friday, no holidays excluded).",
      evidence: { start: startText, end: endText, inclusive: true, holidaysExcluded: false, count }
    };
  }
  if (instructions.ignoreHolidays) return;
  const count = end - start + (inclusive ? 1 : 0);
  return {
    executor: "day_count_v1", kind: "day_count", domain: "general", taskType: "completion",
    deliverable: "Exact calendar-day count", rationale: "The request names two ISO dates, so Orchize computes the calendar difference locally.",
    summary: instructions.numberOnly ? String(count)
      : inclusive ? "Counting both dates, there are " + count + " days from " + startText + " to " + endText + "."
        : "There are " + count + " days from " + startText + " to " + endText + " (the difference between the dates; add 1 to count both dates).",
    evidence: { start: startText, end: endText, inclusive, count }
  };
}

const LIST = PLAIN_NUM + "(?:\\s*,\\s*" + PLAIN_NUM + "){1,127}(?:,?\\s+and\\s+" + PLAIN_NUM + ")?";
const statsQuestion = new RegExp(
  "^(?:please\\s+)?(?:what is|what's|calculate|compute|find)\\s+the\\s+(sum|total|average|mean|arithmetic mean|minimum|maximum|smallest value|largest value|range)\\s+of\\s+(" + LIST + ")\\s*[?.]", "i");

function listStatistic(prompt: string): LocalAnswer | undefined {
  const match = statsQuestion.exec(prompt);
  if (!match) return;
  const listText = match[2]!;
  // "1,000" could be one number or two; leave grouped thousands to the model.
  if (/\d,\d{3}(?!\d)/.test(listText)) return;
  const instructions = parseInstructions(prompt.slice(match[0].length));
  if (!instructions || instructions.inclusive || instructions.ignoreHolidays || instructions.minusForDecrease) return;
  const items = listText.split(/\s*,\s*(?:and\s+)?|\s+and\s+/).filter(Boolean);
  const values = items.map(parseDecimal);
  if (values.some(v => !v)) return;
  const xs = values as Exact[];
  const op = match[1]!.toLowerCase();
  const sum = xs.reduce(add, exact(0n, 1n));
  const sorted = [...xs].sort(cmp);
  const result = op === "sum" || op === "total" ? sum
    : op === "minimum" || op === "smallest value" ? sorted[0]!
      : op === "maximum" || op === "largest value" ? sorted.at(-1)!
        : op === "range" ? sub(sorted.at(-1)!, sorted[0]!)
          : div(sum, exact(BigInt(xs.length), 1n));
  const value = instructions.decimals !== undefined ? roundExact(result, instructions.decimals) : exactText(result, 6);
  if (value === undefined) return;
  const name = op === "total" ? "sum" : op === "arithmetic mean" || op === "mean" ? "average" : op.replace(" value", "");
  return {
    executor: "list_statistic_v1", kind: "list_" + name, domain: "general", taskType: "completion",
    deliverable: "Exact " + name + " of the listed numbers", rationale: "The request lists every number and asks for one statistic, which Orchize computes with exact decimal arithmetic.",
    summary: instructions.numberOnly ? value : "The " + name + " of the " + xs.length + " numbers is " + value + ".",
    evidence: { statistic: name, count: xs.length, value, decimals: instructions.decimals ?? null }
  };
}

const handlers = [percentChange, dateCount, listStatistic];

export function localAnswer(prompt: string): LocalAnswer | undefined {
  const text = prompt.trim().replace(/\s+/g, " ");
  if (!text || text.length > 2400) return;
  for (const handler of handlers) {
    const answer = handler(text);
    if (answer) return answer;
  }
  return;
}
