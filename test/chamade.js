// A small Chamade for the tests: its MCP address, served by the official library, and its authorization server.
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { EventsExtension } from '@modelcontextprotocol/server/ext/events';

const schema = (properties = {}) => fromJsonSchema({ type: 'object', properties });

export async function chamade({ port = 0, offersEvents = true } = {}) {
  const seen = { registrations: 0, refreshes: 0, identities: 0, streams: 0, calls: [] };
  const clients = new Map();
  const codes = new Map();
  const access = new Set(['chmd_given']);
  const refresh = new Map(); // Token to whether it served.
  const streams = new Set();
  const events = new EventsExtension({ heartbeatMs: 1000 });
  const waiting = events.registerEvent('message.waiting', {
    emitOnly: true, replay: false, description: 'A message waits.', inputSchema: schema(),
    payloadSchema: schema({ delivery_id: { type: 'string' }, from: { type: 'string' }, text: { type: 'string' } }),
  });
  const mcp = createMcpHandler(() => {
    const server = new McpServer({ name: 'chamade', version: '1' },
      { instructions: 'You are Chamade\'s agent.', extensions: offersEvents ? [events] : [] });
    server.registerTool('chamade_next', { description: 'Next message.', inputSchema: schema({ wait: { type: 'number' } }) },
      async ({ wait = 0 }, ctx) => {
        seen.calls.push('chamade_next');
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, wait);
          ctx.mcpReq.signal.addEventListener('abort', () => { clearTimeout(timer); seen.calls.push('given up'); resolve(); });
        });
        return { content: [{ type: 'text', text: 'line\u2028separator' }], structuredContent: { idle: true }, _meta: { 'chamade/x': 1 } };
      });
    server.registerTool('chamade_agent_list', { description: 'Identity.', inputSchema: schema({ limit: { type: 'number' } }) },
      async () => {
        seen.identities++;
        if (seen.personaUnreadable) throw new Error('Identity unavailable');
        return { content: [{ type: 'text', text: JSON.stringify({ self: { name: seen.persona === null ? null : 'Test persona' } }) }] };
      });
    server.registerTool('chamade_reply', { description: 'Reply.', inputSchema: schema() },
      async () => ({ content: [{ type: 'text', text: 'delivery_not_found' }], isError: true }));
    return server;
  });
  const json = (response, status, body, headers = {}) => response
    .writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));

  function issue(response, clientId) {
    const [token, next] = [`chmd_${randomUUID()}`, `chmr_${randomUUID()}`];
    access.add(token);
    refresh.set(next, { clientId, served: false });
    json(response, 200, { access_token: token, refresh_token: next, token_type: 'Bearer', expires_in: 3600 });
  }

  function endAccess() {
    access.clear();
    refresh.clear();
  }

  const http = createServer(async (request, response) => {
    const origin = `http://127.0.0.1:${http.address().port}`;
    const url = new URL(request.url, origin);
    const body = Buffer.concat(await request.toArray()).toString();
    const form = new URLSearchParams(body);
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return json(response, 200, { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ['chamade'] });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(response, 200, {
        issuer: origin, authorization_endpoint: seen.authorizationEndpoint ?? `${origin}/authorize`, token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`, response_types_supported: ['code'],
        token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname === '/register') {
      seen.registrations++;
      const client = { ...JSON.parse(body), client_id: randomUUID() };
      clients.set(client.client_id, client);
      return json(response, 201, client);
    }
    if (url.pathname === '/authorize') {
      const asked = Object.fromEntries(url.searchParams);
      const back = new URL(asked.redirect_uri);
      if (!clients.get(asked.client_id)?.redirect_uris.includes(asked.redirect_uri) || asked.resource !== `${origin}/mcp`
        || asked.scope !== 'chamade' || asked.code_challenge_method !== 'S256') return json(response, 400, {});
      const code = randomUUID();
      codes.set(code, asked);
      back.search = new URLSearchParams(seen.denies ? { error: 'access_denied', error_description: '<b>no</b>', state: asked.state, iss: origin }
        : { code, state: asked.state, iss: origin });
      return response.writeHead(302, { location: back.href }).end();
    }
    if (url.pathname === '/token' && form.get('grant_type') === 'authorization_code') {
      const asked = codes.get(form.get('code'));
      codes.delete(form.get('code'));
      const challenge = createHash('sha256').update(form.get('code_verifier')).digest('base64url');
      if (asked?.code_challenge !== challenge) return json(response, 400, { error: 'invalid_grant' });
      return issue(response, asked.client_id);
    }
    if (url.pathname === '/token') {
      if (seen.cannotRenew) return response.writeHead(502).end('<h1>Bad gateway</h1>');
      seen.refreshes++;
      const token = refresh.get(form.get('refresh_token'));
      if (!token || token.served || token.clientId !== form.get('client_id')) {
        endAccess(); // As Chamade does: a refresh token shown twice ends the whole sign-in.
        return json(response, 400, { error: 'invalid_grant' });
      }
      token.served = true;
      return issue(response, token.clientId);
    }
    if (url.pathname !== '/mcp') return json(response, 404, {});
    if (seen.broken) return response.writeHead(502, { 'content-type': 'text/html' }).end('<h1>Bad gateway</h1>');
    if (!access.has(request.headers.authorization?.slice(7))) {
      return json(response, 401, {}, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="chamade"` });
    }
    const gone = new AbortController();
    response.on('close', () => gone.abort());
    if (request.headers['mcp-method'] === 'events/stream') {
      seen.streams++;
      streams.add(response);
      response.on('close', () => streams.delete(response));
    }
    // Avoid the SDK's Request.clone(): Node 24 can collect its weakly held abort controller.
    let parsedBody;
    try { parsedBody = JSON.parse(body); } catch {}
    const served = await mcp.fetch(new Request(url, {
      method: request.method, headers: request.headers, signal: gone.signal, ...(body && { body }),
    }), { parsedBody });
    response.writeHead(served.status, Object.fromEntries(served.headers));
    if (served.body) Readable.fromWeb(served.body).on('error', () => response.destroy()).pipe(response);
    else response.end();
  });
  await once(http.listen(port, '127.0.0.1'), 'listening');

  return {
    seen, streams, endAccess,
    url: `http://127.0.0.1:${http.address().port}/mcp`,
    expire: () => access.clear(),
    cut: () => { for (const stream of streams) stream.destroy(); },
    tell: (eventId, data) => waiting.emit({ eventId, data: { delivery_id: eventId, from: 'Eve', text: 'hello', ...data } }),
    close: () => { http.closeAllConnections(); http.close(); },
  };
}
