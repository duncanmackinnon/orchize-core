import { createHash } from "node:crypto";
import type { ProviderProgress } from "@orchize/contracts";

/** JSONL framing only: expose public assistant messages, never raw stream records. */
export function publicProgressStream(provider: "codex" | "antigravity", model: string, emit?: (update: ProviderProgress) => void) {
  let pending = "";
  const seen = new Set<string>();
  const consume = (line: string) => {
    if (!emit || line.length > 1024 * 1024) return;
    let event: any; try { event = JSON.parse(line); } catch { return; }
    let text: unknown, id: unknown, phase: ProviderProgress["phase"] = "message";
    if (provider === "codex") {
      if (!["item.completed", "item/completed"].includes(event?.type ?? event?.method)) return;
      const item = event.item ?? event.params?.item;
      if (!["agent_message", "agentMessage"].includes(item?.type)) return;
      if (item.phase && !["commentary", "partial_answer"].includes(item.phase)) return;
      text = item.text; id = item.id; phase = item.phase ?? "message";
    } else {
      if (event?.event !== "assistant") return;
      const message = event.message;
      if (message?.role && message.role !== "assistant") return;
      const publicChannel = (part: any) =>
        !part?.thought && !part?.thinking && !part?.reasoning &&
        (part?.channel === undefined || ["assistant", "commentary", "public", "final"].includes(part.channel)) &&
        (part?.phase === undefined || ["commentary", "partial_answer", "message"].includes(part.phase));
      if (!publicChannel(event) || !publicChannel(message)) return;
      text = typeof message?.content === "string" ? message.content : Array.isArray(message?.content)
        ? message.content.filter((block: any) => block?.type === "text" && typeof block.text === "string" && publicChannel(block)).map((block: any) => block.text).join("\n") : undefined;
      id = event.id ?? message?.id;
      phase = message?.phase ?? event.phase ?? "message";
    }
    if (typeof text !== "string" || !text.trim() || text.length > 8000) return;
    // The adapters also return structured controller actions. Those belong to
    // Orchize's executor, rather than the user's progress conversation.
    if (/^\s*(?:[\[{]|```)/.test(text)) return;
    const identity = typeof id === "string" && id.length <= 200 ? id : createHash("sha256").update(text).digest("hex");
    if (seen.has(identity) || seen.size >= 50) return;
    seen.add(identity);
    try { emit({ id: identity, provider, model, text, phase }); } catch { /* Display callbacks cannot replay inference. */ }
  };
  return {
    push(chunk: string) {
      pending += chunk;
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) { consume(pending.slice(0, end)); pending = pending.slice(end + 1); }
      if (pending.length > 1024 * 1024) pending = "";
    },
    finish() { if (pending) consume(pending); pending = ""; }
  };
}
