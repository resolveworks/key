# Key

Key is a minimal, self-hosted harness for coding agents. I built it to tune my
own feedback loop: how I give agents work, steer them, and review what comes
back. The idea is to control both the clients I use and how agents use my
machine, without being tied to another product’s workflow.

Key is experimental and not intended for production use. Expect it to change
substantially.

## How it works

The Linux host runs the agents and stores conversations in SQLite. You can
close a client while work is running and reconnect later. If the host itself
stops, restarting it recovers pending work from the database.

The terminal and the [Android client](https://github.com/resolveworks/key-android)
use the same [host API](src/api.ts). Scripts can use it too, to start work or
watch its progress.

To start a conversation, send `{prompt, cwd}` to `POST /api/conversations`.
Include `model: {provider, modelId}` to choose the model, and optionally
`thinkingLevel` to choose one of that model’s `thinkingLevels` from
`GET /api/models`. An explicit level requires a model and is rejected if the
model doesn’t support it. If you omit the level, the host uses its startup
default, clamped to what the selected model supports. The response is
`201 Created` with `{conversation, model, thinkingLevel}` and a `Location`
header for the transcript. The resolved configuration applies from the first
model request without changing any host defaults.

The conversation summary stream (`GET /api/conversations`) reports `streaming`
for running work and `attention` for top-level results awaiting acknowledgment.
Answers and unexpected failures need attention. Opening a conversation does
not acknowledge its result. Replying with `POST /api/conversations/:id/messages`
acknowledges the previous result and starts the next run in one atomic commit.
A bodyless `POST /api/conversations/:id/ack` acknowledges results, including the
pending result of a running conversation, without starting or stopping a run.
`POST /api/conversations/:id/abort` stops the current run without creating
attention or undoing an acknowledgment.

Put instructions in `.key/propose.md` in a conversation's exact working
directory to keep that project active. Whenever there is neither work in
progress nor a top-level result awaiting acknowledgment there, Key starts
a new top-level conversation with those instructions. Proposals are ordinary
conversations. Aborting the only active proposal starts another if nothing
needs attention. Remove the file to stop new proposals; this doesn't cancel
existing work.

Key checks all known working directories at startup and the affected
directories when tasks finish or results are acknowledged. It doesn't watch
the filesystem: adding the file to an idle project takes effect at the next
check.

For an existing conversation, send `{model: {provider, modelId}, level}` to
`POST /api/conversations/:id/thinking`. The host rejects unsupported levels
or a model that is no longer active. The change applies from the next model
request. Switching models uses the conversation role’s thinking default for
the new model.

Key reads `$XDG_CONFIG_HOME/key/AGENTS.md` (normally `~/.config/key/AGENTS.md`)
for every agent, including subagents. Project instructions follow, from the
filesystem root down to the working directory. Edits take effect on the next
model request.

Each conversation runs in a bubblewrap sandbox. The host configuration controls
which extra paths are mounted for agents to use. On Linux, Key hides the host's
`/etc/ssh/ssh_config.d` inside the sandbox: OpenSSH rejects root-owned drop-ins
when host root is unmapped. Put any SSH settings agents need in your user SSH
config and mount it through `sandbox.json`.

The main agent can work directly or hand off a bounded task. A worker commits
changes on its own branch in a Git worktree; a researcher investigates the
project read-only. Both report back to the conversation you started, and you
can open their transcripts from the conversation list.

Agents can [look up past conversations](context/RECALL.md) to recall what was
previously discussed, decided, or tried. When you ask the main agent to
operate Key on your behalf, it can [use the host API](context/HOST.md) like
any other client. For its own subagent work, it uses `delegate`.

## Try it locally

You’ll need Linux, Node.js 22.19 or newer, pnpm, Git, and bubblewrap (`bwrap`).

If you don’t already have a sandbox configuration, create `key/sandbox.json`
under `$XDG_CONFIG_HOME` (normally `~/.config`) with `{"mount": []}`. That
configuration adds no extra mounts to the conversation sandbox.

```sh
pnpm add -g @resolveworks/key
KEY_BIND=127.0.0.1 key host
```

The loopback bind matters: by default the host listens on all interfaces and
does not authenticate clients.

In another terminal, run `key` from the directory you want to work in. Use
`/login` to connect a model provider and `/model` to choose a model, then give
the agent a task. Use `/thinking` to choose a level before sending the first
prompt, or to change it in an open transcript. Use `/thinking-defaults` for the
startup defaults for main, worker, and researcher conversations. If you
reconnect, use `/list` to reopen the conversation.

Use Ctrl+Y and Ctrl+O to cycle forward and backward through conversations
awaiting acknowledgment, in list order. Running work alone doesn't put a
conversation in the ring. A running conversation shows `●`; a finished result
waiting for acknowledgment shows `!` in the list. The open transcript's footer
reads `in ring — 5 total` if this conversation is one of the five, or `5 in ring`
if it isn't. Reply to take the conversation out of the ring until the next result,
or use `/ack` to dismiss the result without replying. Use `/ack` while streaming
to keep the pending answer out of the ring. Later messages still need attention
when answered. Press Esc at an empty prompt to stop a running conversation.

Use `/new` from a transcript to return to the composer. The client keeps its
unsent draft in memory while you switch views, but not across restarts.

`/scoped-models` sets the ordered shortlists for cycling, independently of
startup defaults. Only available models appear in pickers and shortlists.
Key remembers your choices when a provider is disconnected and restores them
when it becomes available again. It doesn't pick a replacement default or
change an existing conversation's model.

## License

[AGPL-3.0-only](LICENSE)
