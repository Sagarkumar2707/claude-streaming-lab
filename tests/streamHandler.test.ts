import { describe, expect, it } from "vitest";
import { handleStopReason, processRecordedStream } from "../src/streamHandler";
import { sampleTextStream, sampleToolStream } from "../src/sampleEvents";

describe("recorded stream handler", () => {
  it("combines text deltas and reads the final stop reason", () => {
    const result = processRecordedStream(sampleTextStream);
    expect(result.text).toBe("Hello there!");
    expect(result.stopReason).toBe("end_turn");
    expect(result.stopOutcome.action).toBe("complete");
    expect(result.usage?.output_tokens).toBe(4);
  });

  it("collects partial tool JSON and parses it only when complete", () => {
    const result = processRecordedStream(sampleToolStream);
    expect(result.stopOutcome.action).toBe("execute_tools");
    expect(result.parsedToolInputs[1]).toEqual({ city: "Ahmedabad" });
  });

  it.each([
    ["end_turn", "complete"],
    ["max_tokens", "truncated"],
    ["stop_sequence", "stopped"],
    ["tool_use", "execute_tools"],
    ["pause_turn", "continue"],
    ["refusal", "refused"],
    ["model_context_window_exceeded", "truncated"],
  ] as const)("handles stop_reason %s", (reason, expectedAction) => {
    expect(handleStopReason(reason).action).toBe(expectedAction);
  });

  it("does not throw on unknown event types or unknown stop reasons", () => {
    const result = processRecordedStream([
      { type: "future_event_type" },
      { type: "message_delta", delta: { stop_reason: "future_stop_reason" as never } },
    ]);
    expect(result.unknownEvents).toContain("future_event_type");
    expect(result.stopOutcome.action).toBe("unknown");
  });
});
