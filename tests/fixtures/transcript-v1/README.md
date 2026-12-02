# Transcript SSE v1 captures

`streams.json` is a map from scenario name to an ordered array of SSE records:
`{ "event": "snapshot" | "patch", "data": "<raw SSE data>", "expected": { ... } }`.
The general record shape allows an omitted `event` for a data-only SSE record and an omitted
`expected` when no state is asserted. All records here are named v1 events with the **full wire
replica after the event** in `expected`. Each scenario starts a new SSE connection and must start
from its own snapshot. `data` is a string, not an already-parsed payload. No exact JSON Patch
operation order is part of the contract.

- `tool-live-settlement`: running tool and output, escaped keys, missing and explicit null
  fields, a settled tool result, live draft growth and answer settlement, then a doc-only model
  switch that clears the prior branch. The entry and draft clearing share one delivery.
- `window-trim`: opening 50 entries, append to 100, then trim to 50 and set `view.before`.
- `reconnect`: the same conversation as `window-trim`, after additional commits while disconnected.
  The opening window has no overlap with the last one received.

The capture test uses the real Host route and Durable watches. It scripts real Durable commits
instead of scheduling provider calls so timestamps, IDs, and delivery boundaries are reproducible.
Expected views come from a separate Durable observation over the same commits. The test validates
the snapshot and every reconstructed replica against `TranscriptSnapshotV1` in
`src/transcript-wire.ts` and compares them with the expected full states.

Refresh from the repository root:

```sh
KEY_REFRESH_TRANSCRIPT_FIXTURES=1 pnpm exec vitest run tests/host.test.ts -t 'captures transcript-v1'
pnpm exec biome format --write tests/fixtures/transcript-v1/streams.json
```

Large-result and backpressure workloads run in `tests/host.test.ts` rather than storing their
large intermediate frames here. To print the local draft-encoding measurements (SSE bytes and
separate encoding/context-read timings):

```sh
KEY_MEASURE_TRANSCRIPT=1 pnpm exec vitest run tests/host.test.ts -t 'draft patch bytes'
```
