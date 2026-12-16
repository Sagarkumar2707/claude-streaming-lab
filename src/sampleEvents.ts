import type { StreamEvent } from "./types";

// Recorded example: equivalent to a small successful Claude SSE response.
export const sampleTextStream: StreamEvent[] = [
  { type: "message_start", message: { id: "msg_demo", role: "assistant", content: [] } },
  { type: "content_block_start", index: 0, content_block: { type: "text" } },
  { type: "ping" },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "there!" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
  { type: "message_stop" },
];

export const sampleToolStream: StreamEvent[] = [
  { type: "message_start" },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "lookup_weather" } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"Ahmedabad"}' } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use" } },
  { type: "message_stop" },
];
