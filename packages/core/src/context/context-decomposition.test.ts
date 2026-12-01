import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { parseContextSubmission, type ContextSubmission } from "./context-corpus.js";
import {
  ContextDecompositionExecutor,
  validateContextAction,
  type ContextExecutionOptions,
  type ContextProgramInput
} from "./context-decomposition.js";
import { ContextExecutionJournal, contextHash } from "./context-execution-journal.js";

describe("ContextDecompositionExecutor", () => {
  it("executes a real nested dependency in five calls with bounded evidence", async (t) => {
    const instructions = "Apply the supplied correction rules exactly.\nPreserve this full instruction.";
    const fact = "CURRENT=ALPHA";
    const content = `ROOT-START|${"x".repeat(31_000)}|${fact}|${"y".repeat(9_000)}|ROOT-END`;
    const factStart = content.indexOf(fact);
    const child = { sourceId: "dossier", start: factStart - 5, end: factStart + fact.length + 5 };
    const grandchild = { sourceId: "dossier", start: factStart, end: factStart + fact.length };
    const submission = submissionFor(content, instructions);
    const journal = journalFor(t, "nested", submission);
    const requests: Parameters<ContextExecutionOptions["complete"]>[0][] = [];
    const programs: ContextProgramInput[] = [];
    const actions = [
      questions("find current value", child),
      questions("read corrected value", grandchild),
      final("alpha", grandchild, fact),
      final("child reduced alpha", grandchild, fact),
      final("ALPHA is current", grandchild, fact)
    ];

    try {
      const executor = new ContextDecompositionExecutor(
        options(submission, journal, {
          allowance: () => ({ inputTokens: 100_000, outputTokens: 100_000 }),
          complete: async (request) => {
            request.claimDispatch();
            requests.push(request);
            return JSON.stringify({ program: `program-${request.callIndex}` });
          },
          runProgram: async (input) => {
            programs.push(input);
            return { content: actions[programs.length - 1]!, receipt: { stage: programs.length } };
          }
        })
      );
      const result = await executor.execute();

      assert.equal(result.answer.answer, "ALPHA is current");
      assert.equal(result.modelCalls, 5);
      assert.equal(result.stages, 5);
      assert.equal(result.recursive, true);
      assert.equal(requests.length, 5);
      for (const request of requests) {
        assert.ok(request.messages.some((message) => message.role === "user" && message.content === instructions));
      }
      const rootPrompt = requests[0]!.messages.map((message) => message.content).join("\n");
      assert.doesNotMatch(rootPrompt, /ROOT-START|CURRENT=ALPHA|ROOT-END/u);
      assert.equal(programs[0]!.corpus[0]!.content, content);
      assert.equal(programs[1]!.corpus[0]!.content, content.slice(child.start, child.end));
      assert.equal(programs[2]!.corpus[0]!.content, fact);
      const grandchildReceipt = programs[3]!.receipts[0]!;
      assert.equal(grandchildReceipt.question, "read corrected value");
      assert.deepEqual(grandchildReceipt.ranges, [grandchild]);
      assert.equal(grandchildReceipt.answer.answer, "alpha");
      assert.equal(
        grandchildReceipt.fingerprint,
        contextHash(
          JSON.stringify({
            question: grandchildReceipt.question,
            ranges: grandchildReceipt.ranges,
            answer: grandchildReceipt.answer
          })
        )
      );
      assert.equal(programs[4]!.receipts[0]!.answer.answer, "child reduced alpha");
      assert.equal(Object.isFrozen(programs[3]!.receipts), true);
      assert.equal(Object.isFrozen(grandchildReceipt), true);
      assert.equal(Object.isFrozen(grandchildReceipt.ranges), true);
      assert.equal(Object.isFrozen(grandchildReceipt.answer), true);
      assert.match(
        requests[3]!.messages.map((message) => message.content).join("\n"),
        new RegExp(grandchildReceipt.fingerprint, "u")
      );
      assert.match(requests[1]!.messages.map((message) => message.content).join("\n"), /CURRENT=ALPHA/u);
    } finally {
      journal.close();
    }
  });

  it("answers short typed sources directly without running a program", async (t) => {
    const submission = submissionFor("evidence", "Use every instruction byte.\nSecond line.");
    const journal = journalFor(t, "direct", submission);
    let programCalls = 0;
    try {
      const result = await new ContextDecompositionExecutor(
        options(submission, journal, {
          complete: async (request) => {
            request.claimDispatch();
            assert.ok(request.messages.some((message) => message.content === submission.instructions));
            return final("found", { sourceId: "dossier", start: 0, end: 8 }, "evidence");
          },
          runProgram: async () => {
            programCalls += 1;
            throw new Error("short sources must not run generated programs");
          }
        })
      ).execute();
      assert.equal(result.answer.answer, "found");
      assert.equal(result.modelCalls, 1);
      assert.equal(result.stages, 0);
      assert.equal(programCalls, 0);
    } finally {
      journal.close();
    }
  });

  it("rejects escaped scopes, false quotations, unknown fields, and duplicate JSON keys", () => {
    const submission = submissionFor("0123456789abcdefghijklmnopqrstuvwxyz", "inspect");
    const scope = [{ sourceId: "dossier", start: 0, end: 10 }];
    assert.throws(
      () => validateContextAction(final("bad", { sourceId: "dossier", start: 20, end: 21 }, "k"), submission, scope),
      /escaped/u
    );
    assert.throws(
      () => validateContextAction(final("bad", { sourceId: "dossier", start: 0, end: 1 }, "wrong"), submission, scope),
      /does not match/u
    );
    assert.throws(
      () => validateContextAction('{"type":"final","answer":"x","citations":[],"extra":true}', submission, scope),
      /unknown fields/u
    );
    assert.throws(
      () => validateContextAction('{"type":"final","answer":"unsupported","citations":[]}', submission, scope),
      /Invalid context answer/u
    );
    assert.throws(
      () => validateContextAction('{"type":"final","answer":"first","answer":"second","citations":[]}', submission, scope),
      /Duplicate JSON key/u
    );
  });

  it("stops recursion at the depth cap", async (t) => {
    const submission = longSubmission();
    const journal = journalFor(t, "depth", submission);
    const scopes = [range(0, 100), range(0, 50), range(0, 25)];
    let stage = 0;
    try {
      const executor = new ContextDecompositionExecutor(
        options(submission, journal, {
          complete: async (request) => {
            request.claimDispatch();
            return JSON.stringify({ program: `depth-${request.callIndex}` });
          },
          runProgram: async () => ({
            content: questions(`depth-${stage}`, scopes[stage++]!),
            receipt: { stage }
          })
        })
      );
      await assert.rejects(() => executor.execute(), /recursion depth exhausted/u);
    } finally {
      journal.close();
    }
  });

  it("stops repeated source/question fingerprints", async (t) => {
    const submission = longSubmission();
    const journal = journalFor(t, "no-progress", submission);
    const repeated = range(0, 100);
    let stage = 0;
    try {
      const executor = new ContextDecompositionExecutor(
        options(submission, journal, {
          complete: async (request) => {
            request.claimDispatch();
            return JSON.stringify({ program: `repeat-${request.callIndex}` });
          },
          runProgram: async () => ({
            content:
              stage++ === 0
                ? JSON.stringify({
                    type: "questions",
                    questions: [
                      { question: "same", ranges: [repeated] },
                      { question: "same", ranges: [repeated] }
                    ]
                  })
                : final("first child", range(0, 1), "z"),
            receipt: { stage }
          })
        })
      );
      await assert.rejects(() => executor.execute(), /made no progress/u);
    } finally {
      journal.close();
    }
  });

  it("keeps admitted sibling calls available when the first child requests recursion", async (t) => {
    const submission = longSubmission();
    const journal = journalFor(t, "call-cap", submission);
    let modelDispatches = 0;
    let programCalls = 0;
    try {
      const executor = new ContextDecompositionExecutor(
        options(submission, journal, {
          complete: async (request) => {
            request.claimDispatch();
            modelDispatches += 1;
            return JSON.stringify({ program: request.key });
          },
          runProgram: async ({ program }) => {
            programCalls += 1;
            if (program === "context-v1:root:0") {
              return { content: twoQuestions("left", range(0, 100), "right", range(200, 300)), receipt: {} };
            }
            if (program === "context-v1:root:0:0:0") {
              return { content: twoQuestions("a", range(0, 20), "b", range(20, 40)), receipt: {} };
            }
            if (program === "context-v1:root:0:0:0:1:0") {
              return { content: final("right reduced", range(20, 21), "x"), receipt: {} };
            }
            return { content: final("reduced", range(0, 1), "z"), receipt: {} };
          }
        })
      );
      await assert.rejects(() => executor.execute(), /cannot admit children/u);
      assert.equal(modelDispatches, 2);
      assert.equal(programCalls, 2);
    } finally {
      journal.close();
    }
  });

  it("stops before dispatch when tokens are unavailable and after an in-flight cancellation", async (t) => {
    const submission = submissionFor("evidence", "inspect");
    const tokenJournal = journalFor(t, "tokens", submission);
    let dispatches = 0;
    try {
      const executor = new ContextDecompositionExecutor(
        options(submission, tokenJournal, {
          allowance: () => ({ inputTokens: 0, outputTokens: 0 }),
          complete: async (request) => {
            request.claimDispatch();
            dispatches += 1;
            return final("x", range(0, 1), "e");
          }
        })
      );
      await assert.rejects(() => executor.execute(), /token allowance/u);
      assert.equal(dispatches, 0);
    } finally {
      tokenJournal.close();
    }

    const controller = new AbortController();
    const cancelJournal = journalFor(t, "cancel", submission);
    try {
      const executor = new ContextDecompositionExecutor(
        options(submission, cancelJournal, {
          signal: controller.signal,
          complete: async (request) => {
            request.claimDispatch();
            dispatches += 1;
            controller.abort(new Error("cancelled"));
            return final("x", range(0, 1), "e");
          }
        })
      );
      await assert.rejects(() => executor.execute(), /cancelled/u);
      assert.equal(dispatches, 1);
    } finally {
      cancelJournal.close();
    }
  });

  it("reserves worst-case ancestor synthesis input before dispatching a child", async (t) => {
    const submission = longSubmission();
    const journal = journalFor(t, "ancestor-reserve", submission);
    let modelDispatches = 0;
    let programCalls = 0;
    try {
      const executor = new ContextDecompositionExecutor(
        options(submission, journal, {
          allowance: () => ({ inputTokens: 30_000, outputTokens: 20_000 }),
          complete: async (request) => {
            request.claimDispatch();
            modelDispatches += 1;
            return JSON.stringify({ program: "ask-child" });
          },
          runProgram: async () => {
            programCalls += 1;
            return { content: questions("bounded child", range(0, 100)), receipt: {} };
          }
        })
      );
      await assert.rejects(() => executor.execute(), /token allowance/u);
      assert.equal(modelDispatches, 1);
      assert.equal(programCalls, 1);
    } finally {
      journal.close();
    }
  });

  it("reserves admitted sibling input and output before the first child dispatch", async (t) => {
    const submission = longSubmission();
    const siblingAction = twoQuestions("small", range(0, 100), "large", range(100, 30_000));

    const run = async (
      runId: string,
      allowance: { inputTokens: number; outputTokens: number }
    ): Promise<void> => {
      const journal = journalFor(t, runId, submission);
      let modelDispatches = 0;
      let programCalls = 0;
      try {
        const executor = new ContextDecompositionExecutor(
          options(submission, journal, {
            allowance: () => allowance,
            complete: async (request) => {
              request.claimDispatch();
              modelDispatches += 1;
              return JSON.stringify({ program: "admit-two" });
            },
            runProgram: async () => {
              programCalls += 1;
              return { content: siblingAction, receipt: {} };
            }
          })
        );
        await assert.rejects(() => executor.execute(), /token allowance/u);
        assert.equal(modelDispatches, 1);
        assert.equal(programCalls, 1);
      } finally {
        journal.close();
      }
    };

    await run("sibling-input", { inputTokens: 70_000, outputTokens: 20_000 });
    await run("sibling-output", { inputTokens: 1_000_000, outputTokens: 5_000 });
  });
});

describe("ContextExecutionJournal", () => {
  it("replays a durable model receipt with zero new broker calls", async (t) => {
    const submission = submissionFor("evidence", "inspect");
    const file = databaseFor(t);
    const scope = { submissionSha256: submission.sha256 };
    const first = new ContextExecutionJournal(file, "replay", scope);
    let brokerCalls = 0;
    try {
      await new ContextDecompositionExecutor(
        options(submission, first, {
          complete: async (request) => {
            request.claimDispatch();
            brokerCalls += 1;
            return final("saved", range(0, 8), "evidence");
          }
        })
      ).execute();
    } finally {
      first.close();
    }

    const resumed = new ContextExecutionJournal(file, "replay", scope);
    brokerCalls = 0;
    try {
      const result = await new ContextDecompositionExecutor(
        options(submission, resumed, {
          complete: async (request) => {
            request.claimDispatch();
            brokerCalls += 1;
            throw new Error("durable receipt should replay");
          }
        })
      ).execute();
      assert.equal(result.answer.answer, "saved");
      assert.equal(brokerCalls, 0);
    } finally {
      resumed.close();
    }
  });

  it("refuses an ambiguous redispatch and changed run or step scope", async (t) => {
    const submission = submissionFor("evidence", "inspect");
    const file = databaseFor(t);
    const scope = { submissionSha256: submission.sha256 };
    const uncertain = new ContextExecutionJournal(file, "uncertain", scope);
    try {
      await assert.rejects(
        () =>
          new ContextDecompositionExecutor(
            options(submission, uncertain, {
              complete: async (request) => {
                request.claimDispatch();
                throw new Error("connection lost after dispatch");
              }
            })
          ).execute(),
        /connection lost/u
      );
    } finally {
      uncertain.close();
    }

    const resumed = new ContextExecutionJournal(file, "uncertain", scope);
    let actualDispatches = 0;
    try {
      await assert.rejects(
        () =>
          new ContextDecompositionExecutor(
            options(submission, resumed, {
              complete: async (request) => {
                request.claimDispatch();
                actualDispatches += 1;
                return final("unsafe", range(0, 1), "e");
              }
            })
          ).execute(),
        /no duplicate dispatch/u
      );
      assert.equal(actualDispatches, 0);
    } finally {
      resumed.close();
    }

    assert.throws(
      () => new ContextExecutionJournal(file, "uncertain", { submissionSha256: "changed" }),
      /scope changed/u
    );
    const stepJournal = new ContextExecutionJournal(file, "step", scope);
    try {
      stepJournal.bind("same", { request: 1 });
      assert.throws(() => stepJournal.bind("same", { request: 2 }), /request cannot change/u);
    } finally {
      stepJournal.close();
    }
  });
});

function options(
  submission: ContextSubmission,
  journal: ContextExecutionJournal,
  overrides: Partial<ContextExecutionOptions> = {}
): ContextExecutionOptions {
  return {
    submission,
    journal,
    signal: new AbortController().signal,
    runProgram: async () => {
      throw new Error("unexpected generated program");
    },
    complete: async (request) => {
      request.claimDispatch();
      throw new Error("unexpected model request");
    },
    allowance: () => ({ inputTokens: 1_000_000, outputTokens: 1_000_000 }),
    guard: () => undefined,
    record: async () => undefined,
    ...overrides
  };
}

function submissionFor(content: string, instructions: string): ContextSubmission {
  return parseContextSubmission(
    `\`\`\`orchize-context-v1\n${JSON.stringify({
      version: 1,
      instructions,
      sources: [{ id: "dossier", content }]
    })}\n\`\`\``
  )!;
}

function longSubmission(): ContextSubmission {
  return submissionFor(`z${"x".repeat(31_000)}`, "inspect recursively");
}

function range(start: number, end: number): { sourceId: string; start: number; end: number } {
  return { sourceId: "dossier", start, end };
}

function final(
  answer: string,
  citation: { sourceId: string; start: number; end: number },
  quote: string
): string {
  return JSON.stringify({ type: "final", answer, citations: [{ ...citation, quote }] });
}

function questions(
  question: string,
  selected: { sourceId: string; start: number; end: number }
): string {
  return JSON.stringify({ type: "questions", questions: [{ question, ranges: [selected] }] });
}

function twoQuestions(
  leftQuestion: string,
  left: { sourceId: string; start: number; end: number },
  rightQuestion: string,
  right: { sourceId: string; start: number; end: number }
): string {
  return JSON.stringify({
    type: "questions",
    questions: [
      { question: leftQuestion, ranges: [left] },
      { question: rightQuestion, ranges: [right] }
    ]
  });
}

function journalFor(
  t: TestContext,
  runId: string,
  submission: ContextSubmission
): ContextExecutionJournal {
  return new ContextExecutionJournal(databaseFor(t), runId, { submissionSha256: submission.sha256 });
}

function databaseFor(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "orchize-context-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "journal.sqlite");
}
