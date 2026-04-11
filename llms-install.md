# Chamade MCP — install instructions for AI agents

This file tells an AI coding agent (Cline, Cursor, Windsurf, Claude Code, etc.)
how to install and configure the Chamade MCP server in an existing MCP-aware
client.

Chamade is a **hosted HTTP MCP server**. The npm package `@chamade/mcp-server`
is a ~160-line stdio shim around `mcp-remote` that forwards to the hosted
HTTP endpoint, so stdio-only clients behave identically to HTTP-native ones.

## Step 1 — obtain an API key

The user needs a Chamade API key (format `chmd_<random>`). Direct them to
**https://chamade.io**. Chamade is free during early access — sign up,
generate an API key from the dashboard, then connect the platforms the
agent will use (Discord, Teams, Google Meet, Telegram, WhatsApp, SIP,
Nextcloud Talk, Zoom, or Slack).

Once they have the key, ask them to paste it to you. It starts with `chmd_`.

## Step 2 — choose the transport

**Option A — native Streamable HTTP (preferred)**

If the MCP client supports the Streamable HTTP transport (Claude Code,
Cursor, Windsurf, Cline's HTTP connector, Claude Desktop recent builds),
configure it directly against the hosted endpoint. This is the cheapest
path — zero local processes, zero npm.

Config snippet (JSON format used by most MCP clients):

```json
{
  "mcpServers": {
    "chamade": {
      "type": "http",
      "url": "https://mcp.chamade.io/mcp/",
      "headers": {
        "Authorization": "Bearer chmd_REPLACE_WITH_USER_KEY"
      }
    }
  }
}
```

**Option B — stdio shim via npm**

If the client only supports stdio MCP servers (older Claude Desktop, older
Cline versions), use the npm package:

```json
{
  "mcpServers": {
    "chamade": {
      "command": "npx",
      "args": ["-y", "@chamade/mcp-server@latest"],
      "env": {
        "CHAMADE_API_KEY": "chmd_REPLACE_WITH_USER_KEY"
      }
    }
  }
}
```

Under the hood the shim spawns `mcp-remote` which connects back to
`https://mcp.chamade.io/mcp/` — same tools, same push events, same
authentication. No separate maintenance.

## Step 3 — verify

After adding the config, the client should discover 13 tools:

```
chamade_call_join          chamade_call_accept    chamade_call_refuse
chamade_call_say (beta)    chamade_call_chat      chamade_call_typing
chamade_call_status        chamade_call_leave     chamade_call_list
chamade_dm_chat            chamade_dm_typing      chamade_inbox
chamade_account
```

Plus one resource: `chamade://calls/{call_id}/transcript` (live call
transcript delta-read).

Call `chamade_account` first — it's the cold-start bootstrap that
returns the user's plan, connected platforms, and the identity map
(agent handle + operator handle per platform).

## Step 4 — read the tool descriptions

Each tool carries a detailed `description` field with usage conventions
(DM sync-reply window on incoming `dm_chat` events, 60-second timeout,
WhatsApp 24-hour customer service window, Google Meet Developer Preview
caveat, etc.). The descriptions are the source of truth for how to use
Chamade — don't reinvent workflows from the tool names alone.

## Troubleshooting

- **401 on any call** → the API key is wrong or expired. Ask the user to
  check `https://chamade.io/dashboard/api-keys`.
- **Tool calls return `not_configured`** → the user hasn't connected the
  relevant platform yet. Point them at the platform setup flows on
  `https://chamade.io/dashboard`.
- **`chamade_call_say` returns a "beta gated" error** → hosted TTS is
  beta-gated. For production, use the BYO audio path via the call's
  audio WebSocket (see tool `chamade_call_join` response).
- **Channel events don't arrive in Claude Code** → push events require
  the `--dangerously-load-development-channels server:chamade` launch
  flag while Claude Code's channel API is in dev preview. Other clients
  (Cursor, Windsurf, etc.) don't support it yet and must poll
  `chamade_inbox` with `last_message_cursor`.

## Further reading

- Chamade docs: https://chamade.io/docs/mcp
- Chamade API reference (for bootstrapping agents): https://chamade.io/llms-full.txt
- MCP Registry entry: `io.chamade/server` on
  https://registry.modelcontextprotocol.io
- Smithery entry: `chamade/server` on https://smithery.ai
