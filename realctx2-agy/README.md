# realctx2 for Antigravity (`agy`)

Long-term memory management for Antigravity (`agy` CLI, Antigravity 2.0, and Antigravity IDE),
sharing the exact same three-scope Loro CRDT memory stores (`~/.pi/agent/realctx2/` and
`<repo>/.pi/realctx2/`) as the `pi` extension and Claude Code plugin.

Antigravity manages its own context window, so this plugin runs in **memory-only mode**
(no context engine, intent stack, or turn consolidation).

## What you get

- **Memory tools over MCP**: `search`, `recall`, `inspect`, `remember`, `forget`
- **Session-start memory guidance & project rules** (`SessionStart` hook)
- **Path-mention memory delivery** (`PreInvocation` hook)
- **Pre-edit safety gate** for `immediate`-urgency rules (`PreToolUse` hook)
- **Just-in-time path-anchored rules & write/move tracking** (`PostToolUse` + `PostInvocation` hooks)
- **Memory attribution, turn indexing, and idle maintenance** (`PostInvocation` + `Stop` hooks + session-end worker)
- **Memory commands skill**: `/realctx2` (`status`, `doctor`, `search`, `inspect`, `review`, `remember`, `forget`, `ingest`, `maintain`, `rules`, `paths`, `export`, `share`, `compact`, `reverify`, `calibrate`, `policy`, `pin`, `unpin`, `urgency`, `restore`, `git`)

## Install

### Option 1: Install from GitHub (recommended)

```bash
agy plugin install https://github.com/WtzLAS/realctx2
```

On first run, the MCP launcher stages the installed repository into `PLUGIN_DATA` and installs
the runtime dependencies (`loro-crdt`, `picomatch`) automatically without modifying `PLUGIN_ROOT`.

### Option 2: Install from a local checkout

```bash
agy plugin install /path/to/realctx2
# or subfolder-only:
agy plugin install /path/to/realctx2/realctx2-agy
```

### Option 3: Register in `.agents/plugins.json` (or `~/.gemini/config/plugins.json`)

```json
{
  "entries": [
    {
      "path": "/path/to/realctx2",
      "include_only": ["realctx2-agy"]
    }
  ]
}
```

## Configuration

Uses the shared `~/.pi/agent/realctx2/config.json` (override with `REALCTX2_HOME`).
Configure Antigravity aux sessions under `providers.aux.agy`:

```json
{
  "providers": {
    "aux": {
      "agy": {
        "model": "gemini-2.5-flash",
        "thinking": "medium"
      }
    }
  }
}
```
