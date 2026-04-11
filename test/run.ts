#!/usr/bin/env tsx

/**
 * MCP Server test suite.
 *
 * Starts a mock Chamade API, then exercises the MCP server through
 * the JSON-RPC protocol: tools, resources, transcript via HTTP.
 *
 * Part 1: Standard MCP mode (polling)
 * Part 2: Channel mode (push notifications via WS)
 *
 * Usage: npx tsx test/run.ts
 */

import { McpTestClient } from "./mcp-client.js";
import {
  server as mockServer,
  calls,
  conversations,
  dmTypingReceived,
  PORT,
  pushCallEvent,
  pushInboxEvent,
  resetMock,
  callStreamClients,
  inboxStreamClients,
} from "./mock-chamade.js";

const MOCK_URL = `http://localhost:${PORT}`;

let client: McpTestClient;
let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (!condition) {
    failed++;
    console.error(`  FAIL: ${msg}`);
  } else {
    passed++;
    console.log(`  ok: ${msg}`);
  }
}

function assertIncludes(text: string, substring: string, msg: string) {
  assert(text.includes(substring), `${msg} — expected "${substring}" in "${text.slice(0, 120)}"`);
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// =========================================================================
// Part 1: Standard MCP mode
// =========================================================================

async function runStandardTests() {
  console.log("\n=== MCP Server Tests (v2 — dm/call split) ===\n");

  // ── Init ────────────────────────────────────────────

  console.log("[init] Starting MCP server...");
  client = new McpTestClient();
  const initResult = await client.start({
    CHAMADE_API_KEY: "chmd_test_key",
    CHAMADE_URL: MOCK_URL,
  });

  assert(initResult.serverInfo.name === "chamade", "server name is chamade");
  assert(initResult.capabilities.tools !== undefined, "tools capability present");
  assert(initResult.capabilities.resources !== undefined, "resources capability present");

  // ── tools/list ──────────────────────────────────────

  console.log("\n[tools/list]");
  const toolsResult = await client.request("tools/list");
  const toolNames = toolsResult.tools.map((t: any) => t.name).sort();

  assert(toolNames.length === 13, `13 tools registered (got ${toolNames.length})`);

  const expectedTools = [
    "chamade_call_join", "chamade_call_accept", "chamade_call_refuse",
    "chamade_call_say", "chamade_call_chat", "chamade_call_typing",
    "chamade_call_status", "chamade_call_leave", "chamade_call_list",
    "chamade_dm_chat", "chamade_dm_typing",
    "chamade_inbox", "chamade_account",
  ];
  for (const name of expectedTools) {
    assert(toolNames.includes(name), `tool ${name} present`);
  }

  // Check join tool schema
  const joinTool = toolsResult.tools.find((t: any) => t.name === "chamade_call_join");
  const platformEnum = joinTool.inputSchema.properties.platform.enum;
  assert(platformEnum.includes("discord"), "join schema includes discord platform");
  assert(platformEnum.includes("teams"), "join schema includes teams platform");
  assert(platformEnum.includes("zoom"), "join schema includes zoom platform");
  assert(joinTool.inputSchema.required.includes("meeting_url"), "join schema requires meeting_url");

  // Check dm_chat tool schema
  const dmChatTool = toolsResult.tools.find((t: any) => t.name === "chamade_dm_chat");
  assert(dmChatTool.inputSchema.properties.platform !== undefined, "dm_chat has platform param");
  assert(dmChatTool.inputSchema.properties.text !== undefined, "dm_chat has text param");

  // ── resources/templates/list ────────────────────────

  console.log("\n[resources/templates/list]");
  const templatesResult = await client.request("resources/templates/list");
  assert(templatesResult.resourceTemplates.length === 1, "1 resource template");
  assert(
    templatesResult.resourceTemplates[0].uriTemplate === "chamade://calls/{call_id}/transcript",
    "transcript URI template correct"
  );

  // ── chamade_call_list (empty) ──────────────────────

  console.log("\n[chamade_call_list] empty");
  const listEmpty = await client.request("tools/call", {
    name: "chamade_call_list",
    arguments: {},
  });
  assertIncludes(listEmpty.content[0].text, "No active calls", "call_list empty");

  // ── chamade_call_join ──────────────────────────────

  console.log("\n[chamade_call_join]");
  const joinResult = await client.request("tools/call", {
    name: "chamade_call_join",
    arguments: {
      platform: "discord",
      meeting_url: "https://discord.com/channels/123/456",
      agent_name: "TestBot",
    },
  });

  const joinText = joinResult.content[0].text;
  assertIncludes(joinText, "Joined discord meeting", "join confirms platform");
  assertIncludes(joinText, "Call ID: mock-call-1", "join returns call_id");
  assertIncludes(joinText, "chamade://calls/mock-call-1/transcript", "join mentions transcript URI");

  // Verify the mock received the call
  assert(calls.has("mock-call-1"), "mock received the call");
  assert(calls.get("mock-call-1")!.platform === "discord", "mock has correct platform");
  assert(calls.get("mock-call-1")!.agent_name === "TestBot", "mock has correct agent_name");

  // Wait for mock to populate transcript lines (150ms, 250ms, 350ms)
  await sleep(500);

  // ── chamade_call_list (active) ─────────────────────

  console.log("\n[chamade_call_list] active");
  const listActive = await client.request("tools/call", {
    name: "chamade_call_list",
    arguments: {},
  });
  assertIncludes(listActive.content[0].text, "mock-call-1", "call_list shows active call");
  assertIncludes(listActive.content[0].text, "discord", "call_list shows platform");

  // ── resources/read (transcript) ─────────────────────

  console.log("\n[resources/read] transcript");
  const readResult = await client.request("resources/read", {
    uri: "chamade://calls/mock-call-1/transcript",
  });
  const transcript = readResult.contents[0].text;
  assertIncludes(transcript, "[Alice] Hello everyone", "transcript has Alice's line");
  assertIncludes(transcript, "[Bob] Hi Alice", "transcript has Bob's line");
  assertIncludes(transcript, "[chat:Charlie]", "transcript has Charlie's chat");

  // Second read should return delta (no new lines)
  const readResult2 = await client.request("resources/read", {
    uri: "chamade://calls/mock-call-1/transcript",
  });
  assertIncludes(readResult2.contents[0].text, "no new transcript", "second read returns empty delta");

  // ── chamade_call_say ───────────────────────────────

  console.log("\n[chamade_call_say]");
  const sayResult = await client.request("tools/call", {
    name: "chamade_call_say",
    arguments: { call_id: "mock-call-1", text: "Hello from the agent" },
  });
  assertIncludes(sayResult.content[0].text, 'Speaking: "Hello from the agent"', "say confirms text");
  assert(
    calls.get("mock-call-1")!.sayMessages.includes("Hello from the agent"),
    "mock received say message via HTTP"
  );

  // ── chamade_call_chat ──────────────────────────────

  console.log("\n[chamade_call_chat]");
  const chatResult = await client.request("tools/call", {
    name: "chamade_call_chat",
    arguments: { call_id: "mock-call-1", text: "Meeting notes here" },
  });
  assertIncludes(chatResult.content[0].text, 'Chat sent: "Meeting notes here"', "chat confirms text");
  assert(
    calls.get("mock-call-1")!.chatMessages.includes("Meeting notes here"),
    "mock received chat message via HTTP"
  );

  // ── chamade_call_typing ────────────────────────────

  console.log("\n[chamade_call_typing]");
  const typingCallResult = await client.request("tools/call", {
    name: "chamade_call_typing",
    arguments: { call_id: "mock-call-1" },
  });
  assertIncludes(typingCallResult.content[0].text, "Typing indicator sent", "typing call confirms sent");
  assert(
    (calls.get("mock-call-1") as any).typingReceived === true,
    "mock received typing for call"
  );

  // ── chamade_call_status ────────────────────────────

  console.log("\n[chamade_call_status]");
  const statusResult = await client.request("tools/call", {
    name: "chamade_call_status",
    arguments: { call_id: "mock-call-1" },
  });
  const statusText = statusResult.content[0].text;
  assertIncludes(statusText, "mock-call-1", "status shows call_id");
  assertIncludes(statusText, "discord", "status shows platform");
  assertIncludes(statusText, "active", "status shows active state");

  // ── chamade_call_say with bad call_id ──────────────

  console.log("\n[chamade_call_say] bad call_id");
  const sayBad = await client.request("tools/call", {
    name: "chamade_call_say",
    arguments: { call_id: "nonexistent", text: "test" },
  });
  assert(sayBad.isError === true, "say with bad call_id returns isError");
  assertIncludes(sayBad.content[0].text, "404", "say with bad call_id has 404 error");

  // ── chamade_call_leave ─────────────────────────────

  console.log("\n[chamade_call_leave]");
  const leaveResult = await client.request("tools/call", {
    name: "chamade_call_leave",
    arguments: { call_id: "mock-call-1" },
  });
  assertIncludes(leaveResult.content[0].text, "Left call mock-call-1", "leave confirms call_id");
  assert(calls.get("mock-call-1")!.state === "ended", "mock call is ended");

  // ── chamade_call_list (empty again) ────────────────

  console.log("\n[chamade_call_list] after leave");
  const listAfter = await client.request("tools/call", {
    name: "chamade_call_list",
    arguments: {},
  });
  assertIncludes(listAfter.content[0].text, "No active calls", "call_list empty after leave");

  // ── Second call (different platform) ───────────────

  console.log("\n[chamade_call_join] teams");
  const joinTeams = await client.request("tools/call", {
    name: "chamade_call_join",
    arguments: {
      platform: "teams",
      meeting_url: "https://teams.microsoft.com/l/meetup-join/xxx",
    },
  });
  assertIncludes(joinTeams.content[0].text, "Joined teams meeting", "second join works");
  assertIncludes(joinTeams.content[0].text, "mock-call-2", "second call gets new id");

  // Leave it
  await client.request("tools/call", {
    name: "chamade_call_leave",
    arguments: { call_id: "mock-call-2" },
  });

  // ── chamade_call_refuse ────────────────────────────

  console.log("\n[chamade_call_refuse]");
  // Create a ringing call manually
  calls.set("incoming-1", {
    call_id: "incoming-1",
    platform: "sip",
    meeting_url: "",
    agent_name: "AI Agent",
    state: "ringing",
    direction: "inbound",
    caller: "+33612345678",
    created_at: new Date().toISOString(),
    ended_at: null,
    sayMessages: [],
    chatMessages: [],
    transcriptLines: [],
  });

  const refuseResult = await client.request("tools/call", {
    name: "chamade_call_refuse",
    arguments: { call_id: "incoming-1" },
  });
  assertIncludes(refuseResult.content[0].text, "Refused call incoming-1", "refuse confirms call_id");
  assert(calls.get("incoming-1")!.state === "refused", "mock call is refused");

  // ── chamade_account ────────────────────────────────

  console.log("\n[chamade_account]");
  const accountResult = await client.request("tools/call", {
    name: "chamade_account",
    arguments: {},
  });
  const accountText = accountResult.content[0].text;
  assertIncludes(accountText, "Plan: pro", "account shows plan");
  assertIncludes(accountText, "16.50 EUR remaining", "account shows remaining credit");
  assertIncludes(accountText, "+ teams: ok", "account shows teams ok");
  assertIncludes(accountText, "- meet: not_configured", "account shows meet not configured");

  // ── chamade_inbox (empty) ──────────────────────────

  console.log("\n[chamade_inbox] empty");
  const inboxEmpty = await client.request("tools/call", {
    name: "chamade_inbox",
    arguments: {},
  });
  assertIncludes(inboxEmpty.content[0].text, "No active conversations", "inbox empty");

  // ── Populate mock conversation ─────────────────────

  conversations.set("conv-1", {
    id: "conv-1",
    platform: "discord",
    remote_name: "Alice",
    remote_id: "discord:123",
    channel_type: "dm",
    capabilities: ["read", "write", "typing"],
    last_message_at: new Date().toISOString(),
    call_id: null,
    status: "active",
    messages: [
      { id: "msg-1", direction: "inbound", sender_name: "Alice", content: "Hello!", created_at: new Date().toISOString() },
    ],
  });

  // ── chamade_inbox (list) ───────────────────────────

  console.log("\n[chamade_inbox] list");
  const inboxList = await client.request("tools/call", {
    name: "chamade_inbox",
    arguments: {},
  });
  assertIncludes(inboxList.content[0].text, "Alice", "inbox shows remote_name");
  assertIncludes(inboxList.content[0].text, "discord", "inbox shows platform");

  // ── chamade_inbox (detail by platform) ─────────────

  console.log("\n[chamade_inbox] detail by platform");
  const inboxDetail = await client.request("tools/call", {
    name: "chamade_inbox",
    arguments: { platform: "discord" },
  });
  assertIncludes(inboxDetail.content[0].text, "Alice", "inbox detail shows contact");
  assertIncludes(inboxDetail.content[0].text, "Hello!", "inbox detail shows message");

  // ── chamade_dm_chat ────────────────────────────────

  console.log("\n[chamade_dm_chat]");
  const sendResult = await client.request("tools/call", {
    name: "chamade_dm_chat",
    arguments: { platform: "discord", text: "Hi Alice!" },
  });
  assertIncludes(sendResult.content[0].text, "Message sent", "dm_chat confirms delivery");
  assertIncludes(sendResult.content[0].text, "Hi Alice!", "dm_chat shows message text");

  // Verify mock received the message
  assert(
    conversations.get("conv-1")!.messages.some((m) => m.content === "Hi Alice!" && m.direction === "outbound"),
    "mock received outbound message"
  );

  // ── chamade_dm_typing ──────────────────────────────

  console.log("\n[chamade_dm_typing]");
  const typingDmResult = await client.request("tools/call", {
    name: "chamade_dm_typing",
    arguments: { platform: "discord" },
  });
  assertIncludes(typingDmResult.content[0].text, "Typing indicator sent", "dm_typing confirms sent");
  assert(dmTypingReceived.get("discord") === true, "mock received DM typing for discord");

  // ── chamade_dm_chat bad platform ───────────────────

  console.log("\n[chamade_dm_chat] bad platform");
  const sendBad = await client.request("tools/call", {
    name: "chamade_dm_chat",
    arguments: { platform: "telegram", text: "test" },
  });
  assert(sendBad.isError === true, "dm_chat with no conversation returns isError");

  // Stop standard client
  await client.stop();
}

// =========================================================================
// Part 2: Channel mode tests
// =========================================================================

async function runChannelTests() {
  console.log("\n\n=== Channel Mode Tests (v2) ===\n");

  // Reset mock state
  resetMock();

  // ── Init in channel mode ────────────────────────────

  console.log("[channel-init] Starting MCP server in channel mode...");
  const ch = new McpTestClient();
  const initResult = await ch.start({
    CHAMADE_API_KEY: "chmd_test_key",
    CHAMADE_URL: MOCK_URL,
    CHAMADE_CHANNEL: "1",
  });

  assert(
    initResult.capabilities.experimental?.["claude/channel"] !== undefined,
    "channel capability declared"
  );
  assert(initResult.capabilities.tools !== undefined, "tools still available in channel mode");

  // Wait for inbox WS to connect
  await sleep(500);
  assert(inboxStreamClients.size > 0, "inbox WS connected");

  // ── Join + transcript push ─────────────────────────

  console.log("\n[channel-join] Join and transcript push");
  ch.clearNotifications();

  const joinResult = await ch.request("tools/call", {
    name: "chamade_call_join",
    arguments: {
      platform: "discord",
      meeting_url: "https://discord.com/channels/789/012",
      agent_name: "ChannelBot",
    },
  });

  const joinText = joinResult.content[0].text;
  assertIncludes(joinText, "pushed automatically", "join mentions push mode");

  const callIdMatch = joinText.match(/Call ID: ([\w-]+)/);
  assert(!!callIdMatch, "got call ID from join");
  const callId = callIdMatch![1];

  // Wait for call WS watcher to connect
  await sleep(500);
  assert(callStreamClients.has(callId), "call WS watcher connected");

  // Push transcript event via mock (using new event names from backend)
  pushCallEvent(callId, { type: "call_transcript", speaker: "Dave", text: "Hello from Dave" });
  await sleep(300);

  let notifs = ch.getChannelNotifications();
  assert(
    notifs.some((n) => n.params.content.includes("Dave") && n.params.meta?.type === "call_transcript"),
    "transcript pushed via channel"
  );

  // ── Chat push ──────────────────────────────────────

  console.log("\n[channel-chat] Chat event push");
  pushCallEvent(callId, { type: "call_chat", sender: "Eve", text: "Hi from chat" });
  await sleep(300);

  notifs = ch.getChannelNotifications();
  assert(
    notifs.some((n) => n.params.content.includes("Eve") && n.params.meta?.type === "call_chat"),
    "chat pushed via channel"
  );

  // ── State push ─────────────────────────────────────

  console.log("\n[channel-state] State event push");
  pushCallEvent(callId, { type: "call_state", state: "active" });
  await sleep(300);

  notifs = ch.getChannelNotifications();
  assert(
    notifs.some((n) => n.params.content.includes("Call state: active") && n.params.meta?.type === "call_state"),
    "state pushed via channel"
  );

  // ── Inbox: dm_chat push ────────────────────────────

  console.log("\n[channel-inbox-msg] Inbox dm_chat push");
  ch.clearNotifications();

  pushInboxEvent({
    type: "dm_chat",
    sender_name: "Frank",
    text: "Hey there!",
    platform: "telegram",
  });
  await sleep(300);

  notifs = ch.getChannelNotifications();
  assert(
    notifs.some((n) => n.params.content.includes("Frank") && n.params.meta?.type === "dm_chat"),
    "inbox dm_chat pushed via channel"
  );

  // ── Inbox: call_invite push ────────────────────────

  console.log("\n[channel-incoming] Call invite push");
  ch.clearNotifications();

  pushInboxEvent({
    type: "call_invite",
    call_id: "incoming-1",
    platform: "sip",
    caller: "+33612345678",
    state: "ringing",
  });
  await sleep(300);

  notifs = ch.getChannelNotifications();
  assert(
    notifs.some((n) => n.params.content.includes("+33612345678") && n.params.meta?.type === "call_invite"),
    "call invite pushed via channel"
  );

  // ── Inbox: dm_started push ─────────────────────────

  console.log("\n[channel-dm-started] DM started push");
  ch.clearNotifications();

  pushInboxEvent({
    type: "dm_started",
    platform: "discord",
    remote_name: "Grace",
  });
  await sleep(300);

  notifs = ch.getChannelNotifications();
  assert(
    notifs.some((n) => n.params.content.includes("Grace") && n.params.meta?.type === "dm_started"),
    "dm_started pushed via channel"
  );

  // ── Inbox: dm_ended push ───────────────────────────

  console.log("\n[channel-dm-ended] DM ended push");
  ch.clearNotifications();

  pushInboxEvent({
    type: "dm_ended",
    platform: "discord",
  });
  await sleep(300);

  notifs = ch.getChannelNotifications();
  assert(
    notifs.some((n) => n.params.content.includes("discord") && n.params.meta?.type === "dm_ended"),
    "dm_ended pushed via channel"
  );

  // ── Inbox: dm_delivered push (WhatsApp flush) ──────

  console.log("\n[channel-dm-delivered] DM delivered push");
  ch.clearNotifications();

  pushInboxEvent({
    type: "dm_delivered",
    platform: "whatsapp",
    delivered_ids: ["msg-a", "msg-b"],
    count: 2,
  });
  await sleep(300);

  notifs = ch.getChannelNotifications();
  assert(
    notifs.some(
      (n) =>
        n.params.content.includes("2 queued messages just delivered") &&
        n.params.content.includes("whatsapp") &&
        n.params.content.includes("msg-a") &&
        n.params.meta?.type === "dm_delivered",
    ),
    "dm_delivered pushed via channel"
  );

  // ── Leave stops watcher ────────────────────────────

  console.log("\n[channel-leave] Leave stops watcher");
  ch.clearNotifications();

  await ch.request("tools/call", {
    name: "chamade_call_leave",
    arguments: { call_id: callId },
  });

  // Wait for WS to close
  await sleep(300);

  // Push more events — should NOT be received
  pushCallEvent(callId, { type: "call_transcript", speaker: "Ghost", text: "Nobody should see this" });
  await sleep(300);

  notifs = ch.getChannelNotifications();
  assert(
    !notifs.some((n) => n.params.content.includes("Ghost")),
    "no notifications after leave"
  );

  // ── Tools still work in channel mode ───────────────

  console.log("\n[channel-tools] Tools work normally in channel mode");

  const accountResult = await ch.request("tools/call", {
    name: "chamade_account",
    arguments: {},
  });
  assertIncludes(accountResult.content[0].text, "Plan: pro", "account tool works in channel mode");

  const listResult = await ch.request("tools/call", {
    name: "chamade_call_list",
    arguments: {},
  });
  assertIncludes(listResult.content[0].text, "No active calls", "call_list works in channel mode");

  await ch.stop();
}

// =========================================================================
// Main
// =========================================================================

async function run() {
  // Wait for mock server to be ready
  await sleep(200);

  await runStandardTests();
  await runChannelTests();

  // ── Final results ──────────────────────────────────

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);

  mockServer.close();
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error("Test runner error:", err);
  mockServer.close();
  process.exit(1);
});
