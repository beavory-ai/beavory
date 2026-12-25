import type { AttributeValue, Attributes } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import type { MessageData, ModelRequest, ModelUsage } from "@beavory/core";
import { TRACE_ATTRIBUTE, mappedSpan, readJson } from "../attributes.js";
import { genAIMessages, inputMessages } from "../messages.js";
import { OTLPAdapter } from "./otlp.js";

const INPUT_ATTRIBUTE = "lmnr.span.input";
const OUTPUT_ATTRIBUTE = "lmnr.span.output";
const CONVERSATION_ATTRIBUTE = "gen_ai.conversation.id";
const SESSION_ATTRIBUTE = TRACE_ATTRIBUTE.METADATA_PREFIX + "sessionId";

export interface LaminarOptions {
  apiKey?: string;
  /** Full OTLP/HTTP trace URL; otherwise uses LMNR_BASE_URL plus /v1/traces. */
  endpoint?: string;
}

type TraceMessage = Pick<MessageData, "role" | "content" | "toolCallId">;

function conversation(values: readonly TraceMessage[]): string {
  return JSON.stringify(values.map(({ role, content, toolCallId }) => ({
    role, content, ...(toolCallId !== undefined ? { toolCallId } : {}),
  })));
}

/** Laminar's GenAI parser uses thinking and result for these part fields. */
function laminarMessages(values: readonly TraceMessage[]) {
  return genAIMessages(values).map(message => ({
    ...message,
    parts: message.parts.map(part => {
      if (part.type === "reasoning") return { ...part, type: "thinking" };
      if (part.type === "tool_call_response" && "response" in part) {
        const { response, ...rest } = part;
        return { ...rest, result: response };
      }
      return part;
    }),
  }));
}

/** Laminar OTLP/HTTP authentication and native span/message mapping. */
export class LaminarAdapter extends OTLPAdapter {
  constructor(options: LaminarOptions = {}) {
    const apiKey = options.apiKey ?? process.env.LMNR_PROJECT_API_KEY;
    if (!apiKey) throw Error("Laminar requires apiKey or LMNR_PROJECT_API_KEY");
    const base = (process.env.LMNR_BASE_URL ?? "https://api.lmnr.ai").replace(/\/+$/, "");
    super({ endpoint: options.endpoint ?? base + "/v1/traces", headers: { Authorization: "Bearer " + apiKey } });
  }

  protected override mapSpan(span: ReadableSpan): ReadableSpan {
    const attributes: Attributes = { ...span.attributes };
    const type = String(span.attributes[TRACE_ATTRIBUTE.OBSERVATION_TYPE]);
    attributes["lmnr.span.type"] = ({ agent: "EXECUTOR", span: "DEFAULT", generation: "LLM", tool: "TOOL" } as Record<string, string>)[type] ?? "DEFAULT";
    if (span.attributes[SESSION_ATTRIBUTE] && typeof span.attributes[CONVERSATION_ATTRIBUTE] === "string")
      attributes["session.id"] = span.attributes[CONVERSATION_ATTRIBUTE];

    // Association metadata is trace-wide in Laminar. Keep attempt/tool identity
    // on its original beavory.* fields instead of propagating it to every span.
    if (type === "agent") {
      if (span.attributes[SESSION_ATTRIBUTE])
        attributes["lmnr.association.properties.session_id"] = span.attributes[CONVERSATION_ATTRIBUTE];
      if (span.attributes[TRACE_ATTRIBUTE.TRACE_TAGS] !== undefined)
        attributes["lmnr.association.properties.tags"] = span.attributes[TRACE_ATTRIBUTE.TRACE_TAGS];
      if (span.attributes[TRACE_ATTRIBUTE.TRACE_NAME] !== undefined)
        attributes["trace.name"] = span.attributes[TRACE_ATTRIBUTE.TRACE_NAME];
      for (const [key, value] of Object.entries(span.attributes)) {
        if (!key.startsWith(TRACE_ATTRIBUTE.METADATA_PREFIX)) continue;
        let parsed: unknown = value;
        // Keep text that an attribute length limit left as invalid JSON.
        try { if (typeof value === "string") parsed = JSON.parse(value); } catch { }
        if (parsed !== null && parsed !== undefined)
          attributes[key.replace(TRACE_ATTRIBUTE.METADATA_PREFIX, "lmnr.association.properties.metadata.")] = typeof parsed === "object" ? JSON.stringify(parsed) : (parsed as AttributeValue);
      }
    }

    for (const [source, target] of [[TRACE_ATTRIBUTE.INPUT, INPUT_ATTRIBUTE], [TRACE_ATTRIBUTE.OUTPUT, OUTPUT_ATTRIBUTE]] as const)
      if (span.attributes[source] !== undefined)
        attributes[target] = span.attributes[source];

    if (type === "agent" || type === "span") {
      const request = readJson<Partial<ModelRequest> | MessageData[]>(span, TRACE_ATTRIBUTE.INPUT);
      const values = Array.isArray(request)
        ? inputMessages({ instructions: readJson<ModelRequest["instructions"]>(span, TRACE_ATTRIBUTE.INSTRUCTIONS) ?? { sections: [] }, messages: request })
        : request?.messages
          ? inputMessages({ instructions: request.instructions ?? { sections: [] }, messages: request.messages })
          : undefined;
      if (values) attributes[INPUT_ATTRIBUTE] = conversation(values);
      const output = readJson<MessageData[]>(span, TRACE_ATTRIBUTE.OUTPUT);
      if (Array.isArray(output)) attributes[OUTPUT_ATTRIBUTE] = conversation(output);
    }
    if (type === "generation") {
      const request = readJson<ModelRequest>(span, TRACE_ATTRIBUTE.INPUT);
      if (request?.messages) {
        attributes[INPUT_ATTRIBUTE] = JSON.stringify(laminarMessages(inputMessages(request)));
        attributes["gen_ai.input.messages"] = JSON.stringify(laminarMessages(request.messages));
      }
      const output = readJson<MessageData>(span, TRACE_ATTRIBUTE.OUTPUT);
      if (output?.content) {
        const messages = JSON.stringify(laminarMessages([output]));
        attributes[OUTPUT_ATTRIBUTE] = messages;
        attributes["gen_ai.output.messages"] = messages;
      }
      attributes["gen_ai.system"] = span.attributes["gen_ai.provider.name"];
      const usage = readJson<ModelUsage>(span, TRACE_ATTRIBUTE.USAGE);
      if (usage?.totalTokens !== null && usage?.totalTokens !== undefined)
        attributes["llm.usage.total_tokens"] = usage.totalTokens;
      if (usage?.reasoningOutputTokens !== null && usage?.reasoningOutputTokens !== undefined)
        attributes["gen_ai.usage.reasoning_tokens"] = usage.reasoningOutputTokens;
    }
    if (type === "tool") {
      attributes[INPUT_ATTRIBUTE] = span.attributes["gen_ai.tool.call.arguments"] ?? attributes[INPUT_ATTRIBUTE];
      attributes[OUTPUT_ATTRIBUTE] = span.attributes["gen_ai.tool.call.result"] ?? attributes[OUTPUT_ATTRIBUTE];
    }
    return mappedSpan(span, attributes);
  }
}
