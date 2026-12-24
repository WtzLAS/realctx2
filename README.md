# realctx2

Context and memory management for agent harnesses, implemented from
[`docs/realctx2-design.md`](docs/realctx2-design.md) (v0.7).

- **Context engine**: lets the main model track its active purpose stack (`intent`) with debounced, nonblocking drift checks (Janus), replaces finished work with a
  first-person memory (Precip), folds stable prefixes and relieves window pressure (Palim), and
  records which delivered memories were used.
- **Long-term memory**: two local scopes (`global` and `project`) stored
  as Loro CRDT documents, with strength decay, forgetting, path-anchored rules, instruction-file
  ingest and background evolution.
- **Three harnesses, one store**: a pi extension (full fidelity: persisted context edits), a
  Claude Code plugin (append-only: consolidation takes effect at Claude Code's own compaction), and
  an Antigravity (`agy`) plugin (memory-only: local CRDT stores, path-anchored rules, pre-edit
  gates, instruction ingest, and memory tools over MCP).

## Requirements

- Node 22.18 or newer, or Bun. Built and tested against pi 1.11, Claude Code 2.1, and Antigravity
  (`agy`) 1.5. (Node 22.5 is enough for `node:sqlite`; running from source without a build needs
  Node's type stripping, which is on by default from 22.18 and behind a flag from 22.6.)
- Git for repository discovery and rename tracking. Outside Git, a working directory is its
  own project (except home and filesystem roots), with filesystem-based path tracking.

## Build and test

```bash
npm install          # builds dist/ and the Claude Code skills through `prepare`
npm run typecheck
npm test             # vitest (test/*.test.ts)
npm run build        # tsc → dist/, then scripts/gen-skills.mjs → realctx2-claude/skills/ & realctx2-agy/skills/
```

`dist/` is not checked in, and nothing needs it: pi loads the extension from `src/index.ts`, and
the launchers in `bin/` (worker, MCP server) run `dist/` when it exists and `src/` otherwise.
The sources use only erasable TypeScript syntax, so Bun and Node run them as they are. `dist/` is
for the package's `main` export and for running on Node versions without type stripping. One
worker test runs the built `bin/realctx2-worker.js` and skips itself when `dist/` is missing.

## Install

**pi.** Install globally, so your local stores are reachable in every project:

```bash
pi install https://github.com/WtzLAS/realctx2      # or git:github.com/WtzLAS/realctx2@<ref>
pi install /path/to/realctx2                      # a local checkout
pi -e https://github.com/WtzLAS/realctx2          # one run, without installing
```

pi clones the repository and installs its runtime dependencies (`loro-crdt`, `picomatch`); no
build step runs. `pi update --extensions` pulls new commits.

**Claude Code.** This repository is a plugin marketplace:

```bash
claude plugin install realctx2 --marketplace WtzLAS/realctx2
```

The plugin directory is `realctx2-claude/` inside this package. It runs the package next to it
(from `dist/` or `src/`), the one `REALCTX2_PACKAGE` names, or one in the global `node_modules`.
A marketplace install copies only the plugin directory, so on the first session the plugin
installs the package of its own version into its data directory (the GitHub tarball of the tag
`v<version>`, else of `main` at that version). A release therefore needs its `v<version>` tag, or
`main` at that version. A pi git install works too: point `--plugin-dir` at its
`realctx2-claude/`.

```bash
claude --plugin-dir /path/to/realctx2/realctx2-claude
```

On the first session realctx2 turns off Claude Code's auto memory in `~/.claude/settings.json`
(config `claudeCode.disableAutoMemory`, default on) and says so. `/realctx2:uninstall` restores
it.

**Antigravity (`agy`).** Install directly from GitHub or a local checkout:

```bash
agy plugin install https://github.com/WtzLAS/realctx2
agy plugin install /path/to/realctx2                  # a local checkout
agy plugin install /path/to/realctx2/realctx2-agy     # subfolder-only plugin bundle
```

Or register it in `.agents/plugins.json` (or `~/.gemini/config/plugins.json`). The repository
root ships `.antigravity-plugin/plugin.json`, `mcp_config.json`, `hooks.json`, and `skills/`; on
a GitHub install without `node_modules/`, the MCP launcher automatically stages the package and
installs its runtime dependencies (`loro-crdt`, `picomatch`) into `PLUGIN_DATA` on first run.
Antigravity manages its own context window, so the Antigravity plugin runs in memory-only mode:
it exposes the five memory tools (`search`, `recall`, `inspect`, `remember`, `forget`) over MCP,
injects session guidance and path-anchored rules via Antigravity lifecycle hooks, enforces the
pre-edit gate, and shares the exact same Loro stores with `pi` and Claude Code. Memory commands
are available through the bundled `realctx2` skill (`/realctx2 <command>`).

## Configuration

The global file is `~/.pi/agent/realctx2/config.json` (`REALCTX2_HOME` moves the directory). A
trusted project may tighten a short allow-list of keys in `projects/<key>/config.json` under that directory.
Every key and default is in [`src/core/config.ts`](src/core/config.ts) and §9.4 of the design.

realctx2 uses three outside resources. Each one is optional:

| Resource | Config | Without it |
|---|---|---|
| Decision model (SystemOne or OpenAI Decisions format) | `providers.decision` | The aux model emulates decisions, with stricter thresholds. See the note on emulation below. |
| Embedding models (OpenAI Embeddings format; dense, per-token, or both) | `providers.embedding.dense`, `.late` | BM25 and lexical overlap only |
| Aux model | the harness's own model access: the session model in pi, `claude -p` in Claude Code, `agy -p` in Antigravity | No consolidation, harvest or ingest; pressure control falls back to the harness's compaction |

```json
{
  "providers": {
    "decision": { "format": "systemone", "url": "https://api.typesafe.ai/v1/systemone", "model": "jev-latest", "apiKeyEnv": "TYPESAFE_API_KEY" },
    "embedding": {
      "dense": { "url": "https://api.openai.com/v1/embeddings", "model": "text-embedding-3-small", "dimensions": 1024, "apiKeyEnv": "OPENAI_API_KEY" }
    },
    "aux": { "pi": { "model": "anthropic/claude-haiku-4-5" }, "claudeCode": { "model": "haiku" } }
  }
}
```

## What the agent and the user get

- **Agent tools** (§8.1): `search`, `recall`, `inspect`, `remember`, `forget`, `intent`. In Claude Code
  they are `mcp__plugin_realctx2_realctx2__<tool>`.
- **Commands** (§10): `/realctx2 <command>` in pi, `/realctx2:<command>` in Claude Code. Run
  `/realctx2` (pi) or `/realctx2:realctx2` (Claude Code) for the list. `status` and `doctor` are
  the places to start.
- **Stores**: `~/.pi/agent/realctx2/global/` and `~/.pi/agent/realctx2/projects/<key>/`.
  Nothing is published to Git. A local store doesn't mean offline operation: the configured
  harness and model providers may receive relevant memory text.

### Working across projects

A trusted session can search memory from all known local projects. Each root has its own
path registry and rules. Results from other projects name their root. The agent can:

- `search({query: "release signing", in: ["memory"]})` across roots, or add
  `project_root: "."` (current project) or an absolute project root to narrow the search.
  Turn search stays in the current project. `recall` and `inspect` also accept `project_root`
  to disambiguate a memory ID.
- `remember({text: "Run schema checks", paths: ["/work/api/db/schema.ts"]})` to route
  a write by file path. A single write cannot span two roots. Use `project_root` for
  an explicit destination, including notes without anchors.
- `remember({text: "Combined release checklist …", merge_from: ["m:abcd1234", "m:abcd5678"]})`
  to save a synthesis with evidence from existing memories. This is non-destructive:
  original memories stay in place. Triggers and file anchors are not copied between roots.

Use `/realctx2 status` to list other known roots. The `search`, `inspect` and `remember`
commands accept `--project-root <dir>`; `remember` also accepts `--merge-from m:abcd1234,m:abcd5678`.

Relevant facts may surface when an intent starts. File-specific rules and pre-edit gates
run against the owning root. Background maintenance covers known trusted projects; it does
not scan your disk for repositories. An untrusted session cannot access other roots.

### Upgrading from personal and shared stores

Close older sessions before upgrading so they don’t recreate the old stores. On startup,
realctx2 automatically moves `~/.pi/agents/realctx2` to `~/.pi/agent/realctx2`. If both
exist, it moves only non-conflicting files and whole stores, leaving conflicts in the old
location. Setting `REALCTX2_HOME` or `PI_CODING_AGENT_DIR` skips this move.

The old `share` and `git` commands are retired.

On opening a trusted project, realctx2 adopts its local personal store and imports
`<root>/.pi/realctx2/` into it. The detached worker also visits other known trusted roots.
It backs up legacy files under `backups/legacy/`, verifies the local import on disk, and
then removes only the verified legacy files. The checkout may show **unstaged deletions**;
nothing is automatically staged or committed. A restored copy of the same store is not
imported twice. Unknown files, links, conflicts, corrupt data and unresolved Git LFS
pointers defer cleanup. Run `/realctx2 doctor` in that project, resolve the issue and reopen it.
Backups and Git history may still contain old text even after a local purge.

### Opening intents in order

The agent can open several intents in one call. List them in the order to work on them:

```json
{
  "action": "open",
  "intents": [
    { "label": "Reproduce the login bug", "done": "A regression test fails" },
    { "label": "Fix login", "done": "The regression test passes" },
    { "label": "Verify the release", "done": "The full suite passes" }
  ]
}
```

The first intent starts immediately. Each `{"action":"close"}` finishes the current intent and starts
the next. After the last intent, the stack returns to the enclosing goal, if any.

In pi, the open intents are listed right above the footer: `•` marks an enclosing goal, `→` the current
intent, and `□` one that waits for its turn. `/realctx2 stack` shows them with their conditions.

```text
• Ship the login fix
  → Reproduce the login bug
  □ Fix login
  □ Verify the release
```

Each intent takes one slot in `janus.maxDepth` (default 6). If any intent is invalid, duplicates
another open purpose, or won't fit, nothing is opened.

## Source layout

| Path | Contents |
|---|---|
| `src/core/` | Shared types, configuration, telemetry, project resolution, aux plumbing, and `host.ts`, which wires everything for one session |
| `src/context/` | The context engine: rounds, session state, Janus, Precip and Palim consolidation, the archive, attribution |
| `src/memory/` | The memory graph: writing, retrieval, strength and lifecycle, evolution and policy, path tracking and delivery, instruction ingest, re-verification |
| `src/storage/` | Loro scope documents, the file store (snapshots, updates, compaction, purge, recovery), SQLite indexes and vectors, the turn index |
| `src/providers/` | Decision clients, embedding clients, late-interaction math |
| `src/tools/`, `src/commands/` | The agent tools and the `/realctx2` commands |
| `src/adapters/pi/` | The pi extension (L2) |
| `src/adapters/claude-code/` | The Claude Code engine host: MCP server, hook socket, transcript reader, `claude -p` aux runner |
| `src/adapters/agy/` | The Antigravity (`agy`) memory-only engine host: MCP server, hook adapter, `transcript.jsonl` reader, `agy -p` aux runner |
| `src/worker/` | The model-free worker, started at session end |
| `realctx2-claude/` | The Claude Code plugin: manifest, `.mcp.json`, hooks, generated skills, hook client |
| `realctx2-agy/` | The Antigravity (`agy`) memory-only plugin: `plugin.json`, `mcp_config.json`, `hooks.json`, generated skill, hook & MCP launchers |

## What was checked against the real harnesses

The test suite drives the pi adapter through a real pi SDK session with a scripted model, and
the Claude Code host through its hook and MCP interfaces with a scripted aux runner. Beyond
that, these were run by hand against the installed CLIs, with a small model:

- **pi 1.5.2** (`pi --mode rpc -e dist/index.js`): commands, path memories at prompt time,
  intents kindled and closed through emulated decisions, the session-end worker.
- **Claude Code 2.1.326** (`claude -p --plugin-dir realctx2-claude`): the plugin loads, the MCP
  server connects, hooks answer, the prompt section and path memories arrive as
  `additionalContext`, an intent is kindled through `claude -p` aux calls, and a skill
  (`/realctx2:status`) runs.

Not exercised against a real harness: Precip and Palim replacing context in a long live session,
Claude Code's compaction hand-off, a real decision endpoint, real embedding endpoints, Git LFS,
and Windows.

## Environment variables

| Variable | Effect |
|---|---|
| `REALCTX2_HOME` | Store directory (default `~/.pi/agent/realctx2`) |
| `REALCTX2_DISABLE=1` | The pi extension does nothing |
| `REALCTX2_NO_WORKER=1` | No detached worker at session end |
| `REALCTX2_UNTRUSTED=1` | Claude Code: disable cross-project access, legacy checkout migration and project config |
| `REALCTX2_PACKAGE` | Claude Code: where the realctx2 package is, if the plugin directory was copied elsewhere |
| `REALCTX2_PACKAGE_SOURCE` | Claude Code: the `.tar.gz` (URL or file) that the plugin's first-run install unpacks, instead of the GitHub tarball |
| `REALCTX2_CHILD=1` | Set by realctx2 on processes it starts: hooks do nothing, the MCP server runs in aux mode |
