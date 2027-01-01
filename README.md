# Aidelix skills

Public skills for [Aidelix](https://aidelix.com), the ticket tracker built
for AI coding agents, and plugins that connect Codex and Claude Code to it.

## Connect without a key

For local Codex, run:

```sh
codex mcp add aidelix --url https://api.aidelix.com/v1/mcp
```

Complete browser sign-in. If it does not start, run `codex mcp login aidelix`.
Start a new session and ask it to list your Aidelix projects.

For Claude Code Cloud, add the URL at
[Claude connectors](https://claude.ai/customize/connectors), connect it, and
start a new cloud session. Account policy can restrict connectors.

For hosted Codex tools, use the [hosted plugin guide](docs/hosted-plugin.md).
Local configuration does not transfer to hosted tasks.

## Install the Codex plugin

The Codex package supplies remote MCP and the five skills below. It uses
browser sign-in and needs no local Node bridge or manual key.

After the AIT-246 package reaches the marketplace branch, run:

```sh
codex plugin marketplace add aidelix/skills
codex plugin add aidelix@aidelix-skills
```

For a checkout before merge, replace `aidelix/skills` with its absolute path.
Connect the plugin account when prompted. Start a new session and ask it to
list your Aidelix projects. If you already added a direct server, use one
connection to avoid duplicate tools.

The marketplace is `.agents/plugins/marketplace.json`. The Codex manifest
selects remote HTTP explicitly. The Claude manifest still uses `.mcp.json`
and the existing bridge. Both manifests use the same skill files.

## Install in Claude Code

```
/plugin marketplace add aidelix/skills
/plugin install aidelix@aidelix-skills
```

Then ask Claude: "Connect me to Aidelix." The `aidelix-connect` skill walks
you through the rest.

The plugin adds the Aidelix MCP server and these skills:

| Skill | What it does |
|---|---|
| `aidelix` | Ticket work: read the ticket, claim it, put the key in the branch and commits, record each phase. |
| `aidelix-connect` | Connects the agent: issue an agent key, store it outside the repository, add the server, prove it with `list_projects`. Uses sign-in through the browser when the server offers it. |
| `design-check` | Proof: walks an agent through a design check when its session owes the `design_check` phase, and keeps a check in step with later changes. Adapted from pstack (MIT). |
| `aidelix-orchestrator` | Watches and runs a set of tickets by release, label, epic or status: a queue in order, one worker per ticket, and a report of what needs a person. |
| `aidelix-file-tickets` | Writes tickets another agent can pick up cold: type, description, acceptance criteria, labels, release, epic, and steps for work only a person can do. |

The Claude bridge needs Node.js 18 or later on the `PATH` (22.21 or later behind
an HTTP proxy), and an agent key in
`AIDELIX_API_KEY`. Set `AIDELIX_URL` for an instance other than
`https://api.aidelix.com`.

## Hear answers without polling (research preview)

The plugin's server is also a Claude Code
[channel](https://code.claude.com/docs/en/channels). Once the agent claims
a ticket, asks a question on one or writes a human ticket's steps, the
server waits on those tickets and pushes what happens on them into the
session: a question answered, a step marked, a status change, a comment. The
agent reads the ticket then, instead of every few minutes.

Channels are a research preview, and this one is not on Anthropic's
allowlist yet, so start Claude Code with it by name:

```
claude --dangerously-load-development-channels plugin:aidelix@aidelix-skills
```

It works in the terminal and in Remote Control, not in cloud sessions.
There, the agent runs `aidelix watch` in the background, or calls
`list_ticket_events` with `wait`. Set `AIDELIX_CHANNEL=0` to turn the
waiting off.

The plugin also has a Claude Code Stop hook (`hooks/hooks.json`,
`stop-hook.mjs`). When the agent tries to stop while a ticket it claimed in
the session has a review waiting on it (an open finding nobody answered, a
thread waiting on the author, or a Request changes that stands), the hook
keeps the session going and hands the agent the list, so it answers the
findings without anyone pressing Send. It blocks up to five times for
identical work, or once when only a Request changes verdict remains. The
count resets when the list changes or clears. An unreachable server lets
the session stop. It works in cloud
sessions too. Set `AIDELIX_STOP_HOOK=0` to turn it off.

After the session stops, the same hook keeps watching in the background
(`stop-hook.mjs --watch`, a Claude Code `asyncRewake` hook). While a ticket
the session claimed is in review, it waits on Aidelix for an approval or for
an act that needs the agent (a Request changes, a finding or thread sent, a
rejection, a question asked or answered, CI failing, a merge, or a findings
run or build that left findings or changes for the agent to work), and then
wakes the session with the event, so the agent merges or answers without
anyone starting it again. A session's first watch looks an hour back, so an
approval between the move to in review and the stop is not lost, and later
watches go on from where the last one stopped. It watches for 8 hours after
each stop; set `AIDELIX_STOP_HOOK_WATCH_HOURS`
to change that, or to `0` to turn the watch off. Outside Claude Code,
`aidelix watch <ticket> --until approved,needs-me` waits for the same events.

On each stop, the plugin also reports what the session used
(`usage-report.mjs`, AIT-1071). It reads the session's transcript and its
subagents' logs on your machine and, for each work session the agent
opened with `claim_ticket`, sends Aidelix only numbers: per model, the
input, output, cache-read and cache-write token counts of the turns after
the claim. Never a prompt, a reply, code, a file path or the transcript.
Aidelix prices them for estimates and never bills them. Claude Code waits
for the report before stopping, including in scripted runs. Each request
times out after five seconds, and the hook has a ten-second limit. Set
`AIDELIX_REPORT_USAGE=0` to turn it off.

## Other agents

Each skill is a folder with a `SKILL.md` in `plugins/aidelix/skills/`, in
the [Agent Skills](https://agentskills.io) format. Copy the folders into
your agent's skills directory (for example `.agents/skills/` or
`.claude/skills/`), and connect the MCP server as
`aidelix-connect/SKILL.md` describes.

## Develop

```sh
npm install
npm test             # manifests, skills, the bridge and the Stop hook
npm run check:tools  # the pinned tool list against a live server (needs a key)
```

`scripts/mcp-tools.json` is the list of tools the server serves. The tests
refuse a skill that names a tool outside it, so update it (with
`check:tools`) when the server adds one.

## License

MIT
