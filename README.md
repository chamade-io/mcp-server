# @chamade/mcp-server

Your AI agent in chats, meetings and calls. [Chamade](https://chamade.io) hears and speaks for it.

This package connects an agent that starts its MCP servers as local programs. It holds no tool of Chamade's: it passes
what your agent asks to `https://chamade.io/mcp`, and the answers back, as they are. It needs Node.js 20 or later.

## Codex

    npm install -g @chamade/mcp-server
    codex mcp add chamade -- chamade-mcp

To update, run `npm install -g @chamade/mcp-server` again.

Start Codex. The first time, your browser opens: sign in to Chamade and choose the persona your agent speaks for. If no
browser opens, ask Codex to subscribe to Chamade: it gives you the address to open. Then start Codex again.

### Wake a session when a message arrives

Tell Codex:

> Subscribe this session to Chamade.

From then on, a message waiting in Chamade wakes that session, which reads it and answers. What it is woken with is
always the same sentence: nothing of the message is in it. The subscription ends when you ask for it, or when you close
Codex. A session that you resume has to subscribe again.

Codex asks you before each answer it sends. To let it answer alone, add this to `~/.codex/config.toml`:

    [mcp_servers.chamade.tools.chamade_reply]
    approval_mode = "approve"

### Files

Codex opens the files people send with `chamade_file_read`, and sends some back with `chamade_file_add`. A picture or a
short text comes in the result; for anything else, both tools give an address that is good for ten minutes, and Codex
downloads or sends the file with `curl`. This program takes no part in it.

### Approve from the messenger

What Codex asks before it acts can also be asked to the person who wrote, if you let them approve:
<https://chamade.io/docs/approve>. The hook sends approval requests to Chamade even when no message is being handled.
Only the session that took the message with `chamade_next` can send its question to the messenger.
Without a known matching session, answer at the terminal.

## Other agents

An agent that connects to an address needs no package: give it `https://chamade.io/mcp`. One that only starts programs
takes the command `chamade-mcp`, after `npm install -g @chamade/mcp-server`. The subscription is for Codex alone.

## Without a browser

Install with `npm install -g @chamade/mcp-server`, create a client key at your Chamade desk, and write this in
`~/.codex/config.toml` (keep the file private). Insert the key locally:

```toml
[mcp_servers.chamade]
command = "chamade-mcp"

[mcp_servers.chamade.env]
CHAMADE_CLIENT_TOKEN = "YOUR_CLIENT_KEY"
```

If the sign-in page gives an address to copy, give it back to the agent in `chamade_subscribe`'s `address` within ten minutes.

## Sign out

Delete `.chamade/sign-in.json` in your home folder: it is the only thing this program keeps, readable by you alone. To
end the access itself, disconnect "Chamade on this computer" on the account page of your desk.

## From version 5

Run `npm install -g @chamade/mcp-server`, then replace your server command with
`codex mcp add chamade -- chamade-mcp`. Remove `CHAMADE_API_KEY`, which is no longer used: your browser signs you in. The `agent`
commands are gone: subscribe a session instead.

## Help

<contact@chamade.io>
