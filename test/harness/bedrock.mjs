/** Minimal AWS event stream for the two coding tests. No AWS calls. */
import { crc32 } from "node:zlib";
import { randomUUID } from "node:crypto";

export const model = "us.anthropic.claude-opus-5-5";

function frame(type, payload) {
  const headers = Buffer.concat(Object.entries({
    ":message-type": "event", ":event-type": type, ":content-type": "application/json",
  }).flatMap(([key, value]) => [
    Buffer.from([key.length]), Buffer.from(key), Buffer.from([7, 0, value.length]), Buffer.from(value),
  ]));
  const data = Buffer.from(JSON.stringify(payload));
  const message = Buffer.alloc(16 + headers.length + data.length);
  message.writeUInt32BE(message.length);
  message.writeUInt32BE(headers.length, 4);
  message.writeUInt32BE(crc32(message.subarray(0, 8)), 8);
  headers.copy(message, 12);
  data.copy(message, 12 + headers.length);
  message.writeUInt32BE(crc32(message.subarray(0, -4)), message.length - 4);
  return message;
}

export function respond(res, reply, signed = false, usage = {inputTokens: 100, outputTokens: 20, totalTokens: 120}) {
  const call = typeof reply !== "string";
  res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
  const send = (type, data) => res.write(frame(type, data));
  send("messageStart", {role: "assistant"});
  const contentBlockIndex = signed ? 1 : 0;
  if (signed) {
    send("contentBlockDelta", {contentBlockIndex: 0, delta: {reasoningContent: {signature: "fixture-signature"}}});
    send("contentBlockStop", {contentBlockIndex: 0});
  }
  if (call) send("contentBlockStart", {contentBlockIndex, start: {
    toolUse: {toolUseId: "tool_" + randomUUID(), name: reply.name},
  }});
  const delta = call ? {toolUse: {input: JSON.stringify(reply.args)}} : {text: reply};
  send("contentBlockDelta", {contentBlockIndex, delta});
  send("contentBlockStop", {contentBlockIndex});
  send("messageStop", {stopReason: call ? "tool_use" : "end_turn"});
  send("metadata", {usage, metrics: {latencyMs: 1}});
  res.end();
}
