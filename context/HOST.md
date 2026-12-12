# Key host

Use the host API when the user asks you to operate Key on their behalf. For your own
subagent work, use `delegate`. Don't start or steer independent work, acknowledge
results, interrupt runs, or change settings on your own initiative.

The terminal and Android clients use this same API. Ask the running host for its
routes, request bodies, and streaming endpoints:

```bash
key="http://127.0.0.1:${KEY_PORT:-7317}"
curl -fsS "$key/"
```

If `KEY_BIND` restricts the host to another address, use that address instead of
loopback. Send JSON with `curl --fail-with-body --json`. SSE streams stay open;
for stored history use [recall](RECALL.md).

- An independent conversation starts with no inherited transcript. Give it a host
  directory (absolute or `~/…`) and a self-contained prompt. Report its ID to the user.
- Check the target ID before messaging another conversation. A message can steer a
  running agent and appears as user input. Identify yourself and your conversation ID
  in the message; distinguish the user's instructions from your own suggestions.
- In a directory with `.key/propose.md`, acknowledging or aborting can leave the project idle
  and start a new proposal. Reading a result does not.
- If a request is interrupted, check what happened before retrying. Repeating a POST
  can duplicate work.
