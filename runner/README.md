# Relay agent runner

Moves a card into a column like **Ready for Dev**, and Claude Code works on it on your machine, then reports back on the card.

```
Relay (card enters "Ready for Dev")
  → signed webhook → relay-runner (your machine)
  → claude -p "<the card>" in your repo
  → comment with the result + move card to "Review"   (or label "runner-failed")
```

## Setup

1. **Token.** In Relay, open Settings → Tokens and create an *agent* token named e.g. "Runner". Its changes are attributed to it and go through sign-off like any agent's.
2. **Public URL for the runner.** The webhook has to reach your machine, for example with a Cloudflare quick tunnel:
   ```sh
   cloudflared tunnel --url http://127.0.0.1:8788
   ```
   Copy the `https://….trycloudflare.com` URL. For a stable URL, use a named tunnel.
3. **Webhook.** In Relay, open Settings → Webhooks and choose Outbound. Set the URL to the tunnel URL and the trigger columns to `Ready for Dev`. Copy the `whsec_…` secret.
4. **Run it:**
   ```sh
   RELAY_URL=https://relay.<you>.workers.dev \
   RELAY_TOKEN=rly_… \
   RELAY_WEBHOOK_SECRET=whsec_… \
   RUNNER_WORKDIR=~/code/my-repo \
   node runner/relay-runner.mjs
   ```

Then add a "Ready for Dev" column to a board (and a "Review" column) and move a card in.

## Options

| Variable | Default | |
| --- | --- | --- |
| `RUNNER_WORKDIR` | current directory | Where Claude Code runs |
| `RUNNER_WORKDIRS` | | JSON map of board name or id → directory, e.g. `{"Relay":"~/code/relay"}` |
| `CLAUDE_BIN` | `claude` | |
| `CLAUDE_ARGS` | `-p --output-format json --permission-mode acceptEdits` | The card prompt is appended as the last argument. No shell is used. |
| `RUNNER_DONE_COLUMN` | `Review` | Where finished cards go (`""` = don't move) |
| `RUNNER_FAIL_LABEL` | `runner-failed` | Label added on failure |
| `RUNNER_TIMEOUT_MIN` | `30` | Per-card limit |
| `PORT` / `HOST` | `8788` / `127.0.0.1` | |
| `RUNNER_STATE_FILE` | `~/.relay-runner-seen.json` | Processed event ids, so redeliveries never run twice |

**Permissions.** With the default `acceptEdits`, Claude can edit files but won't run shell commands without approval. A headless run can't ask, so those steps fail and the failure is reported on the card. Widen permissions deliberately, e.g. `--allowedTools "Bash(npm test:*)"`. Only use `--dangerously-skip-permissions` in a sandbox.

## Safety

- Every request must carry a valid `X-Relay-Signature`: an HMAC of the timestamp and body using the webhook secret, within ±5 minutes. Anything else gets a 401.
- Jobs run one at a time.
- The card text is passed as a single argument and never interpreted by a shell. Treat card content as instructions to Claude, though: anyone who can write cards on that board can steer the runner. Only point the runner at boards you control.
