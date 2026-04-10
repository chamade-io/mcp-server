/**
 * Mock Chamade API server for testing the MCP server.
 *
 * Simulates:
 * - POST /api/call        → creates a fake call
 * - GET  /api/calls       → lists active calls
 * - GET  /api/call/:id    → returns call status + transcript
 * - DELETE /api/call/:id  → ends the call
 * - POST /api/call/:id/say     → accepts say request
 * - POST /api/call/:id/chat    → accepts chat request
 * - POST /api/call/:id/typing  → accepts typing for call
 * - POST /api/call/:id/accept  → accepts ringing call
 * - POST /api/call/:id/refuse  → refuses ringing call
 * - POST /api/dm/chat     → sends DM by platform
 * - POST /api/dm/typing   → typing by platform
 * - GET  /api/inbox    → DM inbox (list or detail by platform)
 * - WS   /api/call/:id/stream → real-time transcript push
 * - WS   /api/inbox/stream    → real-time inbox notifications
 */

import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { WebSocketServer, WebSocket as WsSocket } from "ws";

interface MockCall {
  call_id: string;
  platform: string;
  meeting_url: string;
  agent_name: string;
  state: string;
  direction: string;
  caller: string;
  created_at: string;
  ended_at: string | null;
  sayMessages: string[];
  chatMessages: string[];
  transcriptLines: string[];
}

interface MockMessage {
  id: string;
  direction: string;
  sender_name: string;
  content: string;
  created_at: string;
}

interface MockConversation {
  id: string;
  platform: string;
  remote_name: string;
  remote_id: string;
  channel_type: string;
  capabilities: string[];
  last_message_at: string | null;
  call_id: string | null;
  status: string;
  messages: MockMessage[];
}

const calls = new Map<string, MockCall>();
const conversations = new Map<string, MockConversation>();
let nextCallNum = 1;

// Track DM typing per platform
const dmTypingReceived = new Map<string, boolean>();

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function parseBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => resolve(body));
  });
}

/** Find a conversation by platform (for DM endpoints). */
function findConvByPlatform(platform: string): MockConversation | undefined {
  return Array.from(conversations.values()).find(
    (c) => c.platform === platform && c.status === "active"
  );
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://localhost`);
  const method = req.method || "GET";
  // Strip trailing slash (MCP adds it for Cloudflare compat)
  const rawPath = url.pathname;
  const path = rawPath !== "/" && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;

  // POST /api/call
  if (method === "POST" && path === "/api/call") {
    const body = JSON.parse(await parseBody(req));
    const callId = `mock-call-${nextCallNum++}`;
    const call: MockCall = {
      call_id: callId,
      platform: body.platform,
      meeting_url: body.meeting_url,
      agent_name: body.agent_name || "AI Agent",
      state: "connecting",
      direction: "outbound",
      caller: "",
      created_at: new Date().toISOString(),
      ended_at: null,
      sayMessages: [],
      chatMessages: [],
      transcriptLines: [],
    };
    calls.set(callId, call);

    // Transition to active + populate transcript lines
    setTimeout(() => {
      if (calls.has(callId)) {
        calls.get(callId)!.state = "active";
      }
    }, 100);

    setTimeout(() => {
      if (calls.has(callId)) {
        calls.get(callId)!.transcriptLines.push("[Alice] Hello everyone");
      }
    }, 150);

    setTimeout(() => {
      if (calls.has(callId)) {
        calls.get(callId)!.transcriptLines.push("[Bob] Hi Alice, let's get started");
      }
    }, 250);

    setTimeout(() => {
      if (calls.has(callId)) {
        calls.get(callId)!.transcriptLines.push("[chat:Charlie] I'm joining from mobile");
      }
    }, 350);

    return json(res, 200, {
      call_id: callId,
      room_id: `mock-room-${callId}`,
      participant_id: `mock-pid-${callId}`,
      text_ws_url: `ws://localhost:${PORT}/api/call/${callId}/stream`,
      platform: call.platform,
      meeting_url: call.meeting_url,
      state: call.state,
    });
  }

  // GET /api/calls
  if (method === "GET" && path === "/api/calls") {
    const activeCalls = Array.from(calls.values())
      .filter((c) => c.state !== "ended" && c.state !== "error" && c.state !== "refused")
      .map((c) => ({
        id: c.call_id,
        platform: c.platform,
        meeting_url: c.meeting_url,
        state: c.state,
        agent_name: c.agent_name,
        direction: c.direction,
        caller: c.caller,
        created_at: c.created_at,
      }));
    return json(res, 200, { calls: activeCalls });
  }

  // GET /api/call/:id
  const getMatch = path.match(/^\/api\/call\/([^/]+)$/);
  if (method === "GET" && getMatch) {
    const call = calls.get(getMatch[1]);
    if (!call) return json(res, 404, { detail: "Call not found" });
    const since = parseInt(url.searchParams.get("since") || "0");
    return json(res, 200, {
      call_id: call.call_id,
      room_id: `mock-room-${call.call_id}`,
      participant_id: `mock-pid-${call.call_id}`,
      text_ws_url: `ws://localhost:${PORT}/api/call/${call.call_id}/stream`,
      platform: call.platform,
      meeting_url: call.meeting_url,
      state: call.state,
      agent_name: call.agent_name,
      direction: call.direction,
      caller: call.caller,
      capabilities: ["listen", "speak", "read", "write"],
      created_at: call.created_at,
      ended_at: call.ended_at,
      transcript: call.transcriptLines.slice(since),
      transcript_length: call.transcriptLines.length,
    });
  }

  // DELETE /api/call/:id
  const delMatch = path.match(/^\/api\/call\/([^/]+)$/);
  if (method === "DELETE" && delMatch) {
    const call = calls.get(delMatch[1]);
    if (!call) return json(res, 404, { detail: "Call not found" });
    call.state = "ended";
    call.ended_at = new Date().toISOString();
    return json(res, 200, { status: "ok", call_id: delMatch[1] });
  }

  // POST /api/call/:id/say
  const sayMatch = path.match(/^\/api\/call\/([^/]+)\/say$/);
  if (method === "POST" && sayMatch) {
    const call = calls.get(sayMatch[1]);
    if (!call) return json(res, 404, { detail: "Call not found" });
    const body = JSON.parse(await parseBody(req));
    call.sayMessages.push(body.text);
    return json(res, 200, { status: "ok" });
  }

  // POST /api/call/:id/chat
  const chatMatch = path.match(/^\/api\/call\/([^/]+)\/chat$/);
  if (method === "POST" && chatMatch) {
    const call = calls.get(chatMatch[1]);
    if (!call) return json(res, 404, { detail: "Call not found" });
    const body = JSON.parse(await parseBody(req));
    call.chatMessages.push(body.text);
    return json(res, 200, { status: "ok" });
  }

  // POST /api/call/:id/typing
  const typingCallMatch = path.match(/^\/api\/call\/([^/]+)\/typing$/);
  if (method === "POST" && typingCallMatch) {
    const call = calls.get(typingCallMatch[1]);
    if (!call) return json(res, 404, { detail: "Call not found" });
    (call as any).typingReceived = true;
    return json(res, 200, { status: "ok" });
  }

  // POST /api/call/:id/accept
  const answerMatch = path.match(/^\/api\/call\/([^/]+)\/accept$/);
  if (method === "POST" && answerMatch) {
    const call = calls.get(answerMatch[1]);
    if (!call) return json(res, 404, { detail: "Call not found" });
    if (call.state !== "ringing") return json(res, 400, { detail: "Call is not in ringing state" });
    call.state = "active";
    return json(res, 200, { status: "ok", call_id: call.call_id, state: "active" });
  }

  // POST /api/call/:id/refuse
  const refuseMatch = path.match(/^\/api\/call\/([^/]+)\/refuse$/);
  if (method === "POST" && refuseMatch) {
    const call = calls.get(refuseMatch[1]);
    if (!call) return json(res, 404, { detail: "Call not found" });
    if (call.state !== "ringing") return json(res, 400, { detail: "Call is not in ringing state" });
    call.state = "refused";
    call.ended_at = new Date().toISOString();
    return json(res, 200, { status: "ok", call_id: call.call_id, state: "refused" });
  }

  // POST /api/dm/chat
  if (method === "POST" && path === "/api/dm/chat") {
    const body = JSON.parse(await parseBody(req));
    const conv = findConvByPlatform(body.platform);
    if (!conv) return json(res, 404, { detail: `No active conversation on ${body.platform}` });
    conv.messages.push({
      id: `msg-${conv.messages.length + 1}`,
      direction: "outbound",
      sender_name: "",
      content: body.text,
      created_at: new Date().toISOString(),
    });
    conv.last_message_at = new Date().toISOString();
    return json(res, 200, { status: "ok", message_id: `msg-${conv.messages.length}`, delivery: "async" });
  }

  // POST /api/dm/typing
  if (method === "POST" && path === "/api/dm/typing") {
    const body = JSON.parse(await parseBody(req));
    const conv = findConvByPlatform(body.platform);
    if (!conv) return json(res, 404, { detail: `No active conversation on ${body.platform}` });
    dmTypingReceived.set(body.platform, true);
    return json(res, 200, { status: "ok" });
  }

  // GET /api/inbox
  if (method === "GET" && path === "/api/inbox") {
    const mockAgent = { handle: "Chamade", display_name: "Chamade", is_operator: false };
    const mockPeer = (c: Conversation) => ({
      handle: c.remote_id.replace(/^[^:]+:/, "") || c.remote_id,
      display_name: c.remote_name,
      is_operator: false,
    });
    const mockNewMessages = (c: Conversation) => {
      if (c.messages.length === 0) return [];
      const m = c.messages[c.messages.length - 1];
      return [{
        id: m.id,
        at: m.created_at,
        from: m.direction === "inbound" ? mockPeer(c).handle : "Chamade",
        content: m.content,
        direction: m.direction,
        kind: "chat",
      }];
    };

    const platform = url.searchParams.get("platform");
    if (platform) {
      // Detail mode
      const conv = findConvByPlatform(platform);
      if (!conv) return json(res, 404, { detail: `No active conversation on ${platform}` });
      const limit = parseInt(url.searchParams.get("limit") || "50");
      return json(res, 200, {
        conversation: {
          id: conv.id,
          platform: conv.platform,
          thread_type: conv.channel_type,
          agent: mockAgent,
          peer: mockPeer(conv),
          remote_name: conv.remote_name,
          remote_id: conv.remote_id,
          channel_type: conv.channel_type,
          capabilities: conv.capabilities,
          last_message_at: conv.last_message_at,
          message_count: conv.messages.length,
          call_id: conv.call_id,
          status: conv.status,
        },
        messages: conv.messages.slice(-limit).map((m) => ({
          ...m,
          at: m.created_at,
          from: m.direction === "inbound" ? mockPeer(conv).handle : "Chamade",
          kind: "chat",
        })),
      });
    }
    // List / delta mode
    const cursor = url.searchParams.get("last_message_cursor");
    const activeConvs = Array.from(conversations.values())
      .filter((c) => c.status === "active")
      .map((c) => ({
        id: c.id,
        platform: c.platform,
        thread_type: c.channel_type,
        agent: mockAgent,
        peer: mockPeer(c),
        remote_name: c.remote_name,
        remote_id: c.remote_id,
        channel_type: c.channel_type,
        capabilities: c.capabilities,
        last_message_at: c.last_message_at,
        message_count: c.messages.length,
        call_id: c.call_id,
        status: c.status,
        new_messages: mockNewMessages(c),
      }));
    const body: Record<string, unknown> = {
      cursor: "mock-cursor-latest",
      conversations: activeConvs,
    };
    if (cursor !== null) {
      body.has_more = false;
    }
    return json(res, 200, body);
  }

  // GET /api/account
  if (method === "GET" && path === "/api/account") {
    return json(res, 200, {
      plan: "pro",
      platforms: {
        teams: "ok",
        meet: "not_configured: OAuth connection required",
        discord: "ok (shared bot)",
        telegram: "ok (shared bot)",
        sip: "not_available: Pro plan required",
        nctalk: "not_configured: Nextcloud Talk connection required",
        zoom: "ok",
        whatsapp: "ok",
      },
      credit: { total_eur: 20, used_eur: 3.5, remaining_eur: 16.5 },
      concurrent_calls: { active: 1, limit: 0 },
      last_message_cursor: "mock-cursor-latest",
      identities: {
        discord: {
          agent: { handle: "Chamade", display_name: "Chamade", is_operator: false },
          operator: { handle: "", display_name: "unknown", is_operator: false },
          operator_known: false,
        },
        whatsapp: {
          agent: { handle: "+15551234567", display_name: "Chamade", is_operator: false },
          operator: { handle: "", display_name: "unknown", is_operator: false },
          operator_known: false,
        },
      },
      identities_note: "operator_known=false means the API key owner has no personal account linked on this platform.",
    });
  }

  // Legacy endpoints (kept for compatibility — dashboard still uses them)
  // POST /api/typing
  if (method === "POST" && path === "/api/typing") {
    const body = JSON.parse(await parseBody(req));
    const conv = conversations.get(body.conversation_id);
    if (!conv) return json(res, 404, { detail: "Conversation not found" });
    (conv as any).typingReceived = true;
    return json(res, 200, { status: "ok" });
  }

  json(res, 404, { detail: "Not found" });
});

// ---------------------------------------------------------------------------
// WebSocket support (for channel mode tests)
// ---------------------------------------------------------------------------

const wss = new WebSocketServer({ server });

const callStreamClients = new Map<string, Set<WsSocket>>();
const inboxStreamClients = new Set<WsSocket>();

wss.on("connection", (ws: WsSocket, req: IncomingMessage) => {
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname.replace(/\/$/, "");

  // WS /api/call/:id/stream
  const callMatch = path.match(/^\/api\/call\/([^/]+)\/stream$/);
  if (callMatch) {
    const callId = callMatch[1];
    if (!callStreamClients.has(callId)) {
      callStreamClients.set(callId, new Set());
    }
    callStreamClients.get(callId)!.add(ws);
    ws.on("close", () => callStreamClients.get(callId)?.delete(ws));
    return;
  }

  // WS /api/inbox/stream
  if (path === "/api/inbox/stream") {
    inboxStreamClients.add(ws);
    ws.on("close", () => inboxStreamClients.delete(ws));
    return;
  }

  // Unknown WS path
  ws.close();
});

/** Push a JSON event to all WS clients watching a call. */
function pushCallEvent(callId: string, event: Record<string, unknown>): void {
  const clients = callStreamClients.get(callId);
  if (!clients) return;
  const msg = JSON.stringify(event);
  for (const ws of clients) {
    if (ws.readyState === WsSocket.OPEN) {
      ws.send(msg);
    }
  }
}

/** Push a JSON event to all inbox WS clients. */
function pushInboxEvent(event: Record<string, unknown>): void {
  const msg = JSON.stringify(event);
  for (const ws of inboxStreamClients) {
    if (ws.readyState === WsSocket.OPEN) {
      ws.send(msg);
    }
  }
}

/** Reset all mock state (between test sets). */
function resetMock(): void {
  calls.clear();
  conversations.clear();
  dmTypingReceived.clear();
  nextCallNum = 1;
  for (const clients of callStreamClients.values()) {
    for (const ws of clients) { try { ws.close(); } catch { /* ignore */ } }
  }
  callStreamClients.clear();
  for (const ws of inboxStreamClients) { try { ws.close(); } catch { /* ignore */ } }
  inboxStreamClients.clear();
}

const PORT = parseInt(process.env.MOCK_PORT || "19876");

server.listen(PORT, () => {
  console.log(`mock-chamade listening on http://localhost:${PORT}`);
});

// Export for programmatic use
export {
  server,
  calls,
  conversations,
  dmTypingReceived,
  PORT,
  pushCallEvent,
  pushInboxEvent,
  resetMock,
  callStreamClients,
  inboxStreamClients,
};
