# fleet-live

A live fleet-status plugin for [OpenCode](https://opencode.ai). It gives the agent a real-time view of which sessions are running and which models are resident on each configured host, across a multi-machine setup. Ships as one package with five faces: a server plugin, an injectable context block, a terminal UI, a desktop GUI, and an RPC contract shared by all of them.

The core idea: an orchestrator should choose *where* to delegate based on what is actually free right now, not on a stale static config. `fleet-live` samples each host's `/api/ps` and the local session list every couple of seconds and surfaces the result to the model, the terminal, and the desktop.

## Features

- **Live context block** — a `<fleet-live>` block is injected into the agent's system prompt with active agents, per-host resident models, session IDs, and token totals. When the active session's project has unread letters, a short `✉ N new letter(s) from … — use fleet_mail_read` line is appended; the letter text itself is never injected.
- **Token accounting** — aggregate tokens across all sessions with a grand total and a per-project breakdown (project names derived from each session's `location.directory`). Labels match the engine's semantics: `new` = non-cached input, `visible` = output excluding reasoning, `reasoning` = reasoning, `cache-read` = prompt-cache reads (reused prefix, not new consumption).
- **`fleet_status`** — on-demand snapshot of agents in session and resident models per server.
- **`agent_config`** — resolved model, quantization and context limit for one agent (or all).
- **`fleet_prefer`** — declare an advisory server↔project affinity with a TTL; never blocks delegation.
- **`fleet_interrupt`** — interrupt a stuck or superseded run by session ID or agent name. Restricted to sessions descended from the caller, so an agent can never kill work started by someone else.
- **Desktop GUI** (Psychoscript, `gui/plugin.toml` + `gui/init.js`) — a floating `FLEET` pill with server dots, a pending-mail count and tokens; a side panel with servers, mail, comms, tokens and preferences; a letter dialog; a composer pill and a `/fleet` command.
- **Terminal UI** — a footer indicator, a `fleet-status` slash command, and a panel with token totals.
- **RPC** — a shared `Fleet` contract (`snapshot`, `agentConfig`, `setServer`, `mailAuto`, `mailDeliver`, `commsChannel`, `updated` event) consumed by both UIs.
- **Inter-project mail** — agents exchange letters with `fleet_mail_send` / `fleet_mail_read` / `fleet_mail_clear`. Sender is inferred from the calling session's project (id + name); the recipient is either a project (id or name) or one specific session of a project (`toSession`, full or last 6 chars). By default letters stay pending and the recipient calls `fleet_mail_read`; opening them in the GUI is passive. Max 8000 characters per letter; history stays in plugin storage.
- **Opt-in auto delivery** — with `fleet_mail_auto` (or the `auto on/off` button in the panel) a session can receive letters automatically as a **synthetic event** (`session.synthetic`, `delivery: "queue"`) in the already-open session — no new session, no user shuttling between projects. Off by default. Delivery is idempotent per letter/session, marks the letter read only on success, and has a global kill switch (`fleet_mail_auto { global: true, enabled: false }`).
- **Comms** — multi-session rooms, separate from letters. Three fixed channels (`1`, `2`, `3`); each session joins by clicking the lit button in the panel or via `fleet_comms_channel`, and membership is the opt-in to receive messages. `fleet_comms_send { channel, to, body }` targets one member by session id or `omni` for all other members. Messages arrive as synthetic events with a `#channel` tag, are delivered per member, and the context shows `comms: #1[Name, Name] · M unread` only to members.

Preferences are in-memory: they expire on their own and are wiped on restart. Letters persist in plugin storage. Nothing is written to config.

## Install

Add the plugin to your `opencode.json`, pointing `package` at this directory:

```jsonc
{
  "plugins": [
    {
      "package": "fleet-live",
      "options": {
        "hosts": [
          { "label": "<label-a>", "provider": "<provider-a>", "baseUrl": "http://<host-a>:11434" },
          { "label": "<label-b>", "provider": "<provider-b>", "baseUrl": "http://<host-b>:11434" },
          { "label": "<label-c>", "provider": "<provider-c>", "baseUrl": "http://<host-c>:11434" }
        ]
      }
    }
  ]
}
```

Each entry maps an OpenCode provider id to a friendly label and the base URL of its configured server. `labels` and `providers` are entirely yours; the plugin only uses them to group and display data. The list is optional and only needed for custom labels: any provider defined in `opencode.json` whose `baseURL` points at an Ollama endpoint (port `11434`, loopback excluded) is discovered automatically, so a new server appears in the fleet as soon as its provider is configured. OpenCode must already define those providers and their models — the plugin reads model/context limits from the same file.

Restart OpenCode after changing the plugin list or its `options`.

## Tools

| Tool | Purpose |
| --- | --- |
| `fleet_status` | Live agents and resident models per host. |
| `agent_config { agent? }` | Model, quantization and context for an agent; omit `agent` for all. |
| `fleet_agents { filter? }` | Available agents grouped by server/host (catalog loaded at start/restart). |
| `fleet_prefer { server, project?, ttl?, clear? }` | Advisory affinity. TTL accepts `30m`, `6h`, `1d` or seconds; defaults to `6h`, max `7d`. One project per server: locked until TTL expires or the owner clears it with `clear: true` and the same project. |
| `fleet_server { server, enabled? }` | Enable or disable a server. Disabled providers are removed from the picker and delegation to their agents is refused. Persists across restarts. Omit `enabled` to report status. The desktop panel has an `on/off` toggle per server. |
| `fleet_interrupt { sessionID?, agent? }` | Stop a running session by full/6-char ID or agent name. Only descendants of the caller are eligible. |
| `fleet_mail_send { body, to?, toName?, toSession? }` | Send a letter to another project (id or name) or to one specific session of a project (full or last 6 chars). Max 8000 chars. |
| `fleet_mail_read { all? }` | Read letters addressed to the calling agent's project. Default: unread only, marking them read; `all: true` shows the full history. |
| `fleet_mail_clear { id? }` | Delete letters addressed to the calling agent's project. Omit `id` to clear all of them. |
| `fleet_mail_auto { enabled?, global? }` | Turn automatic delivery on/off in the calling session only. `global: true` is a kill switch for all sessions. Omit `enabled` to report. Off by default. |
| `fleet_comms_channel { channel, leave?, close? }` | Join or leave one of the three fixed channels (`1`, `2`, `3`); `close: true` removes every member and clears its messages. No args lists your channels and members. |
| `fleet_comms_send { channel, to, body }` | Send to a member (session id, full or last 6) or `omni` for all other members. Max 8000 chars. |
| `fleet_comms_read { all? }` | Read your channel messages addressed to you or omni; marks delivered. `all: true` shows history. |
| `fleet_watch { server?, cancel? }` | Watch for a server to become free (one-shot). Notifies this session when idle; `server` is a label/provider or `any`. Without args lists your watch. |

`fleet_interrupt` fails closed: if the calling session cannot be identified, or the target was created by another session, it refuses. This prevents an agent from cancelling work it did not start.

`fleet_prefer` fails closed too: a server already claimed by another project cannot be taken over, renewed or cleared by that project. Only the owner can renew it, or remove it with `clear: true` and the same project. An expired claim becomes free again.

`fleet_server` is a hard restriction, not advisory: disabling a provider removes its models and rejects `task` delegation to agents bound to it. It takes effect without an OpenCode restart. It does not unload models from the host and does not interrupt work already in flight — only new allocations are blocked. Other clients of the same host are unaffected. The panel toggle writes the same persistent state as the tool.

## UI

- **Desktop** (Psychoscript GUI in `gui/`) — a floating `FLEET` pill at the bottom-right with one dot per server (info = one model resident, warning = free, danger = offline or more than one model loaded, muted = disabled), the pending-mail count and compact tokens; click it (or run `/fleet`, or the `Fleet` composer pill) to open the side panel. The panel shows servers with per-host switches, each resident model with its context and size (several side by side when a host has more than one loaded), a `metrics on/off` toggle, pending letters as `sender → recipient` (clicking one opens its full text in a dialog, without marking it read), `✉ read N` and `auto on/off` chips for the current session, comms chips `#1 #2 #3` (lit = joined, amber when active, with member names, unread count and a `✕` that closes the channel for everyone), a proportionally stacked token bar with per-project legend, and declared preferences. With metrics on and the panel open, each server row also shows `cpu % · gpu % · mem used/total G · pressure % · ours G · who`, sampled over SSH every 10 s. Sending is done by agents via `fleet_mail_send` or `fleet_comms_send`, not in the GUI.
- **Terminal** — a `LIVE …` footer indicator plus a `fleet-status` slash command and panel.

Both UIs poll the RPC snapshot on an interval (the GUI also refreshes every 3 s) and the TUI also listens to the `updated` event pushed by the server.

## Architecture

```
index.ts          server plugin: host/session sampling, tools, context hook
rpc.ts            Fleet RPC contract (snapshot, agentConfig, setServer, mailAuto, mailDeliver, commsChannel, metrics, updated)
gui/plugin.toml   desktop GUI manifest (Psychoscript, OpenCode >= 2.6)
gui/init.js       desktop GUI: floating pill, side panel, letter dialog, commands
tui.tsx           terminal UI (Solid + @opencode/plugin/tui)
```

The server reads the OpenCode config to resolve per-agent model references (both inline agent definitions and `agent/*.md` frontmatter), matches providers to host labels, and keeps a 2-second polling loop. Token totals are computed from each session's `tokens` field and grouped by `projectID`; project names come from the session's `location.directory`, so no authenticated HTTP call is needed.

## Build

```sh
npm install
npm run check   # typecheck of index.ts and rpc.ts (tui.tsx has pre-existing JSX type errors)
node --check gui/init.js   # syntax check of the Psychoscript GUI
```

The GUI needs no build step: OpenCode loads `gui/plugin.toml` and `gui/init.js` directly.

## Notes

- The plugin reads local OpenCode config and queries each configured host over HTTP; the only writes are to its own plugin storage (preferences, disabled servers, letters and auto toggles). See `WORKFLOW.md` for the safe staging → check → promote process.
- Host reachability is sampled with a short timeout; an unreachable host is shown as `offline` rather than raising.
- Host metrics (memory, CPU, GPU utilization and logged-in users) are read over SSH with `BatchMode` key auth and standard macOS tools (`vm_stat`, `top`, `ioreg`, `who`) — no password, no helper installed on the hosts. Sampling runs only while the panel is open and the toggle is on, every 10 s, reusing one multiplexed SSH connection; the panel renews an activity lease (30 s) every 15 s while its tab is selected and every 10 min while it is only open (returning to the tab samples immediately) and the toggle is persisted in plugin storage. `ours` is the sum of the resident models' `size` from Ollama (`/api/ps`, weights plus the KV cache allotted for the configured context), so it is exact as a total but not splittable between weights and KV. `who` lists only open terminal/console logins, so an SSH user appears there only while their session is alive.
- Requires OpenCode 2.6.1 or compatible (built against `@opencode/plugin` 2.6.1, GUI contract 1.20): the desktop GUI is a Psychoscript plugin (`gui/plugin.toml` + `gui/init.js`), and the old Solid `.cjs` GUI bundle is no longer supported by the host.

## License

MIT
