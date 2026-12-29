import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { chamade } from './chamade.js';
import { CODEX, computer, PROGRAM, subscribe, until } from './harness.js';

const TOKEN = { CHAMADE_CLIENT_TOKEN: 'chmd_given' };

async function world(t, options) {
  const server = await chamade(options);
  t.after(server.close);
  return { server, mine: computer(t) };
}

test('tools, results, errors and instructions pass unchanged, in both eras of the protocol', async (t) => {
  const { server, mine } = await world(t);
  for (const options of [{}, { versionNegotiation: { mode: { pin: '2026-07-28' } } }]) {
    const direct = new Client({ name: 'other', version: '0' }, options);
    await direct.connect(new StreamableHTTPClientTransport(new URL(server.url), { authProvider: { token: async () => 'chmd_given' } }));
    const bridged = await mine.start(server.url, { env: TOKEN, options });
    assert.equal(bridged.getNegotiatedProtocolVersion(), direct.getNegotiatedProtocolVersion());
    assert.equal(bridged.getInstructions(), 'You are Chamade\'s agent.');
    assert.deepEqual(bridged.getServerCapabilities(), direct.getServerCapabilities());
    assert.deepEqual(await bridged.listTools(), await direct.listTools());
    for (const name of ['chamade_next', 'chamade_reply']) {
      assert.deepEqual(await bridged.callTool({ name, arguments: {} }), await direct.callTool({ name, arguments: {} }));
    }
    const refusals = await Promise.all([bridged, direct].map((client) => client.callTool({ name: 'none', arguments: {} }).catch((error) => error)));
    assert.deepEqual([refusals[0].code, refusals[0].message], [refusals[1].code, refusals[1].message]);
    await direct.close();
  }
  assert.deepEqual(mine.browsed(), []);
});

test('a call the client gives up is given up at Chamade', async (t) => {
  const { server, mine } = await world(t);
  const client = await mine.start(server.url, { env: TOKEN });
  const asked = new AbortController();
  const call = client.callTool({ name: 'chamade_next', arguments: { wait: 60_000 } }, { signal: asked.signal });
  await until(() => server.seen.calls.includes('chamade_next'));
  asked.abort();
  await assert.rejects(call);
  await until(() => server.seen.calls.includes('given up'));
  assert.equal((await client.callTool({ name: 'chamade_next', arguments: {} })).structuredContent.idle, true);
});

test('Chamade away: each request gets its answer, and the next one after its return works', async (t) => {
  const { server, mine } = await world(t);
  const client = await mine.start(server.url, { env: TOKEN });
  server.seen.broken = true;
  await assert.rejects(client.callTool({ name: 'chamade_next', arguments: {} }), /Chamade answered with HTTP 502/);
  server.close();
  await assert.rejects(client.callTool({ name: 'chamade_next', arguments: {} }), /Chamade could not be reached \(ECONNREFUSED\)/);
  const back = await chamade({ port: new URL(server.url).port });
  t.after(back.close);
  assert.equal((await client.callTool({ name: 'chamade_next', arguments: {} })).structuredContent.idle, true);
});

test('a refused CHAMADE_CLIENT_TOKEN is said, and opens no browser', async (t) => {
  const { server, mine } = await world(t);
  const env = { CHAMADE_CLIENT_TOKEN: 'chmd_old' };
  await assert.rejects(mine.start(server.url, { env }), /Chamade refused CHAMADE_CLIENT_TOKEN/);
  const answer = await subscribe(await mine.start(server.url, { name: CODEX, env }));
  assert.deepEqual([answer.isError, answer.content[0].text], [true, 'Chamade refused CHAMADE_CLIENT_TOKEN.']);
  assert.equal(server.seen.registrations, 0);
});

test('the configuration of version 5 still works, and is told what changed', async (t) => {
  const { server, mine } = await world(t);
  const client = await mine.start(server.url, { env: { CHAMADE_API_KEY: 'chmd_secret_of_version_5' }, args: ['--stateful', server.url] });
  assert.equal((await client.listTools()).tools.length, 3);
  assert.match(client.said, /^CHAMADE_API_KEY is no longer used and can be removed: .*\n$/);
  assert.equal(mine.browsed().length, 1);
});

test('an argument that is no address is refused in one sentence', () => {
  for (const argument of ['agent', 'http://chamade.io/mcp', 'file:///etc/passwd']) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [PROGRAM, argument], { encoding: 'utf8' });
    assert.deepEqual([status, stdout], [2, '']);
    assert.equal(stderr, `"${argument}" is not the https address of a Chamade server, the only argument this program takes.\n`);
  }
});

test('it stops with its client, whatever is still open', async (t) => {
  const { server, mine } = await world(t);
  const program = spawn(process.execPath, [PROGRAM, server.url], { env: { ...mine.env, ...TOKEN } });
  let out = '';
  program.stdout.on('data', (chunk) => { out += chunk; });
  program.stdin.write('not json\n{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"chamade_next","arguments":{"wait":60000}}}\n');
  await until(() => server.seen.calls.includes('chamade_next'));
  program.stdin.end();
  assert.deepEqual(await once(program, 'exit'), [0, null]);
  assert.equal(out, '');
  await until(() => server.seen.calls.includes('given up'));
});
