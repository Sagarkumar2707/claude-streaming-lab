# Claude Streaming Lab (No API Key)

A small TypeScript exercise for processing recorded Claude Messages API stream events,
handling every documented `stop_reason`, and testing retry/backoff using a mocked client.

## Requirements

- Node.js 18+
- npm

## Run

```bash
npm install
npm test
npm run typecheck
```

No Anthropic SDK, API key, or network request is required.

## What is included

- `src/streamHandler.ts`: combines streamed text deltas, collects partial tool JSON,
  records unknown events, and maps all documented stop reasons to explicit actions.
- `src/sampleEvents.ts`: recorded text and tool-use event sequences.
- `src/retry.ts`: retries transient failures with capped exponential backoff.
- `tests/`: Vitest tests using a mocked client and an injected fake `sleep` function.

## Stop reason decisions

| stop_reason | Lab action |
|---|---|
| `end_turn` | Complete; use the response |
| `max_tokens` | Truncated; increase token budget or deliberately continue |
| `stop_sequence` | Stopped by configured sequence |
| `tool_use` | Execute validated tool calls, then send tool results |
| `pause_turn` | Continue the paused server-tool turn |
| `refusal` | Surface refusal / apply a documented fallback policy |
| `model_context_window_exceeded` | Truncated; reduce or summarize context |

The stream processor does **not** execute tools. It only collects and parses tool input;
the application must validate the input and execute only approved tools.

## Retry design

Retry is for transient request failures (network errors, 408, 429, 5xx, and 529 overload).
It does not retry successful responses just because `stop_reason` is `max_tokens`,
`tool_use`, `refusal`, or another value. Those are application-flow outcomes, not
transport failures. Backoff is exponential and capped; tests inject a fake sleep so
they run instantly.

## Notes

The event handler is a teaching example for recorded event payloads. In production,
prefer the official Anthropic TypeScript SDK streaming helpers and its accumulated
final message. Unknown event types are recorded rather than crashing, because the
API can add event types over time.
