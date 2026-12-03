# Key

Key is my personal harness for coding agents: a durable host and a terminal
client for starting, steering, and observing work. It is a serious playground,
built to evolve with me as I learn how I want to direct agents.

## Working with subagents

The agent you talk to stays with the task. It can do the work itself or use
`delegate` for independent assignments in parallel. The `role` determines what
the subagent can do: a `worker` commits changes on a branch in its own git worktree;
a `researcher` investigates read-only in the parent checkout. Each returns a report
as a tool result in the conversation where you asked. The agent can inspect a
worker’s branch, integrate changes, and answer you there.

Open the conversation list to see each subagent’s transcript under its parent.
Stopping the parent also stops its active subagents.

## Models

Main and Subagent each have a default model and an ordered shortlist. Workers
and researchers share the Subagent settings. A default need not belong to the shortlist.

- `/scoped-models`: Tab / Shift+Tab between Main and Subagent; toggle and reorder
  shortlist members, then Ctrl+S saves that list. Ctrl+P toggles a provider,
  Ctrl+A enables all models, and Ctrl+X clears the list. Esc discards unsaved edits.
- `/model`: choose from all available models. Enter changes only the active
  context, or selects the model for the fresh composer’s next conversation.
  Tab / Shift+Tab between Main and Subagent; Ctrl+S saves that startup default
  without changing the active model or any shortlist. The picker opens on the
  tab for the active context; Esc closes it.
- Ctrl+P / Ctrl+Shift+P: cycle the active context’s shortlist. From a model
  outside the list, cycling enters at the first or last member. An empty list
  cannot be cycled; it does not mean all models.

Shortlist edits apply to cycling immediately, including existing conversations,
without changing their selected model. A conversation’s model survives host
restarts and forks. Defaults only apply when starting without an explicit model;
missing defaults and unavailable choices fail rather than choosing an alternative.

`delegate` accepts an optional canonical `provider/model-id` from the shared
Subagent shortlist, or uses the Subagent default when omitted. `/thinking` still
sets startup thinking levels independently for main, worker, and researcher.
Model switches reapply the role’s setting, clamped to the selected model’s
capabilities. The footer shows the selected model and its
effective thinking level before the first message as well as during a conversation.

## Host and clients

The host owns durable sessions and the work running through them. Clients are
ways into that host, not owners of the work themselves. The terminal is the
client I use now; the same architecture leaves room for mobile and automated
clients, including clients that propose new work.

`GET /api/conversations/:id` streams a bounded transcript window as named SSE events:

- `snapshot`: `{ view, stats, contextTokens }`. Replaces the replica. Every connection starts
  with one; a slow reader can receive another if Durable's backlog overflows.
- `delta`: `{ ops, stats?, contextTokens? }`. Apply all view operations in order before publishing
  the frame. Omitted metadata is unchanged; present `stats` replaces it wholesale.

The operations are plain Chord tuples with inline paths relative to `view`. Path segments are
literal object keys or numeric array indices. There are no path IDs or abbreviated tuples.

| Tuple                              | Effect                                                        |
| ---------------------------------- | ------------------------------------------------------------- |
| `["s", path, value]`               | Set a value                                                   |
| `["d", path]`                      | Delete a member or remove an array item                       |
| `["a", path, text]`                | Append text to a string                                       |
| `["t", path, count]`               | Drop `count` UTF-16 code units from the start of a string     |
| `["p", path, index, count, items]` | Splice an array: remove `count` and insert `items` at `index` |
| `["m", path, permutation]`         | Reorder an array: new item `i` is old item `permutation[i]`   |

A delta applies only to its connection's replica. There is no SSE replay; reconnect for a fresh
snapshot and use `/api/conversations/:id/entries` for missing settled history. See the
[wire schema](src/transcript-wire.ts) and [host captures](tests/fixtures/transcript-v1/).

The implementation will keep changing. The direction is a harness that remains
mine to optimize and direct.

## Usage

Key needs Node 22.19+, pnpm, and bubblewrap.

```sh
pnpm add -g @resolveworks/key
key host     # own the session and serve the graph
key          # connect the client from another terminal
```

The fresh composer starts in the client's launch directory. Use `/new <path>` to choose another
directory. Relative paths start from the composer's directory or, when leaving a conversation,
its root project's directory. `~` means the host's home. The host checks the directory when
you submit the first prompt.

Key keeps configuration in `$XDG_CONFIG_HOME/key` and data in `$XDG_DATA_HOME/key`, following the
XDG base directory spec:

| Variable          | Default                      | What it moves                                                       |
| ----------------- | ---------------------------- | ------------------------------------------------------------------- |
| `XDG_CONFIG_HOME` | `~/.config`                  | `key/auth.json` and `key/sandbox.json`                              |
| `XDG_DATA_HOME`   | `~/.local/share`             | `key/session.sqlite` and `key/worktrees/`                           |
| `KEY_PORT`        | `7317`                       | the host's port; the client follows unless `KEY_HOST` names another |
| `KEY_BIND`        | `0.0.0.0`                    | the interface the host listens on, every one by default             |
| `KEY_HOST`        | `http://127.0.0.1:$KEY_PORT` | the client's host                                                   |

### Recall

Every conversation's system prompt says where to look when the user asks what was discussed,
decided, or tried before, and names the bundled guide's absolute path. The model reads
`recall/RECALL.md` only when the question needs it, then queries the session store directly: the
guide names the SQLite tables, columns, record shapes, and fork-chain semantics, with copyable
`sqlite3` and `jq` queries.

Key mounts the bundled `recall/` directory read-only at the absolute path in the prompt. It also
mounts its data directory read-only at `$XDG_DATA_HOME/key`, so those queries read the session
store while the host writes it: SQLite's WAL serves a reader beside the writer. That mount is for
reading — replies and edits still go through the host.

A conversation's sandbox inherits key's environment. Each conversation has its own `/tmp` for the
lifetime of the host. The runtime and home directories are masked, so paths needed there must be
mounted in `sandbox.json`. Workers write their assigned checkout; researchers read theirs.

### Host as a systemd user service

```ini
[Unit]
Description=Key host

[Service]
ExecStart=%h/.local/share/pnpm/bin/key host
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
systemctl --user enable --now key
```

## Development

From a checkout:

```sh
pnpm install
pnpm host
```

In another terminal, connect the client:

```sh
pnpm client
```

`pnpm build` compiles the published artifact into `dist/`; `pnpm host` and `pnpm client` run the
source directly.

```sh
pnpm check
pnpm test
```

Behavior tests live under `tests/`. Git hooks live in `.githooks`:

```sh
git config core.hooksPath .githooks
```
