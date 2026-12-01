import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  parseContextJson,
  parseContextSubmission,
  resolveContextRanges,
  type ContextSubmission
} from "./context-corpus.js";

function envelope(value: unknown): string {
  return `\`\`\`orchize-context-v1\n${JSON.stringify(value)}\n\`\`\``;
}

describe("parseContextSubmission", () => {
  it("binds both lossless comparison methods and their explicit order without changing originals", () => {
    const payload = { version: 2, modelId: "test-model:reasoning-low", order: ["lossless-lines-v2", "direct-full-context"],
      instructions: " Exact instructions. ", sources: [{ id: "source", content: " raw text\r\n😀 " }] };
    const prompt = (value: unknown) => "```orchize-context-compare-v2\n" + JSON.stringify(value) + "\n```";
    const parsed = parseContextSubmission(prompt(payload))!;
    assert.deepEqual(parsed.experiment, { version: 2, modelId: payload.modelId, order: payload.order });
    assert.equal(parsed.sources[0]!.content, payload.sources[0]!.content);
    assert.equal(parsed.instructions, payload.instructions);
    for (const update of [{ order: ["direct-full-context", "direct-full-context"] }, { order: ["lossless-lines-v2"] },
      { order: ["direct-full-context", "arbitrary"] }, { version: 1 }, { budget: { maxCostUsd: 1 } }]) {
      assert.throws(() => parseContextSubmission(prompt({ ...payload, ...update })));
    }
  });
  it("parses a bounded comparison without changing the original instructions or source text", () => {
    const payload = { version: 1, modelId: "test-model:reasoning-low", instructions: "  Keep this exactly. 😀 ",
      sources: [{ id: "document", content: " original\ntext 😀 " }] };
    const prompt = "```orchize-context-compare-v1\n" + JSON.stringify(payload) + "\n```";
    const submission = parseContextSubmission(prompt)!;
    assert.equal(submission.instructions, payload.instructions);
    assert.equal(submission.sources[0]!.content, payload.sources[0]!.content);
    assert.equal(submission.experiment?.modelId, payload.modelId);
    assert.equal(resolveContextRanges(submission, [{ sourceId: "document", start: 0, end: 9 }])[0]!.content, " original");
    for (const extra of [{ modelId: "auto" }, { modelId: "other" }, { arms: ["arbitrary"] }, { budget: { maxCostUsd: 5 } }]) {
      assert.throws(() => parseContextSubmission("```orchize-context-compare-v1\n" + JSON.stringify({ ...payload, ...extra }) + "\n```"));
    }
    assert.throws(() => parseContextSubmission(prompt + "\nextra instructions"));
  });
  it("requires an explicit whole-prompt fence and preserves source text", () => {
    assert.equal(parseContextSubmission("ordinary prompt"), undefined);
    assert.throws(() => parseContextSubmission(`${envelope(validPayload())}\ntrailing`));
    assert.throws(() => parseContextSubmission(`leading\n${envelope(validPayload())}`));

    const payload = {
      version: 1,
      instructions: "Keep  spacing\nand newlines exactly. 😀",
      sources: [{ id: "report_1", content: " first\nsecond  😀 " }]
    };
    const submission = parseContextSubmission(envelope(payload))!;
    assert.equal(submission.instructions, payload.instructions);
    assert.equal(submission.sources[0]!.content, payload.sources[0]!.content);
    assert.equal(submission.sources[0]!.characters, payload.sources[0]!.content.length);
    assert.equal(submission.sources[0]!.sha256, digest(payload.sources[0]!.content));
    assert.equal(submission.sha256, digest(JSON.stringify(payload)));
  });

  it("rejects malformed marked fences and JSON", () => {
    assert.throws(() => parseContextSubmission("```orchize-context-v1\n{}"));
    assert.throws(() => parseContextSubmission("```orchize-context-v1\nnot-json\n```"));
    assert.equal(parseContextSubmission("```orchize-context-v2\n{}\n```"), undefined);
  });

  it("rejects duplicate JSON fields recursively, including escaped-equivalent keys", () => {
    assert.throws(() =>
      parseContextSubmission(
        '```orchize-context-v1\n{"version":1,"version":1,"instructions":"x","sources":[{"id":"a","content":"b"}]}\n```'
      )
    );
    assert.throws(() =>
      parseContextSubmission(
        '```orchize-context-v1\n{"version":1,"instructions":"x","sources":[{"id":"a","\\u0069d":"b","content":"c"}]}\n```'
      )
    );
  });

  it("rejects extra fields, invalid source IDs, and duplicate source IDs", () => {
    assert.throws(() =>
      parseContextSubmission(
        envelope({ version: 1, instructions: " \n ", sources: [{ id: "a", content: "b" }] })
      )
    );
    assert.throws(() => parseContextSubmission(envelope({ ...validPayload(), extra: true })));
    assert.throws(() =>
      parseContextSubmission(
        envelope({ version: 1, instructions: "x", sources: [{ id: "not simple", content: "x" }] })
      )
    );
    assert.throws(() =>
      parseContextSubmission(
        envelope({
          version: 1,
          instructions: "x",
          sources: [
            { id: "same", content: "first" },
            { id: "same", content: "second" }
          ]
        })
      )
    );
  });
});

describe("parseContextJson", () => {
  it("parses valid JSON and rejects decoded duplicate keys at any depth", () => {
    assert.deepEqual(parseContextJson('{"action":{"kind":"slice"}}'), {
      action: { kind: "slice" }
    });
    assert.throws(() => parseContextJson('{"action":{"kind":1,"\\u006bind":2}}'));
    assert.throws(() => parseContextJson('{"action":'));
  });
});

describe("resolveContextRanges", () => {
  it("returns exact Unicode slices and their hashes", () => {
    const submission = parseContextSubmission(
      envelope({ version: 1, instructions: "inspect", sources: [{ id: "unicode", content: "A😀BC" }] })
    )!;
    const resolved = resolveContextRanges(submission, [{ sourceId: "unicode", start: 1, end: 4 }]);
    assert.deepEqual(resolved, [
      { sourceId: "unicode", start: 1, end: 4, content: "😀B", sha256: digest("😀B") }
    ]);
  });

  it("rejects invalid, overlapping, surrogate-splitting, and over-budget ranges", () => {
    const submission = parseContextSubmission(
      envelope({ version: 1, instructions: "inspect", sources: [{ id: "s", content: "A😀BCDE" }] })
    )!;
    assert.throws(() => resolveContextRanges(submission, []));
    assert.throws(() => resolveContextRanges(submission, [{ sourceId: "missing", start: 0, end: 1 }]));
    assert.throws(() => resolveContextRanges(submission, [{ sourceId: "s", start: 0, end: 99 }]));
    assert.throws(() => resolveContextRanges(submission, [{ sourceId: "s", start: 0.5, end: 2 }]));
    assert.throws(() => resolveContextRanges(submission, [{ sourceId: "s", start: 2, end: 4 }]));
    assert.throws(() =>
      resolveContextRanges(submission, [
        { sourceId: "s", start: 0, end: 4 },
        { sourceId: "s", start: 3, end: 5 }
      ])
    );
    assert.throws(() => resolveContextRanges(submission, [{ sourceId: "s", start: 0, end: 4 }], 3));
  });

  it("checks source and submission hashes before resolving content", () => {
    const original = parseContextSubmission(envelope(validPayload()))!;
    const badSource: ContextSubmission = {
      ...original,
      sources: [{ ...original.sources[0]!, content: "tampered" }]
    };
    assert.throws(() => resolveContextRanges(badSource, [{ sourceId: "source-1", start: 0, end: 1 }]));

    const badSubmission = { ...original, sha256: "0".repeat(64) };
    assert.throws(() =>
      resolveContextRanges(badSubmission, [{ sourceId: "source-1", start: 0, end: 1 }])
    );
  });
});

function validPayload(): {
  version: number;
  instructions: string;
  sources: Array<{ id: string; content: string }>;
} {
  return {
    version: 1,
    instructions: "Find the relevant evidence.",
    sources: [{ id: "source-1", content: "source text" }]
  };
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
