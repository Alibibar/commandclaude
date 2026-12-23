import type { ParsedEvent, TokenUsage } from "../types.js";

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

// Persist only activity, never image payloads, thinking blocks or full tool inputs.
export function claudeEvents(emit: (line: string) => void) {
  const pending = new Map<string, ParsedEvent>();
  let lastText: string | undefined;
  function send(event: Omit<ParsedEvent, "timestamp">) {
    const record = {...event, timestamp: new Date().toISOString()};
    emit(JSON.stringify(record));
    return record;
  }
  function message(text: unknown) {
    if (typeof text !== "string" || !text || text === lastText) return;
    lastText = text;
    send({kind:"agent_message", text});
  }
  return (line: string) => {
    let e;
    try { e = JSON.parse(line); }
    catch { send({kind:"warning", text:"Malformed Claude stream event"}); return; }
    if (e?.type === "system" && e.subtype === "init") {
      send({kind:"thread_started", sessionId:e.session_id, raw:{model:e.model}});
      send({kind:"turn_started"});
    } else if (e?.type === "assistant" || e?.type === "user") {
      if (!Array.isArray(e.message?.content)) return;
      for (const b of e.message.content) {
        if (b?.type === "text" && e.type === "assistant") message(b.text);
        if (b?.type === "tool_use" && typeof b.id === "string") {
          const file = b.input?.file_path ?? b.input?.notebook_path;
          const edit = ["Edit","Write","NotebookEdit","MultiEdit"].includes(b.name);
          const event = send({kind:b.name === "Bash" ? "command" : edit ? "file_change" :
              String(b.name).startsWith("mcp__") ? "mcp_tool_call" : "tool_call",
            itemId:b.id, tool:b.name, status:"in_progress",
            files:edit && typeof file === "string" ? [file] : undefined,
            command:b.name === "Bash" && typeof b.input?.command === "string" ? b.input.command : undefined});
          pending.set(b.id,event);
        }
        if (b?.type === "tool_result") {
          const event = pending.get(b.tool_use_id);
          if (!event) continue;
          pending.delete(b.tool_use_id);
          const output = b.is_error && typeof b.content === "string" ? b.content : "";
          const code = /^Exit code (\d+)\b/.exec(output);
          send({...event, status:b.is_error ? "failed" : "completed",
            exitCode:code ? Number(code[1]) : undefined, text:output.slice(-4000) || undefined});
        }
      }
    } else if (e?.type === "result") {
      const u = e.usage;
      const read = count(u?.cache_read_input_tokens);
      const write = count(u?.cache_creation_input_tokens);
      const input = count(u?.input_tokens);
      const usage: TokenUsage | undefined = u ? {
        input_tokens:input + read + write, uncached_input_tokens:input,
        cached_input_tokens:read, cache_read_input_tokens:read, cache_creation_input_tokens:write,
        output_tokens:count(u.output_tokens),
        total_cost_usd:typeof e.total_cost_usd === "number" ? e.total_cost_usd : undefined,
      } : undefined;
      if (e.is_error || e.subtype !== "success") {
        send({kind:"turn_failed", sessionId:e.session_id, usage,
          text:e.result || (Array.isArray(e.errors) && e.errors.join("\n")) || e.subtype || "Claude failed"});
      } else {
        message(e.result);
        send({kind:"turn_completed",sessionId:e.session_id,usage});
      }
    } else if (e?.type === "error") {
      send({kind:"turn_failed", text:String(e.error?.message ?? e.error ?? "Claude error")});
    }
  };
}
