#!/usr/bin/env node
// Chamade for an agent that starts a local program: stdio on one side, Chamade's own MCP address on the other.
import { Console } from 'node:console';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  CLIENT_INFO_META_KEY, ProtocolError, ProtocolErrorCode, ReadBuffer, serializeMessage, StreamableHTTPClientTransport, UnauthorizedError,
} from '@modelcontextprotocol/client';
import { IDENTITY, reason } from './common.js';
import { access, signIn } from './sign-in.js';
import { TOOL, Wake } from './wake.js';

globalThis.console = new Console(process.stderr); // stdout carries the protocol, and nothing else.

const named = process.argv.slice(2).find((argument) => !argument.startsWith('-')) ?? 'https://chamade.io/mcp';
const server = URL.canParse(named) ? new URL(named) : null;
if (server?.protocol !== 'https:' && !(server?.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(server.hostname))) {
  console.error(`"${named}" is not the https address of a Chamade server, the only argument this program takes.`);
  process.exit(2);
}
if (process.env.CHAMADE_API_KEY) {
  console.error('CHAMADE_API_KEY is no longer used and can be removed: Chamade now signs you in with your browser, or with '
    + 'CHAMADE_CLIENT_TOKEN where there is none.');
}

const remote = new StreamableHTTPClientTransport(server, access(server.href));
const wake = new Wake(server);
const requests = new Map(); // What the client asked and still waits for, by id.
let codex = false;
let bare = false; // Codex was given no tool of Chamade's.

const write = (message) => process.stdout.write(serializeMessage(message));

function answer(message) {
  const request = requests.get(message.id);
  if (!requests.delete(message.id)) return; // Cancelled, or answered already.
  if (request.method === 'initialize' && message.result) remote.setProtocolVersion(message.result.protocolVersion);
  if (request.method === 'tools/list' && codex && message.result && !message.result.nextCursor) {
    bare = message.result.tools.length === 0;
    message.result.tools.push(TOOL);
  }
  write(message);
}

const text = (sentence, isError = false) => ({ content: [{ type: 'text', text: sentence }], isError });
const result = (id, value) => answer({ jsonrpc: '2.0', id, result: value });

function refuse(id, error) {
  let told;
  try {
    told = JSON.parse(error.data.text).error; // Chamade's own words, under an HTTP error.
  } catch {}
  answer({ jsonrpc: '2.0', id, error: told?.code ? told : { code: Number.isInteger(error.code) ? error.code : -32603, message: reason(error) } });
}

/** Does it, after a sign-in when nobody is signed in. */
async function signedIn(work) {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
  }
  await signIn(server.href);
  return work();
}

/**
 * Codex gives a server thirty seconds to start, and does not say why one failed. With nobody signed in, it starts all the
 * same: its list of tools waits a little for the sign-in, then holds `chamade_subscribe` alone, which says what is missing.
 */
async function startCodex({ id, method, params }, send) {
  // It shares a connection of the newer protocol between its sessions, and a subscription belongs to one.
  if (method === 'server/discover') throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found');
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
  }
  const over = signIn(server.href).catch((error) => console.error(reason(error)));
  if (method === 'initialize') {
    return result(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {}, experimental: { 'codex/tool-catalog-cache': { cacheable: false } } },
      serverInfo: IDENTITY,
      instructions: 'Chamade gives you chats, meetings and calls. If its tools are missing, nobody was signed in when this '
        + 'session started: call chamade_subscribe, which says what to do.',
    });
  }
  await Promise.race([over, sleep(25_000)]);
  return send().catch(() => result(id, { tools: [] }));
}

/** The answer of `chamade_subscribe`, whatever happens: the agent reads it, and tells the user. */
async function subscribe(params) {
  try {
    if (params.arguments?.address !== undefined) await signIn(server.href, params.arguments.address);
    if (!bare) return text(await signedIn(() => wake.call(params)));
    await signedIn(() => remote.send({ jsonrpc: '2.0', id: 'signed in?', method: 'ping' })); // Only whether it is let in matters.
    throw new Error('You are signed in to Chamade, but this session started without its tools. Tell the user to start Codex again.');
  } catch (error) {
    return text(reason(error), true);
  }
}

async function receive(message) {
  const { id, method, params } = message;
  const client = params?.clientInfo ?? params?._meta?.[CLIENT_INFO_META_KEY];
  if (client) codex = client.name === 'codex-mcp-client';
  if (method === undefined || id === undefined) {
    remote.send(message).catch((error) => console.error(reason(error)));
    if (method === 'notifications/cancelled') {
      requests.get(params?.requestId)?.closing.abort();
      requests.delete(params?.requestId);
    }
    return;
  }
  const closing = new AbortController();
  requests.set(id, { method, closing });
  const send = () => remote.send(message, {
    requestSignal: closing.signal,
    onRequestStreamEnd: () => refuse(id, new Error('The connection to Chamade ended before its answer.')),
  });
  try {
    if (codex && ['server/discover', 'initialize', 'tools/list'].includes(method)) await startCodex(message, send);
    else if (codex && method === 'tools/call' && params.name === TOOL.name) result(id, await subscribe(params));
    else await signedIn(send);
  } catch (error) {
    refuse(id, error);
  }
}

remote.onmessage = (message) => ('method' in message ? write(message) : answer(message));
await remote.start();

const incoming = new ReadBuffer();
process.stdin.on('data', (chunk) => {
  incoming.append(chunk);
  for (;;) {
    try {
      const message = incoming.readMessage();
      if (!message) return;
      receive(message);
    } catch (error) {
      console.error(`A message from the client was not understood: ${error.message}`);
    }
  }
});
process.stdin.on('end', () => process.exit(0)); // The client is gone: so are its requests and its subscription.
