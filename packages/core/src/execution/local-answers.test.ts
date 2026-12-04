import test from "node:test";
import assert from "node:assert/strict";
import { exactText, localAnswer, parseDecimal, roundExact } from "./local-answers.js";
import { localArithmetic } from "./local-arithmetic.js";

// Reference implementations written independently of the handlers.
function weekdaysBetween(start: string, end: string): number {
  let count = 0;
  for (let t = Date.parse(start + "T00:00:00Z"); t <= Date.parse(end + "T00:00:00Z"); t += 86_400_000) {
    const day = new Date(t).getUTCDay();
    if (day !== 0 && day !== 6) count++;
  }
  return count;
}

test("exact decimal helpers round half away from zero and refuse ties", () => {
  assert.equal(roundExact(parseDecimal("2.345")!, 2), undefined, "an exact tie is ambiguous");
  assert.equal(roundExact(parseDecimal("2.3451")!, 2), "2.35");
  assert.equal(roundExact(parseDecimal("-2.3451")!, 2), "-2.35");
  assert.equal(roundExact(parseDecimal("-0.001")!, 1), "0.0");
  assert.equal(exactText(parseDecimal("1,234.500")!), "1234.5");
  assert.equal(parseDecimal("1234567890123456"), undefined, "more than 15 significant digits");
  assert.equal(parseDecimal("1,23"), undefined);
});

test("percentage change answers both phrasings and honours output instructions", () => {
  const stated = localAnswer("Revenue was 48,000 last quarter and 51,120 this quarter. What is the percentage change? Round to one decimal place, use a minus sign for a decrease, and reply with the number only (no % sign).");
  assert.equal(stated?.executor, "percent_change_v1");
  assert.equal(stated.summary, "6.5");
  const drop = localAnswer("Revenue was 200,000 last quarter and 150,001 this quarter. What is the percentage change? Round to one decimal place, use a minus sign for a decrease, and reply with the number only (no % sign).");
  assert.equal(drop?.summary, "-25.0");
  const sentence = localAnswer("What is the percentage change from 80 to 100?");
  assert.equal(sentence?.summary, "From 80 to 100 is a change of 25% (an increase).");
  const third = localAnswer("What is the percent change from 3 to 4?");
  assert.match(third!.summary, /about 33\.33%/);
});

test("percentage change checks against a float reference over many generated cases", () => {
  let checked = 0;
  for (let a = 20_000; a < 900_000; a += 7_919) {
    for (const step of [-400, -37, 0, 1, 123, 599]) {
      const b = Math.round(a * (1 + step / 1000));
      const prompt = "Revenue was " + a.toLocaleString("en-US") + " last quarter and " + b.toLocaleString("en-US") +
        " this quarter. What is the percentage change? Round to one decimal place, use a minus sign for a decrease, and reply with the number only (no % sign).";
      const answer = localAnswer(prompt);
      const reference = ((b - a) / a) * 100;
      const scaled = reference * 10;
      if (Math.abs(scaled - Math.trunc(scaled)) > 0.4999 && Math.abs(scaled - Math.trunc(scaled)) < 0.5001) {
        continue; // within float noise of a tie; the handler may correctly refuse
      }
      assert.ok(answer, prompt);
      assert.equal(Number(answer.summary), Math.round(Math.abs(scaled)) / 10 * Math.sign(scaled) || 0, prompt);
      checked++;
    }
  }
  assert.ok(checked > 600);
});

test("weekday counts match a day-by-day reference and need explicit endpoint and holiday rules", () => {
  for (const [start, end] of [["2027-01-01", "2027-01-31"], ["2027-03-06", "2027-03-07"], ["2027-12-24", "2028-01-03"], ["2028-02-26", "2028-03-01"]] as const) {
    const answer = localAnswer("How many weekdays (Monday to Friday) are there from " + start + " to " + end +
      ", counting both dates if they are weekdays? Ignore public holidays. Reply with the integer only.");
    assert.equal(answer?.executor, "weekday_count_v1");
    assert.equal(answer.summary, String(weekdaysBetween(start, end)));
  }
  assert.equal(localAnswer("How many business days are there from 2027-01-01 to 2027-01-31 inclusive? Ignore holidays.")?.evidence.count, 21);
  for (const unresolved of [
    "How many weekdays are there from 2027-01-01 to 2027-01-31?",
    "How many business days are there from 2027-01-01 to 2027-01-31 inclusive?",
    "How many weekdays are there from 2027-01-31 to 2027-01-01 inclusive?",
    "How many weekdays are there from 2027-02-30 to 2027-03-03 inclusive?"
  ]) assert.equal(localAnswer(unresolved), undefined, unresolved);
});

test("calendar day counts state the convention they used", () => {
  assert.equal(localAnswer("How many days are there between 2027-01-01 and 2027-03-01?")?.evidence.count, 59);
  assert.equal(localAnswer("How many days are there from 2028-01-01 to 2028-03-01, inclusive? Reply with the number only.")?.summary, "61");
  assert.match(localAnswer("How many days are there from 2027-01-01 to 2027-01-02?")!.summary, /add 1 to count both dates/);
});

test("list statistics are exact and refuse ambiguous lists or unterminated averages", () => {
  assert.equal(localAnswer("What is the sum of 0.1, 0.2, 0.3?")?.summary, "The sum of the 3 numbers is 0.6.");
  assert.equal(localAnswer("What is the average of 1, 2, 3 and 5? Reply with the number only.")?.summary, "2.75");
  assert.equal(localAnswer("What is the mean of 1, 2, 2? Round to two decimal places.")?.evidence.value, "1.67");
  assert.equal(localAnswer("What is the mean of 1, 2, 2?"), undefined, "1.666... does not terminate and no rounding was given");
  assert.equal(localAnswer("What is the range of -4, 7.5, 2?")?.evidence.value, "11.5");
  assert.equal(localAnswer("What is the maximum of -4, -7?")?.evidence.value, "-4");
  assert.equal(localAnswer("What is the sum of 1,000, 7?"), undefined);
});

test("anything beyond the recognised question and instructions goes to the router", () => {
  for (const extra of [
    "What is the sum of 1, 2, 3? Then explain how addition works.",
    "What is the sum of 1, 2, 3? Plot it.",
    "What is the percentage change from 80 to 100? Assume inflation of 3%.",
    "What is the percentage change from 0 to 100?",
    "What is the percentage change from -5 to 10?",
    "Revenue after refunds was 100 last quarter and 120 this quarter. What is the percentage change?",
    "How many weekdays are there from 2027-01-01 to 2027-01-31 inclusive? Exclude Canadian holidays.",
    "What is the sum of the numbers in the attached file?",
    "Tell me a joke about 1, 2, 3."
  ]) assert.equal(localAnswer(extra), undefined, extra);
});

test("the router entry point keeps invoice and median checks ahead of the new handlers", () => {
  assert.equal(localArithmetic("What is the median of 6, 2, 4?")?.executor, "median_v1");
  assert.equal(localArithmetic("What is the sum of 6, 2, 4?")?.executor, "list_statistic_v1");
  assert.equal(localArithmetic("What is the percentage change from 50 to 75?")?.executor, "percent_change_v1");
});
