# Transcript SSE captures

`streams.json` captures `GET /api/conversations/:id`. It maps each scenario name to an ordered
array of SSE records: `{ "event": "snapshot" | "delta", "data": "<raw SSE data>", "expected": { ... } }`.
`data` is a string, not an already-parsed payload. `expected` is the **full wire replica after the
event**.

Each scenario starts a new connection and opens with a `snapshot` of `{ view, stats, contextTokens }`.
A `delta` carries `{ ops, stats?, contextTokens? }`. Its operations are plain Chord tuples with
paths relative to `view`; included metadata replaces its previous value, and omitted metadata
stays unchanged. Durable root replacements arrive as new snapshots. The captures replay the
recorded operations, not an exact comparison with today's sequence of tuples.

- `tool-live-settlement`: running tool and output, keys with slashes and tildes, missing and
  explicit null fields, a settled tool result, live draft growth and answer settlement, then
  a doc-only model switch that clears the prior branch. The entry and draft clearing share one
  delivery.
- `window-trim`: opening 50 entries, append to 100, then trim to 50 and set `view.before`.
- `reconnect`: the same conversation as `window-trim`, after additional commits while disconnected.
  The opening window has no overlap with the last one received.

The capture test uses the real Host route and Durable watches. It scripts real Durable commits
instead of scheduling provider calls so timestamps, IDs, and delivery boundaries are reproducible.
Expected views come from a separate Durable observation over the same commits. The test
reconstructs the replica using Chord's `applyImmutable`, independently of the terminal reader.
It validates every state against `TranscriptSnapshot` in `src/transcript-wire.ts` and compares
it with the expected full state.

Refresh from the repository root:

```sh
KEY_REFRESH_TRANSCRIPT_FIXTURES=1 pnpm exec vitest run tests/host.test.ts -t 'captures transcript-v1'
pnpm exec biome format --write tests/fixtures/transcript-v1/streams.json
```

The terminal tests replay the saved captures. The host only generates the long window and
reconnect scenarios on an explicit refresh; Durable owns the window bounds.
