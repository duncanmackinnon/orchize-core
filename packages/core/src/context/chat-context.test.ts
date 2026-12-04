import { test } from "node:test";
import assert from "node:assert/strict";
import { compactChatMessages, fenceUntrusted, findFencedBlocks } from "./chat-context.js";
import { decompressStructuredContext } from "./structured-context.js";
import { decompressLosslessText } from "./lossless-text.js";

const records = Array.from({ length: 40 }, (_, index) => ({ invoice: `INV-${1000 + index}`, amount: 125.5 + index, status: index % 7 ? "paid" : "disputed" }));
const prettyJson = JSON.stringify(records, null, 2);
const log = Array.from({ length: 60 }, (_, index) => `2026-12-01T10:${String(index).padStart(2, "0")}:00Z INFO scheduler.dispatch worker-3 processed batch ${index} of 60 for tenant acme-corp in 1${index}ms (queue depth nominal, retries 0)`).join("\n");

function bodyOf(text: string): string {
  const [block] = findFencedBlocks(text);
  assert.ok(block);
  return text.slice(block.bodyStart, block.bodyEnd);
}

test("prose stays verbatim and fenced JSON records become a decodable lossless table", () => {
  const prose = "Which invoices are disputed? Keep the exact amounts.\n\n";
  const { messages, stats } = compactChatMessages([{ role: "system", content: "sys" }, { role: "user", content: `${prose}\`\`\`json\n${prettyJson}\n\`\`\`\nThanks.` }]);
  const content = messages[1]!.content;
  assert.ok(content.startsWith(prose));
  assert.ok(content.endsWith("\nThanks."));
  assert.equal(messages[0]!.content, "sys");
  assert.equal(stats.blocksCompacted, 1);
  assert.deepEqual(stats.strategies, ["chat.lossless_typed_table"]);
  assert.ok(stats.charactersAfter < stats.charactersBefore * 0.7);
  const decoded = decompressStructuredContext(bodyOf(content.slice(prose.length)));
  assert.deepEqual(JSON.parse(decoded!), records);
});

test("repetitive logs stay verbatim unless line templates are opted in", () => {
  const input = [{ role: "user" as const, content: `Why is it slow?\n\`\`\`\n${log}\n\`\`\`` }];
  const plain = compactChatMessages(input);
  assert.equal(plain.stats.blocksCompacted, 0);
  assert.equal(plain.messages[0]!.content, input[0]!.content);
  const { messages, stats } = compactChatMessages(input, "apply", { lineTemplates: true });
  assert.equal(stats.blocksCompacted, 1);
  assert.match(stats.strategies[0]!, /lossless-lines/);
  const after = messages[0]!.content;
  assert.equal(decompressLosslessText(bodyOf(after.slice(after.indexOf("]\n") + 2))), log);
});

test("off and observe modes never change what is sent", () => {
  const input = [{ role: "user" as const, content: `\`\`\`json\n${prettyJson}\n\`\`\`` }];
  assert.equal(compactChatMessages(input, "off").messages[0]!.content, input[0]!.content);
  const preview = compactChatMessages(input, "observe");
  assert.equal(preview.messages[0]!.content, input[0]!.content);
  assert.equal(preview.stats.blocksCompacted, 1, "preview still reports what apply would change");
});

test("protected fences, assistant turns, evidence, short and unclosed blocks are untouched", () => {
  const protectedFence = "```orchize-context-v1\n" + prettyJson + "\n```";
  const unclosed = "```json\n" + prettyJson;
  const short = "```json\n[{\"a\":1},{\"a\":2}]\n```";
  const input = [
    { role: "user" as const, content: protectedFence },
    { role: "user" as const, content: unclosed },
    { role: "user" as const, content: short },
    { role: "assistant" as const, content: "```json\n" + prettyJson + "\n```" },
    { role: "user" as const, contextKind: "runtime_evidence" as const, content: "```json\n" + prettyJson + "\n```" }
  ];
  const { messages, stats } = compactChatMessages(input);
  assert.deepEqual(messages, input);
  assert.equal(stats.blocksCompacted, 0);
});

test("untrusted previous output cannot close its own fence and is not JSON-escaped", () => {
  const output = "Here is code:\n```ts\nconst a = \"x\";\n```\nand ````four````";
  const fenced = fenceUntrusted(output, "previous-output");
  const blocks = findFencedBlocks(fenced);
  assert.equal(blocks.length, 1);
  assert.equal(fenced.slice(blocks[0]!.bodyStart, blocks[0]!.bodyEnd), output);
  assert.ok(fenced.length < JSON.stringify(output).length + 20);
  assert.ok(!fenced.includes("\\n"));
});
