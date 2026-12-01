# Key

Key is my personal harness for coding agents: a durable host and a terminal
client for starting, steering, and observing work. It is a serious playground,
built to evolve with me as I learn how I want to direct agents.

## The idea

Key organizes work as cascades of fresh contexts. A kickoff forms the task with
the user and can delegate independent implementation to workers or start
researchers to investigate questions. When that run finishes, a fresh successor
takes over, waits for those children to settle, receives their results, and
decides whether to integrate, continue, or answer. The cascade continues for as
long as it keeps starting children.

Information flows forward rather than accumulating in one ever-growing
conversation. A successor starts with the work and findings before it, not a
copy of every transcript.

## Host and clients

The host owns durable sessions and the work running through them. Clients are
ways into that host, not owners of the work themselves. The terminal is the
client I use now; the same architecture leaves room for mobile and automated
clients, including clients that propose new work.

The implementation will keep changing. The direction is a harness that remains
mine to optimize and direct.

## Usage

Key needs Node 22.19+, pnpm, and bubblewrap.

```sh
pnpm add -g @resolveworks/key
key host     # own the session and serve the graph
key          # connect the client from another terminal
```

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
