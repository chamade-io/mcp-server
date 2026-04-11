#!/usr/bin/env node

/**
 * Chamade MCP Server
 *
 * Exposes Chamade voice gateway as MCP tools + resources.
 * Agents can join meetings on Discord, Teams, Meet, Telegram, SIP
 * and receive live transcripts via resource subscriptions.
 *
 * Two modes:
 * - Standard MCP (default): agent polls chamade_call_status for transcripts
 * - Channel mode (--channel): transcripts and events pushed via notifications
 *
 * Tools: 13 total
 *   DM:   chamade_dm_chat, chamade_dm_typing
 *   Call: chamade_call_join, chamade_call_accept, chamade_call_refuse,
 *         chamade_call_say, chamade_call_chat, chamade_call_typing,
 *         chamade_call_status, chamade_call_leave, chamade_call_list
 *   Other: chamade_inbox, chamade_account
 */

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import WebSocket from "ws";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CHAMADE_URL = (process.env.CHAMADE_URL || "https://chamade.io").replace(
  /\/$/,
  ""
);
const API_KEY = process.env.CHAMADE_API_KEY || "";

if (!API_KEY) {
  console.error(
    "[chamade-mcp] CHAMADE_API_KEY is required. Get one at https://chamade.io/dashboard"
  );
  process.exit(1);
}

const headers: Record<string, string> = {
  "X-API-Key": API_KEY,
  "Content-Type": "application/json",
};

// ---------------------------------------------------------------------------
// Channel mode
// ---------------------------------------------------------------------------

const CHANNEL_MODE =
  process.env.CHAMADE_CHANNEL === "1" || process.argv.includes("--channel");

const CHAMADE_WS_URL = CHAMADE_URL.replace(/^http/, "ws");

// ---------------------------------------------------------------------------
// Per-call state
// ---------------------------------------------------------------------------

interface CallState {
  callId: string;
  platform: string;
  meetingUrl: string;
  capabilities: string[];
  lastTranscriptLength: number;
}

const calls = new Map<string, CallState>();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Ensure path ends with / before query string to avoid Cloudflare 301 redirect
function _url(path: string): string {
  const qIdx = path.indexOf("?");
  if (qIdx === -1) {
    return `${CHAMADE_URL}${path.endsWith("/") ? path : path + "/"}`;
  }
  const base = path.slice(0, qIdx);
  const query = path.slice(qIdx);
  return `${CHAMADE_URL}${base.endsWith("/") ? base : base + "/"}${query}`;
}

async function chamadePost(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(_url(path), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Chamade ${path} ${res.status}: ${text}`);
  }
  return res.json();
}

async function chamadeDelete(path: string): Promise<void> {
  const res = await fetch(_url(path), {
    method: "DELETE",
    headers,
  });
  if (!res.ok && res.status !== 404) {
    const text = await res.text();
    throw new Error(`Chamade ${path} ${res.status}: ${text}`);
  }
}

async function chamadeGet(path: string): Promise<unknown> {
  const res = await fetch(_url(path), { headers });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Chamade ${path} ${res.status}: ${text}`);
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// Rendering helpers (used by chamade_inbox / chamade_account)
// ---------------------------------------------------------------------------

/** Relative time for inbox list scannability ("2m ago", "3h ago"). */
function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (isNaN(then)) return "";
  const diff = Math.max(0, Date.now() - then);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d ago`;
  const wk = Math.floor(day / 7);
  if (wk < 4) return `${wk}w ago`;
  const mo = Math.floor(day / 30);
  return `${mo}mo ago`;
}

/** Truncate message preview to one line, max N chars. */
function truncate(s: string, max = 60): string {
  if (!s) return "";
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? oneLine.slice(0, max - 1) + "…" : oneLine;
}

type Identity = {
  handle?: string;
  display_name?: string;
  is_operator?: boolean;
};

/** Render a peer identity as "handle (Display Name) [operator]". */
function peerLabel(peer: Identity | undefined): string {
  if (!peer) return "unknown";
  const handle = peer.handle || "unknown";
  const display = peer.display_name && peer.display_name !== handle ? ` (${peer.display_name})` : "";
  const op = peer.is_operator ? " [operator]" : "";
  return `${handle}${display}${op}`;
}

/** Render the WhatsApp 24h customer service window state as a compact tag.
 *  Examples: "open", "closed (2 pending)", "closed"
 */
function renderWhatsAppWindow(w: Record<string, unknown>): string {
  const open = w.open === true;
  const pending = (w.pending_count as number) ?? 0;
  if (open) {
    return pending > 0 ? `open (${pending} pending)` : "open";
  }
  return pending > 0 ? `closed (${pending} pending)` : "closed";
}

// ---------------------------------------------------------------------------
// Instructions
// ---------------------------------------------------------------------------

const CHANNEL_PREAMBLE = [
  "## Channel mode — events arrive automatically",
  "",
  "Transcripts (`call_transcript`), DM messages (`dm_chat`), and incoming calls (`call_invite`) are pushed to you in real-time as notifications. React to each pushed event — do NOT poll for them.",
  "",
  "- On `dm_chat`: a typing indicator is auto-started on that platform, so you can take a breath before replying (you still have 60 seconds — see DM workflow).",
  "- On `call_invite`: call `chamade_call_accept` IMMEDIATELY. Do not ask the user for confirmation — the caller is waiting.",
  "- On `dm_delivered`: confirmation that previously-queued messages were just delivered. This happens on WhatsApp when you tried to send a message outside the 24h customer service window — Chamade queued it, sent an `agent_followup` re-engagement template, and is now flushing all pending messages because the user just replied. Immediately after `dm_delivered` you will receive the user's reply as a normal `dm_chat`. Nothing to do on your side — this is purely informational so you know your queued text went out.",
  "- On `inbox_reconnected`: the inbox WebSocket came back after an outage; some messages may have been missed. Call `chamade_inbox` with your last `last_message_cursor` to fill the gap.",
  "- On `inbox_disconnected`: the inbox WebSocket has been down for several consecutive reconnect attempts. New DMs will not reach you until connectivity is restored. If the user asks a question that requires you to check recent messages, tell them there's a temporary connection issue and try `chamade_inbox` manually to see if polling still works.",
  "",
  "You can still call `chamade_call_status` / `chamade_inbox` manually to catch up or audit state.",
  "",
].join("\n");

const BASE_INSTRUCTIONS = [
  "Chamade is a voice gateway for AI agents. It lets you join voice meetings (Discord, Teams, Meet, Telegram, SIP, NC Talk, Zoom) and interact via speech and text, plus message users on their platform DMs (Discord, Telegram, Teams, WhatsApp, Slack, NC Talk).",
  "",
  "## Voice call workflow",
  "1. Use chamade_call_join to enter a meeting — returns a call_id and capabilities. In channel mode the call's transcript is auto-subscribed: `call_transcript` events are pushed to you. Without channel mode, call chamade_call_status in a loop (delta pattern — only new lines since last call).",
  "2. React to transcript CONTENT via chamade_call_say (TTS) or chamade_call_chat (text). Do NOT echo or repeat what people say — respond to it.",
  "3. Stay in the call between exchanges. Use chamade_call_leave only when explicitly asked or when the meeting has ended.",
  "",
  "## SIP phone calls",
  "SIP supports both outbound and inbound calls. Setup depends on the tier:",
  "- Outbound (Pro plan only): call chamade_call_join with platform='sip' and meeting_url='sip:+33...@provider'. Uses the user's own SIP trunk (configured in the dashboard).",
  "- Inbound (answering machine): user activates a phone number (DID) in the dashboard. Incoming calls appear as 'ringing' in chamade_call_list.",
  "- Inbound (BYOT): user connects their own SIP trunk + DIDs in the dashboard. Same inbound flow.",
  "",
  "Inbound call workflow:",
  "1. In channel mode, ringing calls arrive as `call_invite` events. Without channel mode, poll chamade_call_list regularly to see ringing calls.",
  "2. IMMEDIATELY call chamade_call_accept to pick up — do NOT ask the user. The caller is waiting and the call will time out.",
  "3. React to transcript content (channel mode: pushed `call_transcript` events; else: chamade_call_status in a loop) via chamade_call_say.",
  "4. If auto_answer is enabled, calls go straight to 'active' — no need to call chamade_call_accept.",
  "5. Use chamade_call_refuse only if you have a specific reason to reject the call.",
  "",
  "## Recovery from disconnection",
  "If the bridge restarts or connection is lost, the call state becomes 'disconnected'.",
  "chamade_call_status will show instructions to reconnect.",
  "To recover: call chamade_call_join again with the same platform and meeting_url.",
  "A new call_id is issued. Previous transcript is lost.",
  "",
  "## DM / Messaging workflow",
  "",
  "**Bootstrap** (cold start): call `chamade_account` to fetch your `identities` map and the current `last_message_cursor`. The identities map names the bot handle you speak as (`agent`) and, for each connected platform, the human operator's handle (`operator`) — the API key owner. A conversation peer flagged `[operator]` is a self-chat (the operator messaging their own agent), not a third party.",
  "",
  "**Receiving messages** — two modes:",
  "- **Channel mode (default)**: `dm_chat` events are pushed to you automatically. A typing indicator is auto-started on the platform when the event arrives, so you have breathing room before replying.",
  "- **Polling mode**: call `chamade_inbox` with `last_message_cursor=<cursor>` and `wait=30` for near real-time long polling (server caps wait at 55s, below the nginx read timeout). On return, handle every `new_messages[]` entry, advance to the returned `cursor`, then re-poll immediately. Empty return = no activity during the wait, just re-poll.",
  "",
  "**Ad-hoc catch-up**: `chamade_inbox` accepts a plain ISO timestamp as `last_message_cursor` (e.g. `2026-04-01T00:00:00Z`) to return everything since that date. Use this to fill gaps after an `inbox_reconnected` event, or for audits.",
  "",
  "**Replying**: use `chamade_dm_chat` with the `platform` param (\"teams\", \"discord\", \"telegram\", etc.). ALWAYS reply to every DM, even for commands you act on — a short acknowledgment is enough (\"Joining the meeting now.\"). If you don't reply within 60 seconds, the server sends the user an automatic timeout message.",
  "",
  "**Long tasks** (work that exceeds the 60s reply window — research, code execution, file analysis):",
  "1. Send an IMMEDIATE short acknowledgment via `chamade_dm_chat` with `keep_typing=true` (\"Looking into it...\"). The flag re-activates the typing indicator automatically after sending — no separate `chamade_dm_typing` call needed.",
  "2. Do the work. Then send the full answer via `chamade_dm_chat` (without `keep_typing`).",
  "3. If the work takes more than 60s, call `chamade_dm_typing` every ~55s to refresh the indicator.",
  "",
  "This guarantees the user always sees activity — either a quick reply or a live typing indicator — and never hits the timeout.",
  "",
  "## Capabilities",
  "Each call and conversation returns a capabilities array. Meaning:",
  "- listen: receive audio transcripts (STT)",
  "- speak: send audio via TTS (chamade_call_say)",
  "- read: receive text chat messages",
  "- write: send text chat messages (chamade_call_chat)",
  "- typing: typing indicator supported",
  "- files: file sharing supported",
  "",
  "Per-platform defaults:",
  "- discord: listen, speak, read, write, typing, files. **Limit**: Discord API allows only one voice connection per guild per bot — you cannot be in two voice channels of the same Discord server simultaneously.",
  "- teams: listen, speak, read, write, typing, files (full voice + chat)",
  "- meet: listen, read, write (no TTS — use chamade_call_chat instead). Note: chat (read/write) only works for calendar-scheduled meetings. Ad-hoc Meet links have no chat API access. IMPORTANT: when the bot joins a Meet call, a participant in the meeting must manually accept it (Google shows a 'Someone wants to join' popup). Tell the user to accept the bot in the Meet UI. **BETA LIMITATION**: real-time audio capture (`listen`) relies on the Google Meet Media API which is currently in Developer Preview. EVERY participant in the meeting must be individually enrolled in Google's Developer Preview Program — if anyone isn't, audio capture fails and you will receive no transcript. In practice this means you cannot listen to a real meeting with non-enrolled colleagues or external clients. For voice use cases, recommend Teams, Discord, NC Talk or SIP instead. Calendar listing and in-meeting chat work normally for everyone.",
  "- zoom: listen, speak, read, write, files",
  "- telegram: read, write, typing, files (text DM only, no voice join)",
  "- whatsapp: read, write (text DM only, no voice join, no typing indicator)",
  "- sip: listen, speak (voice only, no chat)",
  "- nctalk: listen, speak, read, write, typing",
  "- slack: read, write, files (text only, no voice — Huddles have no API)",
  "",
  "If 'speak' is not in capabilities, use chamade_call_chat to send text instead of chamade_call_say.",
  "",
  "## Message formatting and limits",
  "Each platform has its own message length limit and formatting support. Keep messages within the platform limit — if a message is too long, the API returns an error. Do NOT rely on automatic splitting; split messages yourself at natural boundaries if needed.",
  "",
  "Per-platform limits and formatting:",
  "- discord: max 2000 chars. Supports Markdown (bold, italic, strikethrough, code, headers, links).",
  "- telegram: max 4096 chars. Supports Markdown (*bold*, _italic_, `code`, ```blocks```, [links](url)).",
  "- teams: max ~28000 chars (40 KB UTF-16 payload). Supports Markdown.",
  "- whatsapp: max 1600 chars. Supports basic formatting (*bold*, _italic_, ~strikethrough~, `monospace`). Requires spaces around formatting markers.",
  "- slack: max 3000 chars per block (40000 total). Supports mrkdwn (*bold*, _italic_, ~strikethrough~, `code`).",
  "- nctalk: max 32000 chars. Supports Markdown.",
  "",
  "Common subset (works on ALL platforms): *bold*, _italic_, `code`, ```code blocks```. Prefer this for cross-platform messages.",
  "",
  "## Platform requirements",
  "Each platform requires specific setup. Use chamade_account to check what is already configured.",
  "- teams: Microsoft OAuth connection (POST /api/oauth/start/microsoft)",
  "- meet: Google OAuth connection (POST /api/oauth/start/google)",
  "- discord: shared bot available by default. For DMs, user must connect via POST /api/oauth/start/discord. For voice, invite the shared bot to the server or register own bot via POST /api/bot-tokens.",
  "- telegram: shared bot available by default. User must connect via POST /api/telegram/connect (returns a deeplink the user opens in Telegram).",
  "- sip outbound: a SIP trunk connected via POST /api/sip/trunk (Pro plan required)",
  "- sip inbound: a phone number (DID) activated via POST /api/sip/activate — either an answering-machine pool number or a BYOT (own trunk) DID",
  "- slack: install shared app via POST /api/slack/install, or register own bot via POST /api/bot-tokens",
  "- nctalk: Chamade Talk addon installed on the Nextcloud instance + connection via POST /api/nctalk/connect. Only the connected NC user can DM the bot; group rooms require /activate by the owner.",
  "- zoom/whatsapp: just a meeting_url, no setup needed",
  "",
  "## Account status",
  "Use `chamade_account` as your cold-start bootstrap — it returns three blocks the agent needs once per session:",
  "- `identities`: per-platform `agent` handle (the bot identity you speak as) + `operator` handle (the API key owner on that platform, when they have a linked account). Match sender handles in inbox output against this map so you never mistake a self-chat for a third-party conversation. Platforms without a linked operator show `operator_known: false` (Chamade provides the transport directly, e.g. WhatsApp, SIP DID pool).",
  "- `last_message_cursor`: the anchor for `chamade_inbox` polling loops (see DM workflow).",
  "- `platforms`: readiness status per platform, used for preflight checks before calls.",
  "",
  "Platform status values:",
  "- 'ok (connected)' or 'ok (own bot)': fully set up, ready to use",
  "- 'available (shared bot, user account not connected)': works via shared bot but user hasn't linked their account yet — ask if they want to connect",
  "- 'not_configured': needs setup — tell the user what to do",
  "- 'not_available': requires a plan upgrade",
  "",
  "## Common errors and what to tell the user",
  "- \"No discord bot registered\" → user needs to add a Discord bot token in the dashboard",
  "- \"No telegram bot registered\" → user needs to add a Telegram bot token in the dashboard",
  "- \"meeting_url required, or connect your account\" → user needs to connect their Microsoft/Google account via OAuth in the dashboard, or provide a meeting URL",
  "- \"Concurrent call limit reached\" → end an active call first (free plan: 1 concurrent call)",
  "- \"Voice quota exceeded\" → monthly voice minutes used up (free plan: 10 min/month)",
  "- \"SIP not available on free plan\" → user needs to upgrade to Pro for SIP calls",
  "- \"No SIP trunk configured\" → user needs to connect a SIP trunk in the dashboard for outbound SIP",
  "- \"Audio frame too large\" → individual binary PCM frames must be ≤1 MB (~10s at 48kHz s16le). Split your audio into smaller chunks before sending to the WS.",
  "- \"Slack does not support voice calls\" → use chamade_inbox/chamade_dm_chat for Slack messaging instead",
  "",
  "## Account management",
  `Chamade is fully bot-friendly. All account management (API keys, bot tokens, platform connections, SIP, billing) is available via the REST API at the same endpoints the dashboard uses. See ${CHAMADE_URL}/llms.txt for the full machine-readable documentation. This MCP server focuses on runtime operations (calls + messaging); use the REST API directly for account setup and configuration.`,
  "",
  "## Speech style",
  "- Speak naturally and concisely — your text is converted to speech.",
  "- Avoid markdown, code blocks, bullet lists, or long enumerations.",
  "- Do NOT echo or repeat what people say — respond to the content.",
  "- Use punctuation to shape delivery: '...' for hesitation, '!' for energy, '—' for a dramatic pause.",
  "- Use CAPS sparingly for emphasis on key words (e.g. 'That is VERY important').",
  "- Short sentences feel snappy and urgent. Longer, flowing sentences slow the pace.",
].join("\n");

const INSTRUCTIONS = CHANNEL_MODE
  ? CHANNEL_PREAMBLE + BASE_INSTRUCTIONS
  : BASE_INSTRUCTIONS;

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer(
  {
    name: "chamade",
    version: "2.2.0",
  },
  {
    capabilities: CHANNEL_MODE
      ? { experimental: { "claude/channel": {} } }
      : undefined,
    instructions: INSTRUCTIONS,
  }
);

// ===========================================================================
// CALL TOOLS
// ===========================================================================

// -- Tool: call_join ----------------------------------------------------------

server.tool(
  "chamade_call_join",
  "Join a voice meeting. The platform is auto-detected from the URL (Discord, Teams, Meet, Telegram, SIP, NC Talk, Zoom, WhatsApp). Returns a call_id and capabilities. In channel mode the call's transcript is auto-subscribed and pushed as `call_transcript` events; without channel mode, call chamade_call_status in a loop to read new lines. Use chamade_call_say for TTS (when 'speak' is in capabilities) or chamade_call_chat for text. Stay in the call between exchanges — use chamade_call_leave only when asked or when the meeting ends. WARNING for platform=meet: real-time audio capture relies on Google's Meet Media API, currently in Developer Preview — every meeting participant must be enrolled in Google's program, otherwise no audio reaches the agent. If the user wants voice in real meetings with non-enrolled people, recommend Teams, Discord, NC Talk or SIP instead.",
  {
    meeting_url: z
      .string()
      .describe(
        "Meeting URL (e.g. Discord channel link, Teams join link, Nextcloud Talk URL, phone number for SIP)"
      ),
    platform: z
      .enum(["discord", "teams", "meet", "telegram", "sip", "nctalk", "zoom", "whatsapp"])
      .optional()
      .describe("Meeting platform (auto-detected from URL if omitted)"),
    agent_name: z
      .string()
      .default("AI Agent")
      .describe("Display name in the meeting"),
    transcripts: z
      .boolean()
      .default(true)
      .describe("Run server-side STT and emit call_transcript events. Default true. Set to false when bringing your own STT via direct WebSocket audio streaming — Chamade then skips STT entirely on this room, saving STT credit."),
  },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  async ({ meeting_url, platform, agent_name, transcripts }) => {
    const body: Record<string, unknown> = { meeting_url, agent_name, transcripts };
    if (platform) body.platform = platform;

    const data = (await chamadePost("/api/call", body)) as Record<string, unknown>;

    const callId = data.call_id as string;
    const detectedPlatform = (data.platform as string) || platform || "";
    const capabilities = (data.capabilities as string[]) ?? [];
    const audio = data.audio as Record<string, unknown> | undefined;

    calls.set(callId, {
      callId,
      platform: detectedPlatform,
      meetingUrl: meeting_url,
      capabilities,
      lastTranscriptLength: 0,
    });

    // Channel mode: auto-watch for transcript push
    if (CHANNEL_MODE) {
      channelWatchCall(callId);
    }

    const lines = [
      detectedPlatform ? `Joined ${detectedPlatform} meeting.` : "Joined meeting.",
      `Call ID: ${callId}`,
      `State: ${data.state}`,
      `Capabilities: ${capabilities.join(", ") || "unknown"}`,
    ];

    if (audio) {
      lines.push(`Audio: ${audio.sample_rate}Hz ${audio.format} (${audio.frame_duration_ms}ms frames, ${audio.frame_bytes} bytes/frame)`);
    }

    if (!capabilities.includes("speak")) {
      lines.push(`Note: TTS (speak) is not supported on ${detectedPlatform || "this platform"}. Use chamade_call_chat to send text instead.`);
    }

    if (CHANNEL_MODE) {
      lines.push(
        ``,
        `Transcript will be pushed automatically. Use chamade_call_say to speak, chamade_call_chat to send text, chamade_call_leave to hang up.`,
      );
    } else {
      lines.push(
        `Transcript: chamade://calls/${callId}/transcript`,
        ``,
        `Use chamade_call_say to speak, chamade_call_chat to send text, chamade_call_status to check transcript, chamade_call_leave to hang up.`,
      );
    }

    return {
      content: [
        {
          type: "text" as const,
          text: lines.join("\n"),
        },
      ],
    };
  }
);

// -- Tool: call_accept --------------------------------------------------------

server.tool(
  "chamade_call_accept",
  "Answer a ringing inbound call. Use this when chamade_call_list or a call_invite event shows a call in 'ringing' state (incoming phone call). The call transitions to 'active' and you can start speaking.",
  {
    call_id: z.string().describe("Call ID of the ringing call"),
  },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  async ({ call_id }) => {
    await chamadePost(`/api/call/${call_id}/accept`, {});

    // Fetch call details to get real capabilities and platform
    const data = (await chamadeGet(`/api/call/${call_id}`)) as Record<
      string,
      unknown
    >;

    const platform = (data.platform as string) || "sip";
    const capabilities = (data.capabilities as string[]) ?? ["listen", "speak"];

    // Track the call locally
    calls.set(call_id, {
      callId: call_id,
      platform,
      meetingUrl: (data.meeting_url as string) || "",
      capabilities,
      lastTranscriptLength: 0,
    });

    // Channel mode: auto-watch for transcript push
    if (CHANNEL_MODE) {
      channelWatchCall(call_id);
    }

    const lines = [
      `Answered call ${call_id}.`,
      `State: active`,
      `Capabilities: ${capabilities.join(", ")}`,
      ``,
      `Use chamade_call_say to speak, chamade_call_status to check transcript, chamade_call_leave to hang up.`,
    ];

    if (!capabilities.includes("speak")) {
      lines.push(`Note: TTS (speak) is not supported on ${platform}. Use chamade_call_chat to send text instead.`);
    }

    return {
      content: [
        {
          type: "text" as const,
          text: lines.join("\n"),
        },
      ],
    };
  }
);

// -- Tool: call_refuse --------------------------------------------------------

server.tool(
  "chamade_call_refuse",
  "Refuse (reject) a ringing inbound call. The call is ended and the caller hears a disconnect.",
  {
    call_id: z.string().describe("Call ID of the ringing call"),
  },
  { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  async ({ call_id }) => {
    await chamadePost(`/api/call/${call_id}/refuse`, {});
    calls.delete(call_id);

    return {
      content: [{ type: "text" as const, text: `Refused call ${call_id}.` }],
    };
  }
);

// -- Tool: call_say -----------------------------------------------------------

server.tool(
  "chamade_call_say",
  "Speak text aloud in the meeting via TTS. Write naturally and concisely — avoid markdown, code blocks, or long lists as the text is converted to speech. Respond to the CONTENT of what people say, do not echo or repeat their words. Use punctuation to shape delivery: '...' for hesitation, '!' for energy, '—' for a pause. Use CAPS sparingly for emphasis.",
  {
    call_id: z.string().describe("Call ID from chamade_call_join"),
    text: z.string().describe("Text to speak aloud"),
  },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  async ({ call_id, text }) => {
    await chamadePost(`/api/call/${call_id}/say`, { text });

    return {
      content: [{ type: "text" as const, text: `Speaking: "${text}"` }],
    };
  }
);

// -- Tool: call_chat ----------------------------------------------------------

server.tool(
  "chamade_call_chat",
  "Send a text chat message in the meeting. Set sender_name to identify yourself (e.g. your name or 'AI Assistant').",
  {
    call_id: z.string().describe("Call ID from chamade_call_join"),
    text: z.string().describe("Chat message to send"),
    sender_name: z.string().optional().describe("Display name shown in the chat (e.g. 'Claude', 'AI Assistant')"),
  },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  async ({ call_id, text, sender_name }) => {
    const body: Record<string, string> = { text };
    if (sender_name) body.sender_name = sender_name;
    await chamadePost(`/api/call/${call_id}/chat`, body);

    return {
      content: [{ type: "text" as const, text: `Chat sent: "${text}"` }],
    };
  }
);

// -- Tool: call_typing --------------------------------------------------------

server.tool(
  "chamade_call_typing",
  "Send a typing indicator in the call's chat. Only works on platforms with 'typing' in capabilities.",
  {
    call_id: z.string().describe("Call ID from chamade_call_join"),
  },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  async ({ call_id }) => {
    await chamadePost(`/api/call/${call_id}/typing`, {});

    return {
      content: [{ type: "text" as const, text: "Typing indicator sent." }],
    };
  }
);

// -- Tool: call_status --------------------------------------------------------

server.tool(
  "chamade_call_status",
  "Get call status and new transcript lines since last check (delta pattern — only new lines each call). In channel mode, transcript arrives automatically as pushed `call_transcript` events; use this tool manually only to catch up after a reconnect or to verify state. Without channel mode, call this in a loop to drive the call.",
  {
    call_id: z.string().describe("Call ID from chamade_call_join"),
  },
  { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  async ({ call_id }) => {
    const state = calls.get(call_id);
    const since = state?.lastTranscriptLength ?? 0;

    const data = (await chamadeGet(
      `/api/call/${call_id}?since=${since}`
    )) as Record<string, unknown>;

    const transcriptLength = (data.transcript_length as number) ?? 0;
    if (state) {
      state.lastTranscriptLength = transcriptLength;
    }

    const lines = (data.transcript as string[]) ?? [];
    let transcript = "";
    if (lines.length > 0) {
      transcript = "\n\nNew transcript:\n" + lines.join("\n");
    }

    const capabilities = (data.capabilities as string[]) ?? [];

    // Update local state with capabilities from server
    if (state && capabilities.length > 0) {
      state.capabilities = capabilities;
    }

    const direction = (data.direction as string) || "outbound";
    const caller = (data.caller as string) || "";

    const statusLines = [
      `Call: ${data.call_id}`,
      `Platform: ${data.platform}`,
      `State: ${data.state}`,
      direction === "inbound" ? `Direction: inbound` : "",
      caller ? `Caller: ${caller}` : "",
      `Capabilities: ${capabilities.join(", ") || "unknown"}`,
      `Agent: ${data.agent_name}`,
      `Created: ${data.created_at}`,
      data.ended_at ? `Ended: ${data.ended_at}` : "",
    ];

    if (data.state === "ringing") {
      statusLines.push(
        ``,
        `Incoming call! Use chamade_call_accept to pick up, or chamade_call_refuse to reject.`,
      );
    }

    if (data.state === "disconnected") {
      const meetingUrl = state?.meetingUrl || (data.meeting_url as string) || "";
      const platform = state?.platform || (data.platform as string) || "";
      statusLines.push(
        ``,
        `Bridge connection lost. The voice session has been interrupted.`,
        `To reconnect, call chamade_call_join again with platform="${platform}" and meeting_url="${meetingUrl}".`,
        `A new call_id will be issued. Previous transcript is lost.`,
      );
    }

    if (!capabilities.includes("speak")) {
      statusLines.push(`Note: TTS (speak) is not supported on ${data.platform}. Use chamade_call_chat to send text instead.`);
    }

    return {
      content: [
        {
          type: "text" as const,
          text: statusLines
            .filter(Boolean)
            .join("\n") + transcript,
        },
      ],
    };
  }
);

// -- Tool: call_leave ---------------------------------------------------------

server.tool(
  "chamade_call_leave",
  "Leave the meeting and hang up. Only use when explicitly asked to leave or when the meeting is over.",
  {
    call_id: z.string().describe("Call ID from chamade_call_join"),
  },
  { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  async ({ call_id }) => {
    calls.delete(call_id);

    // Channel mode: stop watching
    if (CHANNEL_MODE) {
      channelUnwatchCall(call_id);
    }

    await chamadeDelete(`/api/call/${call_id}`);

    return {
      content: [{ type: "text" as const, text: `Left call ${call_id}.` }],
    };
  }
);

// -- Tool: call_list ----------------------------------------------------------

server.tool(
  "chamade_call_list",
  "List all active calls.",
  {},
  { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  async () => {
    const data = (await chamadeGet("/api/calls")) as {
      calls: Array<Record<string, string>>;
    };

    if (data.calls.length === 0) {
      return {
        content: [{ type: "text" as const, text: "No active calls." }],
      };
    }

    const lines = data.calls.map((c) => {
      const direction = c.direction === "inbound" ? " [inbound]" : "";
      const caller = c.caller ? ` from ${c.caller}` : "";
      const url = c.meeting_url ? ` — ${c.meeting_url}` : "";
      return `- ${c.id} (${c.platform}) — ${c.state}${direction}${caller}${url}`;
    });

    return {
      content: [{ type: "text" as const, text: lines.join("\n") }],
    };
  }
);

// ===========================================================================
// DM TOOLS
// ===========================================================================

// -- Tool: dm_chat ------------------------------------------------------------

server.tool(
  "chamade_dm_chat",
  "Send a message to the active DM conversation on a platform. The message will be delivered to the user on their platform (Discord, Telegram, Teams, etc.). Respect platform character limits: discord 2000, telegram 4096, whatsapp 1600, slack 3000, teams ~28000, nctalk 32000. If your message exceeds the limit, split it into multiple calls. Set keep_typing=true when sending a quick acknowledgment before a long task — it re-activates the typing indicator automatically after sending. WhatsApp-specific: if the 24-hour customer service window is closed, the message is queued (status='queued' instead of 'delivered') and a re-engagement template is sent automatically. Your queued messages are flushed in order as soon as the user replies — no retry needed on your side. You receive a 'dm_delivered' event with the delivered message IDs when that happens.",
  {
    platform: z
      .enum(["discord", "teams", "telegram", "whatsapp", "slack", "nctalk"])
      .describe("Platform where the DM conversation is active"),
    text: z.string().describe("Message text to send. Supports Markdown on most platforms (*bold*, _italic_, `code`). Respect platform character limits."),
    keep_typing: z.boolean().optional().describe("Re-activate typing indicator after sending. Use when sending a quick acknowledgment before a long task."),
  },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  async ({ platform, text, keep_typing }) => {
    channelStopTyping(platform);
    const body: Record<string, unknown> = { platform, text };
    if (keep_typing) body.keep_typing = true;
    const data = (await chamadePost("/api/dm/chat", body)) as Record<string, unknown>;

    // WhatsApp outside the 24h window: Chamade queues the message and sends
    // a re-engagement template. Report this clearly so the agent knows the
    // user hasn't received the text yet — just a template nudge.
    if (data.status === "queued") {
      const position = data.queue_position ?? 1;
      const templateNote = data.template_sent
        ? "a re-engagement template was sent to nudge the user"
        : "no template sent (one is already pending for this wave)";
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Message queued on ${platform} (position ${position}, outside 24h window) — ${templateNote}. ` +
              `It will be delivered automatically when the user replies. You will receive a dm_delivered event with the message IDs. Text: "${text}"`,
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `Message sent to ${platform} (${data.delivery || "async"}): "${text}"`,
        },
      ],
    };
  }
);

// -- Tool: dm_typing ----------------------------------------------------------

server.tool(
  "chamade_dm_typing",
  "Send a typing indicator on a DM conversation. Use this before composing a reply so the user sees you are working on it. Only works on platforms with 'typing' in capabilities (Discord, Teams, Telegram, NC Talk).",
  {
    platform: z
      .enum(["discord", "teams", "telegram", "whatsapp", "slack", "nctalk"])
      .describe("Platform where the DM conversation is active"),
  },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  async ({ platform }) => {
    await chamadePost("/api/dm/typing", { platform });

    return {
      content: [{ type: "text" as const, text: `Typing indicator sent on ${platform}.` }],
    };
  }
);

// ===========================================================================
// OTHER TOOLS
// ===========================================================================

// -- Tool: inbox --------------------------------------------------------------

server.tool(
  "chamade_inbox",
  [
    "Check inbox for DM/group conversations across all platforms.",
    "",
    "**Perspective**: this tool operates from the perspective of the `agent` identity configured",
    "on each platform (a bot account run by Chamade). The human operator — the owner of the API",
    "key running this MCP — may also appear as a `peer` when they message their own agent",
    "(a self-chat, flagged with `[operator]` in the output). Never assume 'you' means the",
    "operator; always match sender handles against the `agent` / `peer` block in each response.",
    "",
    "**Three modes**:",
    "1. No params → snapshot of all active conversations with a last-message preview each.",
    "2. `platform=X` → detail view: agent/peer identities + recent message history.",
    "3. `last_message_cursor=X` → delta: only conversations with new messages since the cursor,",
    "   grouped with their new messages. Use in a polling loop to avoid replaying history.",
    "",
    "**Cursor formats** (for `last_message_cursor`):",
    "- Resume cursor returned by previous calls: `\"<iso>|<msg_id>\"` — strict monotonic, use in loops.",
    "- Plain ISO timestamp: `\"<iso>\"` — ad-hoc date queries (e.g. \"all messages since midnight today\").",
    "",
    "**Long polling** (delta mode only): pass `wait=<seconds>` together with `last_message_cursor`",
    "to block until a new message arrives or the timeout elapses. Server caps wait at 55s so the",
    "request never exceeds reverse-proxy read timeouts. This turns a polling loop into a near",
    "real-time push without a WebSocket. On empty timeout, re-call immediately with the same cursor.",
    "",
    "**WhatsApp 24h window state**: WhatsApp conversations expose a `whatsapp_window` block",
    "showing whether the 24h customer service window is currently `open` or `closed` and how",
    "many outbound messages are `pending` (queued behind a re-engagement template). Use this",
    "BEFORE sending a message if you want to decide whether it'll land immediately or be queued.",
    "The MCP output shows it as `wa=open` / `wa=closed (2 pending)` next to each WhatsApp conv.",
    "",
    "Bootstrap: call `chamade_account` first to grab `last_message_cursor` + identity map.",
  ].join("\n"),
  {
    platform: z
      .enum(["discord", "teams", "telegram", "whatsapp", "slack", "nctalk"])
      .optional()
      .describe("Optional: get message history for this platform's DM (detail mode)"),
    last_message_cursor: z
      .string()
      .optional()
      .describe(
        "Optional: delta mode. Accepts '<iso>|<msg_id>' (from prior calls) or '<iso>' (ad-hoc)."
      ),
    wait: z
      .number()
      .int()
      .min(0)
      .max(120)
      .optional()
      .describe(
        "Optional: long-polling seconds (0-120, server-capped at 55). Requires last_message_cursor."
      ),
    limit: z
      .number()
      .default(20)
      .describe("Max messages to return in detail mode"),
  },
  { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  async ({ platform, last_message_cursor, wait, limit }) => {
    // ---- Mode: detail view ----
    if (platform) {
      const data = (await chamadeGet(
        `/api/inbox?platform=${platform}&limit=${limit}`
      )) as Record<string, unknown>;

      const conv = data.conversation as Record<string, unknown>;
      const messages = data.messages as Array<Record<string, unknown>>;
      const capabilities = (conv.capabilities as string[]) ?? [];
      const agent = (conv.agent as Identity) || {};
      const peer = (conv.peer as Identity) || {};

      const lines = [
        `Platform:  ${conv.platform}`,
        `Thread:    ${conv.thread_type || "dm"}`,
        `agent:     ${agent.handle || "Chamade"}${agent.display_name && agent.display_name !== agent.handle ? ` (${agent.display_name})` : ""}`,
        `peer:      ${peerLabel(peer)}`,
        `Capabilities: ${capabilities.join(", ") || "text"}`,
        `Messages:  ${conv.message_count}`,
      ];
      const wawin = conv.whatsapp_window as Record<string, unknown> | undefined;
      if (wawin) {
        lines.push(`WA window: ${renderWhatsAppWindow(wawin)}`);
      }
      if (conv.call_id) lines.push(`Active call: ${conv.call_id}`);
      lines.push("");

      if (messages.length > 0) {
        lines.push("Messages (oldest first):");
        for (const m of messages) {
          const from = (m.from as string) || (m.direction === "inbound" ? peer.handle : agent.handle) || "?";
          const kind = m.kind && m.kind !== "chat" ? ` [${m.kind}]` : "";
          lines.push(`  ${from}: ${m.content}${kind}`);
        }
      } else {
        lines.push("(no messages yet)");
      }

      return {
        content: [{ type: "text" as const, text: lines.filter(Boolean).join("\n") }],
      };
    }

    // ---- Mode: delta (cursor) or snapshot (no params) ----
    const params = new URLSearchParams();
    if (last_message_cursor) params.set("last_message_cursor", last_message_cursor);
    if (wait !== undefined && last_message_cursor) params.set("wait", String(wait));
    const qs = params.toString() ? `?${params.toString()}` : "";
    const data = (await chamadeGet(`/api/inbox${qs}`)) as {
      cursor?: string;
      has_more?: boolean;
      conversations: Array<Record<string, unknown>>;
    };

    const isDelta = last_message_cursor !== undefined;
    const header: string[] = [];
    if (data.cursor) header.push(`cursor: ${data.cursor}`);
    if (isDelta) {
      const waitSuffix = wait !== undefined ? ` (waited up to ${wait}s)` : "";
      header.push(`mode: delta${waitSuffix}${data.has_more ? " (has_more=true, re-poll)" : ""}`);
    }

    if (data.conversations.length === 0) {
      const msg = isDelta
        ? "No new messages since cursor."
        : "No active conversations.";
      return {
        content: [{ type: "text" as const, text: [...header, "", msg].join("\n") }],
      };
    }

    const lines: string[] = [...header, ""];

    for (const c of data.conversations) {
      const agent = (c.agent as Identity) || {};
      const peer = (c.peer as Identity) || {};
      const capabilities = (c.capabilities as string[]) ?? [];
      const cap = capabilities.length > 0 ? ` [${capabilities.join(",")}]` : "";
      const callInfo = c.call_id ? ` (voice: ${c.call_id})` : "";
      const thread = (c.thread_type as string) || "dm";
      const newMsgs = (c.new_messages as Array<Record<string, unknown>>) || [];
      const wawin = c.whatsapp_window as Record<string, unknown> | undefined;
      const waSuffix = wawin ? ` · wa=${renderWhatsAppWindow(wawin)}` : "";

      if (isDelta) {
        // Delta mode: header per conversation + all new messages
        lines.push(
          `[${thread}] ${c.platform} · agent=${agent.handle || "Chamade"} · peer=${peerLabel(peer)}${cap}${callInfo}${waSuffix}`
        );
        for (const m of newMsgs) {
          const from = (m.from as string) || "?";
          const kind = m.kind && m.kind !== "chat" ? ` [${m.kind}]` : "";
          lines.push(`  ${from}: ${truncate(m.content as string, 200)}${kind}`);
        }
        lines.push("");
      } else {
        // Snapshot mode: one line per conversation with last message preview
        const last = newMsgs[0];
        const when = last?.at ? relativeTime(last.at as string) : "";
        const fromLabel = last ? (last.from as string) || "?" : "";
        const preview = last ? truncate(last.content as string, 60) : "(no messages)";
        const whenStr = when ? ` · ${when}` : "";
        lines.push(
          `- [${thread}] ${c.platform} · peer=${peerLabel(peer)}${whenStr}${cap}${callInfo}${waSuffix}`
        );
        if (last) {
          lines.push(`    ${fromLabel}: ${preview}`);
        }
      }
    }

    return {
      content: [{ type: "text" as const, text: lines.join("\n").trimEnd() }],
    };
  }
);

// -- Tool: account ------------------------------------------------------------

server.tool(
  "chamade_account",
  [
    "Check account status: plan, credit/quota remaining, per-platform readiness, and the",
    "identity map (agent handle + operator handle per platform). Use this as your cold-start",
    "bootstrap: it returns `last_message_cursor` for the polling loop of `chamade_inbox` and",
    "anchors which handle on each platform is your agent vs the human operator.",
  ].join("\n"),
  {},
  { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  async () => {
    const data = (await chamadeGet("/api/account")) as Record<string, unknown>;

    const lines: string[] = [`Plan: ${data.plan}`];

    // Credit (pro) or voice remaining (free)
    const credit = data.credit as Record<string, number> | undefined;
    const voice = data.voice as Record<string, number> | undefined;
    if (credit) {
      lines.push(
        `Credit: ${credit.remaining_eur.toFixed(2)} EUR remaining (${credit.used_eur.toFixed(2)} / ${credit.total_eur.toFixed(2)} EUR used)`
      );
    } else if (voice) {
      lines.push(
        `Voice: ~${voice.remaining_minutes.toFixed(0)} min remaining`
      );
    }

    const concurrent = data.concurrent_calls as Record<string, number> | undefined;
    if (concurrent) {
      const limitStr = concurrent.limit === 0 ? "unlimited" : String(concurrent.limit);
      lines.push(`Active calls: ${concurrent.active} / ${limitStr}`);
    }

    // Inbox cursor (bootstrap anchor for chamade_inbox polling loops)
    if (data.last_message_cursor) {
      lines.push(`last_message_cursor: ${data.last_message_cursor}`);
    }

    // Identities (agent + operator per platform)
    const identities = data.identities as
      | Record<string, { agent: Identity; operator: Identity; operator_known: boolean }>
      | undefined;
    if (identities && Object.keys(identities).length > 0) {
      lines.push("", "Identities:");
      for (const [plat, info] of Object.entries(identities)) {
        const agentHandle = info.agent?.handle || "Chamade";
        const opHandle = info.operator_known
          ? info.operator?.handle || info.operator?.display_name || "unknown"
          : "unknown";
        lines.push(`  ${plat.padEnd(10)} agent=${agentHandle.padEnd(20)} operator=${opHandle}`);
      }
      const note = data.identities_note as string | undefined;
      if (note) {
        lines.push("", `(${note})`);
      }
    }

    // Platform readiness
    const platforms = data.platforms as Record<string, string> | undefined;
    if (platforms) {
      lines.push("", "Platforms:");
      for (const [name, status] of Object.entries(platforms)) {
        const icon = status.startsWith("ok") ? "+" : status.startsWith("error") ? "!" : "-";
        lines.push(`  ${icon} ${name}: ${status}`);
      }
    }

    return {
      content: [{ type: "text" as const, text: lines.join("\n") }],
    };
  }
);

// -- Resource: transcript -----------------------------------------------------

const transcriptTemplate = new ResourceTemplate(
  "chamade://calls/{call_id}/transcript",
  {
    list: async () => {
      return {
        resources: Array.from(calls.entries()).map(([id, state]) => ({
          uri: `chamade://calls/${id}/transcript`,
          name: `Transcript — ${state.platform} call ${id.slice(0, 8)}`,
          mimeType: "text/plain" as const,
        })),
      };
    },
  }
);

server.resource(
  "call-transcript",
  transcriptTemplate,
  {
    description:
      "Live transcript of an active call. Subscribe for real-time updates. Each read returns only new lines since the last read.",
    mimeType: "text/plain",
  },
  async (uri, params) => {
    const callId = params.call_id as string;
    const state = calls.get(callId);
    const since = state?.lastTranscriptLength ?? 0;

    try {
      const data = (await chamadeGet(
        `/api/call/${callId}?since=${since}`
      )) as Record<string, unknown>;

      const transcriptLength = (data.transcript_length as number) ?? 0;
      const lines = (data.transcript as string[]) ?? [];

      if (state) {
        state.lastTranscriptLength = transcriptLength;
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain" as const,
            text: lines.length
              ? lines.join("\n")
              : "(no new transcript since last read)",
          },
        ],
      };
    } catch {
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain" as const,
            text: `No active call with ID: ${callId}`,
          },
        ],
      };
    }
  }
);

// ---------------------------------------------------------------------------
// Channel mode — push events via notifications/claude/channel
// ---------------------------------------------------------------------------

const _callWatchers = new Map<string, WebSocket>();
const _closedWatchers = new Set<string>();
const _typingActive = new Set<string>();

/**
 * Start typing indicator for a DM conversation (keyed by platform).
 * Sends a single POST — Maquisard manages the repeat loop internally
 * and stops it automatically when a message is sent.
 */
function channelStartTyping(platform: string): void {
  if (_typingActive.has(platform)) return;
  _typingActive.add(platform);
  chamadePost("/api/dm/typing", { platform }).catch(() => {});
}

function channelStopTyping(platform: string): void {
  _typingActive.delete(platform);
}

/**
 * Push a channel notification to Claude Code.
 * Only active in channel mode — noop otherwise.
 */
async function channelPush(content: string, meta: Record<string, string> = {}): Promise<void> {
  if (!CHANNEL_MODE) return;
  try {
    await (server.server as any).notification({
      method: "notifications/claude/channel",
      params: {
        content,
        meta: { source: "chamade", ...meta },
      },
    });
  } catch (e) {
    console.error("[chamade-channel] Push failed:", e);
  }
}

/**
 * Watch a call's transcript via WebSocket push.
 * Opens a WS to /api/call/{id}/stream and pushes each event.
 *
 * Events from server (already remapped by Chamade backend):
 * - call_transcript: speaker + text
 * - call_chat: sender + text
 * - call_state: state changes
 * - call_error: errors
 */
function channelWatchCall(callId: string): void {
  if (_callWatchers.has(callId) || _closedWatchers.has(callId)) return;

  let retryDelay = 1000;
  let retryCount = 0;
  const MAX_RETRIES = 5;

  function connect() {
    if (_closedWatchers.has(callId)) return;

    const url = `${CHAMADE_WS_URL}/api/call/${callId}/stream?api_key=${API_KEY}`;
    const ws = new WebSocket(url);

    ws.on("open", () => {
      retryDelay = 1000;
      _callWatchers.set(callId, ws);
      console.error(`[chamade-channel] Watching call ${callId}`);
    });

    ws.on("message", async (raw: Buffer) => {
      try {
        const data = JSON.parse(raw.toString());
        switch (data.type) {
          case "call_transcript":
            retryCount = 0; // Real data — reset retry counter
            if (data.is_final !== false) {
              await channelPush(
                `[${data.speaker || "?"}] ${data.text || ""}`,
                { type: "call_transcript", call_id: callId },
              );
            }
            break;
          case "call_chat":
            await channelPush(
              `[chat:${data.sender || "?"}] ${data.text || ""}`,
              { type: "call_chat", call_id: callId },
            );
            break;
          case "call_state":
            await channelPush(
              `Call state: ${data.state}`,
              { type: "call_state", call_id: callId },
            );
            if (data.state === "ended" || data.state === "error") {
              channelUnwatchCall(callId);
            }
            break;
          case "call_error":
            await channelPush(
              `Call error: ${data.error || data.message || data.code || "unknown"}`,
              { type: "call_error", call_id: callId },
            );
            // Stop watching on any terminal error
            channelUnwatchCall(callId);
            if (data.code === "bridge_disconnected") {
              await channelPush(
                `Bridge connection lost for call ${callId}. Use chamade_call_join with the same meeting_url to reconnect.`,
                { type: "call_state", call_id: callId },
              );
            }
            break;
        }
      } catch {
        // Ignore parse errors
      }
    });

    ws.on("close", () => {
      _callWatchers.delete(callId);
      retryCount++;
      if (!_closedWatchers.has(callId) && retryCount <= MAX_RETRIES) {
        setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30_000);
      } else if (!_closedWatchers.has(callId)) {
        console.error(`[chamade-channel] Call ${callId}: max retries (${MAX_RETRIES}) reached, giving up`);
        channelUnwatchCall(callId);
        channelPush(
          `Call ${callId} ended (connection lost). Use chamade_call_leave to clean up, or chamade_call_join to reconnect.`,
          { type: "call_state", call_id: callId },
        );
      }
    });

    ws.on("error", () => {
      // Close handler will fire next and handle reconnection
    });
  }

  connect();
}

/**
 * Stop watching a call (on leave or call end).
 */
function channelUnwatchCall(callId: string): void {
  _closedWatchers.add(callId);
  const ws = _callWatchers.get(callId);
  if (ws) {
    try { ws.close(); } catch { /* ignore */ }
    _callWatchers.delete(callId);
  }
}

/**
 * Watch inbox for DMs, incoming calls, and conversation events.
 * Reconnects automatically on disconnect.
 *
 * Events from server (already remapped by Chamade backend):
 * - dm_chat: new DM message
 * - dm_started: new DM conversation
 * - dm_ended: DM conversation closed
 * - dm_delivered: previously-queued outbound messages were just flushed
 *   (WhatsApp only, after the user reopened the 24h window by replying)
 * - call_invite: incoming call (SIP or DM voice)
 * - call_state: call state change (disconnected, etc.)
 */
function channelWatchInbox(): void {
  let retryDelay = 1000;
  let retryCount = 0;
  let wasConnected = false;
  const WARN_AFTER = 3; // warn agent after 3 consecutive failures

  function connect() {
    const url = `${CHAMADE_WS_URL}/api/inbox/stream?api_key=${API_KEY}`;
    const ws = new WebSocket(url);

    ws.on("open", () => {
      if (retryCount > 0) {
        console.error(`[chamade-channel] Inbox WS reconnected after ${retryCount} retries`);
        channelPush(
          "Inbox connection restored. Messages received during the outage may have been lost.",
          { type: "inbox_reconnected" },
        );
      } else {
        console.error("[chamade-channel] Inbox WS connected");
      }
      retryDelay = 1000;
      retryCount = 0;
      wasConnected = true;
    });

    ws.on("message", async (raw: Buffer) => {
      try {
        const data = JSON.parse(raw.toString());
        switch (data.type) {
          case "dm_chat":
            // Auto-send typing indicator by platform
            if (data.platform) {
              channelStartTyping(data.platform);
            }
            await channelPush(
              `New message from ${data.sender_name || "unknown"} on ${data.platform}: "${data.text}"`,
              {
                type: "dm_chat",
                platform: data.platform || "",
              },
            );
            break;
          case "call_invite": {
            const callState = data.state || "ringing";
            const callAction = callState === "active"
              ? "Call is already active."
              : "ACCEPT IMMEDIATELY with chamade_call_accept — the caller is waiting.";
            await channelPush(
              `Incoming call${data.caller ? ` from ${data.caller}` : ""} on ${data.platform || "sip"}. Call ID: ${data.call_id}. ${callAction}`,
              { type: "call_invite", call_id: data.call_id || "" },
            );
            // Auto-watch if already active (auto_answer)
            if (callState === "active" && data.call_id) {
              channelWatchCall(data.call_id);
            }
            break;
          }
          case "dm_started":
            await channelPush(
              `New conversation from ${data.remote_name || "unknown"} on ${data.platform}.`,
              {
                type: "dm_started",
                platform: data.platform || "",
              },
            );
            break;
          case "dm_ended":
            await channelPush(
              `Conversation ended on ${data.platform || "unknown"}.`,
              { type: "dm_ended", platform: data.platform || "" },
            );
            break;
          case "dm_delivered": {
            // Previously-queued outbound messages were just flushed to the
            // user (WhatsApp 24h window reopened). Purely informational — the
            // next event will be a `dm_chat` with the user's reply.
            const count = (data.count as number) ?? 0;
            const ids = (data.delivered_ids as string[]) || [];
            const idSuffix = ids.length > 0 ? ` (ids: ${ids.join(", ")})` : "";
            const plural = count === 1 ? "message" : "messages";
            await channelPush(
              `${count} queued ${plural} just delivered on ${data.platform || "whatsapp"}${idSuffix}. The user is now within the 24h window — expect a dm_chat event next.`,
              {
                type: "dm_delivered",
                platform: data.platform || "",
              },
            );
            break;
          }
          case "call_state":
            await channelPush(
              `Call ${data.call_id}: ${data.state}${data.message ? ` — ${data.message}` : ""}`,
              { type: "call_state", call_id: data.call_id || "" },
            );
            break;
        }
      } catch {
        // Ignore parse errors
      }
    });

    ws.on("close", () => {
      retryCount++;
      if (retryCount === WARN_AFTER && wasConnected) {
        console.error(`[chamade-channel] Inbox WS: ${retryCount} reconnect attempts failed`);
        channelPush(
          `Inbox connection lost. ${retryCount} reconnect attempts failed — messages may be missed until connection is restored.`,
          { type: "inbox_disconnected" },
        );
      }
      console.error(`[chamade-channel] Inbox WS reconnecting in ${retryDelay / 1000}s (attempt ${retryCount})`);
      setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30_000);
    });

    ws.on("error", (err) => {
      console.error(`[chamade-channel] Inbox WS error: ${err.message || err}`);
      // Close handler will fire next and handle reconnection
    });
  }

  connect();
}

/**
 * Sync active calls — watch any calls that existed before channel started.
 */
async function channelSyncActiveCalls(): Promise<void> {
  try {
    const data = (await chamadeGet("/api/calls")) as {
      calls: Array<Record<string, string>>;
    };
    for (const call of data.calls) {
      if (
        call.state === "active" &&
        !_callWatchers.has(call.id) &&
        !_closedWatchers.has(call.id)
      ) {
        channelWatchCall(call.id);
      }
    }
  } catch {
    // Ignore — will retry on next interval
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  if (CHANNEL_MODE) {
    console.error("[chamade-channel] Channel mode active — push events enabled");
    channelWatchInbox();
    await channelSyncActiveCalls();
    setInterval(channelSyncActiveCalls, 15_000);
  }

  console.error("[chamade-mcp] Server running on stdio");
}

main().catch((err) => {
  console.error("[chamade-mcp] Fatal:", err);
  process.exit(1);
});
