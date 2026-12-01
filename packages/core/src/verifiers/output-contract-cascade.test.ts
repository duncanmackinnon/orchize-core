import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildCascadeEscalationPrompt,
  detectStrictOutputContract,
  repairAndVerifyOutputContract
} from "./output-contract-cascade.js";

describe("output-contract-cascade", () => {
  it("detects strict JSON, SQL, code, and freeform contracts from prompt and responseFormat", () => {
    assert.equal(detectStrictOutputContract("List items", "json"), "json_any");
    assert.equal(
      detectStrictOutputContract("Return a JSON object with id and name", "json"),
      "json_object"
    );
    assert.equal(
      detectStrictOutputContract("Return a JSON array of objects", "json"),
      "json_array"
    );
    assert.equal(
      detectStrictOutputContract("Return [...] as JSON only"),
      "json_array"
    );
    assert.equal(
      detectStrictOutputContract("Output only valid JSON object: {...}"),
      "json_object"
    );
    assert.equal(
      detectStrictOutputContract("No markdown; reply with raw JSON"),
      "json_any"
    );
    assert.equal(
      detectStrictOutputContract("Return only valid SQL for this query."),
      "sql"
    );
    assert.equal(
      detectStrictOutputContract("Return only TypeScript code."),
      "code"
    );
    assert.equal(
      detectStrictOutputContract("Explain how to return JSON in Express."),
      "none"
    );
    assert.equal(
      detectStrictOutputContract("Summarize the Q3 financial outlook."),
      "none"
    );
  });

  it("passes valid raw JSON without mutation", () => {
    const res = repairAndVerifyOutputContract(
      '  {"status":"ok","count":2}  ',
      "json_object"
    );
    assert.equal(res.valid, true);
    assert.equal(res.repaired, false);
    assert.equal(res.contract, "json_object");
    assert.equal(res.content, '{"status":"ok","count":2}');
    assert.equal(res.failureReason, undefined);
  });

  it("repairs JSON wrapped in a single outer markdown fence verbatim", () => {
    const fencedObject = '```json\n{\n  "id": 7,\n  "items": ["a", "b"]\n}\n```';
    const objRes = repairAndVerifyOutputContract(fencedObject, "json_object");
    assert.equal(objRes.valid, true);
    assert.equal(objRes.repaired, true);
    assert.equal(objRes.content, '{\n  "id": 7,\n  "items": ["a", "b"]\n}');

    const fencedArray = '  ```JSON\r\n[1, 2, 3]\r\n```  ';
    const arrRes = repairAndVerifyOutputContract(fencedArray, "json_array");
    assert.equal(arrRes.valid, true);
    assert.equal(arrRes.repaired, true);
    assert.equal(arrRes.content, "[1, 2, 3]");
  });

  it("rejects mismatched JSON root types even when JSON syntax is valid", () => {
    const objForArray = repairAndVerifyOutputContract("{}", "json_array");
    assert.equal(objForArray.valid, false);
    assert.equal(objForArray.repaired, false);
    assert.match(objForArray.failureReason ?? "", /expected JSON array, got object/);

    const arrForObject = repairAndVerifyOutputContract("[1, 2]", "json_object");
    assert.equal(arrForObject.valid, false);
    assert.equal(arrForObject.repaired, false);
    assert.match(arrForObject.failureReason ?? "", /expected JSON object, got array/);

    const fencedWrongRoot = repairAndVerifyOutputContract(
      '```json\n{"wrong":true}\n```',
      "json_array"
    );
    assert.equal(fencedWrongRoot.valid, false);
    assert.equal(fencedWrongRoot.repaired, false);
    assert.match(fencedWrongRoot.failureReason ?? "", /expected JSON array, got object/);
  });

  it("rejects malformed JSON and prose-contaminated output with failureReason", () => {
    const malformed = repairAndVerifyOutputContract("{bad json", "json_object");
    assert.equal(malformed.valid, false);
    assert.equal(malformed.repaired, false);
    assert.match(malformed.failureReason ?? "", /Output failed strict JSON contract/);

    const prosePlusFence = repairAndVerifyOutputContract(
      'Here is your JSON:\n```json\n{"a": 1}\n```',
      "json_object"
    );
    assert.equal(prosePlusFence.valid, false);
    assert.equal(prosePlusFence.repaired, false);
    assert.match(prosePlusFence.failureReason ?? "", /Output failed strict JSON contract/);
  });

  it("runs deterministic canary arithmetic, quote, and code-syntax checks when sourceContexts or code contract present", () => {
    const contexts = ["Revenue was $100 and costs were $40 in Q3."];

    const badMath = repairAndVerifyOutputContract(
      "Profit was $100 - $40 = $90.",
      "none",
      contexts
    );
    assert.equal(badMath.valid, false);
    assert.match(badMath.failureReason ?? "", /arithmetic/i);

    const badQuote = repairAndVerifyOutputContract(
      'Report stated "Orchize achieved 999% revenue growth overnight".',
      "none",
      contexts
    );
    assert.equal(badQuote.valid, false);
    assert.match(badQuote.failureReason ?? "", /ungrounded quote/i);

    const brokenCode = repairAndVerifyOutputContract(
      "```ts\nexport function run() {\n  return 1;\n```",
      "code"
    );
    assert.equal(brokenCode.valid, false);
    assert.match(brokenCode.failureReason ?? "", /code syntax error/i);

    const validPass = repairAndVerifyOutputContract(
      'As noted, "Revenue was $100 and costs were $40" so profit is $100 - $40 = $60.',
      "none",
      contexts
    );
    assert.equal(validPass.valid, true);
    assert.equal(validPass.repaired, false);

    const emptySql = repairAndVerifyOutputContract("   ", "sql");
    assert.equal(emptySql.valid, false);
    assert.match(emptySql.failureReason ?? "", /empty response/);
  });

  it("builds a bounded cascade escalation prompt with contract instructions", () => {
    const longReason = `Failure:\n${"x".repeat(300)}`;
    const prompt = buildCascadeEscalationPrompt(longReason, "json_object");
    assert.match(prompt, /Return ONLY raw valid JSON object matching the requested schema/i);
    assert.match(prompt, /no Markdown fences or commentary/i);
    assert.match(prompt, /\.\.\./);
    assert.ok(prompt.length < 340);
  });
});
