import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { chamade } from './chamade.js';
import { CODEX, computer, subscribe, until } from './harness.js';

async function world(t) {
  const server = await chamade();
  t.after(server.close);
  const mine = computer(t);
  return { server, mine, kept: () => JSON.parse(readFileSync(mine.file, 'utf8'))[server.url] };
}

const next = (client) => client.callTool({ name: 'chamade_next', arguments: {} });

test('the browser signs in once, and the file is the user\'s alone', async (t) => {
  const { server, mine, kept } = await world(t);
  mkdirSync(join(mine.home, '.chamade'), { mode: 0o755 });
  const first = await mine.start(server.url);
  assert.equal((await next(first)).structuredContent.idle, true);
  await until(() => mine.browsed().length);
  assert.match(mine.browsed()[0], /^You are signed in to Chamade as Test persona\./);
  assert.equal(statSync(mine.file).mode & 0o777, 0o600);
  assert.equal(statSync(join(mine.home, '.chamade')).mode & 0o777, 0o700);
  const second = await mine.start(server.url);
  await next(second);
  assert.deepEqual([server.seen.registrations, mine.browsed().length], [1, 1]);
  assert.equal(server.seen.identities, 1);
  for (const secret of [kept().tokens.access_token, kept().tokens.refresh_token]) {
    assert.ok(secret);
    assert.ok(!(first.said + second.said).includes(secret));
  }
});

test('an expired token is renewed once for every session and request that needs it', async (t) => {
  const { server, mine, kept } = await world(t);
  const sessions = [await mine.start(server.url)];
  sessions.push(await mine.start(server.url), await mine.start(server.url));
  for (const round of [1, 2]) {
    const before = kept().tokens;
    server.expire();
    const answers = await Promise.all(sessions.flatMap((client) => [next(client), next(client), next(client)]));
    assert.ok(answers.every((answer) => answer.structuredContent.idle));
    assert.equal(server.seen.refreshes, round);
    assert.notEqual(kept().tokens.refresh_token, before.refresh_token);
  }
  assert.equal(statSync(mine.file).mode & 0o777, 0o600);
  assert.equal(mine.browsed().length, 1);
});

test('a lock left by a program that died holds nobody', async (t) => {
  const { server, mine } = await world(t);
  const client = await mine.start(server.url);
  const lock = join(mine.home, '.chamade', 'sign-in.lock');
  mkdirSync(lock);
  utimesSync(lock, new Date(0), new Date(0));
  server.expire();
  assert.equal((await next(client)).structuredContent.idle, true);
});

test('a sign-in that Chamade ended is made again', async (t) => {
  const { server, mine } = await world(t);
  const client = await mine.start(server.url);
  server.endAccess();
  assert.equal((await next(client)).structuredContent.idle, true);
  await until(() => mine.browsed().length === 2);
});

test('a renewal Chamade could not make keeps the sign-in, and opens no browser', async (t) => {
  const { server, mine, kept } = await world(t);
  const client = await mine.start(server.url);
  const before = kept();
  server.expire();
  server.seen.cannotRenew = true;
  await assert.rejects(next(client), /Chamade could not renew the sign-in\. Try again later\./);
  assert.deepEqual(kept(), before);
  server.seen.cannotRenew = false;
  assert.equal((await next(client)).structuredContent.idle, true);
  assert.equal(mine.browsed().length, 1);
});

test('a session that stopped waiting does not lose the sign-in', async (t) => {
  const { server, mine } = await world(t);
  const started = mine.start(server.url, { env: { TEST_BROWSER: '1500' } });
  await until(() => server.seen.registrations);
  await Promise.all([assert.rejects(started), mine.stop()]);
  await until(() => mine.browsed().length);
  assert.match(mine.browsed()[0], /^You are signed in to Chamade as Test persona\./);
  await next(await mine.start(server.url));
  assert.equal(server.seen.registrations, 1);
});

test('without a browser, the address is given and stays good', async (t) => {
  const { server, mine } = await world(t);
  const error = await mine.start(server.url, { env: { TEST_BROWSER: 'none' } }).catch((refused) => refused);
  assert.match(error.message, /if the page gives an address to copy, give it back here/);
  assert.doesNotMatch(error.message, /curl/);
  const address = /: (http\S+)$/.exec(error.message)[1];
  assert.match(await (await fetch(address)).text(), /^You are signed in to Chamade as Test persona\./);
  assert.equal((await next(await mine.start(server.url))).structuredContent.idle, true);
});

test('a browser still awaiting a return gives the address to the agent', async (t) => {
  const { server, mine } = await world(t);
  const log = join(mine.home, 'notice-timers');
  const shorten = `import {appendFileSync} from 'node:fs';
    const original = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      const notice = ms === 20000 && fn.name === 'show';
      const timer = original(fn, notice ? 150 : ms, ...args);
      if (notice) queueMicrotask(() => appendFileSync(${JSON.stringify(log)}, String(timer.hasRef())));
      return timer;
    };`;
  const client = await mine.start(server.url, { name: CODEX, env: { TEST_BROWSER: 'quiet',
    NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(shorten) } });
  const first = await subscribe(client);
  const second = await subscribe(client);
  assert.equal(first.content[0].text, second.content[0].text);
  assert.match(first.content[0].text, /^Open this address to sign in to Chamade/);
  assert.equal(readFileSync(log, 'utf8'), 'false');
  const address = first.content[0].text.split(' ').at(-1);
  assert.match(await (await fetch(address)).text(), /^You are signed in to Chamade as Test persona\./);
  await client.listTools();
  assert.equal((await next(client)).structuredContent.idle, true);
  assert.equal(server.seen.registrations, 1);
});

test('an address already shown is printed once while the return stays awaited', async (t) => {
  const { server, mine } = await world(t);
  const shorten = `const original = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => original(fn, ms === 20000 && fn.name === 'show' ? 200 : ms, ...args);`;
  const program = spawn(process.execPath, [fileURLToPath(new URL('../src/sign-in.js', import.meta.url)), server.url], {
    env: { ...mine.env, TEST_BROWSER: 'none', NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(shorten) },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => program.kill());
  let said = '';
  program.stdout.on('data', (data) => { said += data; });
  const exited = once(program, 'exit');
  await until(() => said.includes('http'));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(said.match(/Open this address/g).length, 1);
  assert.match(await (await fetch(said.split(' ').at(-1))).text(), /^You are signed in to Chamade as Test persona\./);
  assert.equal((await exited)[0], 0);
});

for (const state of [{ persona: null }, { personaUnreadable: true }]) {
  test(`saved sign-in with an unreadable persona: ${Object.keys(state)[0]}`, async (t) => {
    const { server, mine, kept } = await world(t);
    Object.assign(server.seen, state);
    const client = await mine.start(server.url);
    await until(() => mine.browsed().length);
    assert.match(mine.browsed()[0], /^You are signed in to Chamade, but the persona could not be read\./);
    assert.ok(kept().tokens.access_token);
    assert.equal((await next(client)).structuredContent.idle, true);
  });
}

test('Codex starts before the sign-in, and has every tool when it is made in time', async (t) => {
  const { server, mine } = await world(t);
  const client = await mine.start(server.url, { name: CODEX, env: { TEST_BROWSER: '700' } });
  assert.deepEqual(mine.browsed(), []);
  assert.equal((await client.listTools()).tools.length, 4);
  assert.equal((await next(client)).structuredContent.idle, true);
  assert.equal(server.seen.registrations, 1);
});

test('Codex that starts without a sign-in has the one tool that says what to do', async (t) => {
  const { server, mine } = await world(t);
  const client = await mine.start(server.url, { name: CODEX, env: { TEST_BROWSER: 'none' } });
  assert.match(client.getInstructions(), /call chamade_subscribe, which says what to do/);
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ['chamade_subscribe']);
  const address = /^Open this address to sign in to Chamade, then try again;.*: (http\S+)$/;
  const [first, second] = [await subscribe(client), await subscribe(client)];
  assert.equal(first.content[0].text, second.content[0].text);
  await fetch(address.exec(first.content[0].text)[1]);
  const signed = await subscribe(client);
  assert.deepEqual([signed.isError, signed.content[0].text], [true,
    'You are signed in to Chamade, but this session started without its tools. Tell the user to start Codex again.']);
  assert.equal((await (await mine.start(server.url, { name: CODEX })).listTools()).tools.length, 4);
  assert.equal((await client.listTools()).tools.length, 4);
  assert.match((await subscribe(client)).content[0].text, /^Subscribed:/);
  assert.deepEqual([server.seen.registrations, mine.queued().length], [1, 1]);
});

test('a refusal at the browser is said, and nothing of what came back is shown', async (t) => {
  const { server, mine } = await world(t);
  server.seen.denies = true;
  await assert.rejects(mine.start(server.url), /The sign-in to Chamade did not finish\. Try again\./);
  await until(() => mine.browsed().length);
  assert.deepEqual(mine.browsed(), ['The Chamade sign-in could not be completed. Close this page, and try again from your agent.']);
});

test('a callback that is not the one awaited changes nothing', async (t) => {
  const { server, mine } = await world(t);
  const error = await mine.start(server.url, { env: { TEST_BROWSER: 'none' } }).catch((refused) => refused);
  const address = new URL(error.message.split(' ').at(-1));
  const forged = new URL(address.searchParams.get('redirect_uri'));
  forged.search = '?code=stolen&state=guess';
  assert.equal((await fetch(forged)).status, 404);
  assert.match(await (await fetch(address)).text(), /^You are signed in to Chamade as Test persona\./);
});

test('a file that cannot be read is a sign-in to make', async (t) => {
  const { server, mine } = await world(t);
  mkdirSync(join(mine.home, '.chamade'));
  writeFileSync(mine.file, '{"half');
  chmodSync(mine.file, 0o644);
  await next(await mine.start(server.url));
  assert.equal(statSync(mine.file).mode & 0o777, 0o600);
});

test('Codex gives back the copied return address and finishes signing in', async (t) => {
  const { server, mine } = await world(t);
  const client = await mine.start(server.url, { name: CODEX, env: { TEST_BROWSER: 'none' } });
  const tool = (await client.listTools()).tools.find((tool) => tool.name === 'chamade_subscribe');
  assert.equal(tool.inputSchema.properties.address.type, 'string');
  assert.match(tool.inputSchema.properties.address.description, /only when it gave one/);
  const notice = await subscribe(client);
  const page = await fetch(notice.content[0].text.split(' ').at(-1), { redirect: 'manual' });
  const address = page.headers.get('location');
  assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/callback\?/);
  const signed = await client.callTool({ name: 'chamade_subscribe', arguments: { on: true, address } });
  assert.match(signed.content[0].text, /^You are signed in to Chamade/);
  await client.listTools();
  assert.equal((await next(client)).structuredContent.idle, true);
  assert.match((await subscribe(client)).content[0].text, /^Subscribed:/);
  assert.equal(server.seen.registrations, 1);
});

test('foreign hosts, ports and paths are refused before any fetch', async (t) => {
  const { server, mine } = await world(t);
  const log = join(mine.home, 'fetches');
  const record = `import {appendFileSync} from 'node:fs';
    const original = globalThis.fetch;
    globalThis.fetch = (...args) => {appendFileSync(${JSON.stringify(log)}, String(args[0])+'\\n'); return original(...args);};`;
  const client = await mine.start(server.url, { name: CODEX, env: { TEST_BROWSER: 'none',
    NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(record) } });
  const notice = await subscribe(client);
  const page = new URL(notice.content[0].text.split(' ').at(-1));
  const back = new URL(page.searchParams.get('redirect_uri'));
  back.search = '?code=unused&state=unused';
  for (const change of [{ hostname: 'localhost' }, { port: new URL(server.url).port }, { pathname: '/other' }]) {
    const address = Object.assign(new URL(back), change).href;
    const before = readFileSync(log, 'utf8');
    const refused = await client.callTool({ name: 'chamade_subscribe', arguments: { on: true, address } });
    assert.equal(refused.isError, true);
    assert.equal(refused.content[0].text, 'Give only the return address this Chamade sign-in page gave to copy.');
    assert.equal(readFileSync(log, 'utf8'), before);
  }
});


test('the browser receives only a private local file, escaped and removed after success', async (t) => {
  const { server, mine } = await world(t);
  await mine.start(server.url);
  await until(() => mine.browsed().length);
  const opened = mine.opened()[0];
  assert.match(opened.argument, /^file:/);
  assert.equal(opened.mode, 0o600);
  assert.equal(statSync(join(mine.home, '.chamade')).mode & 0o777, 0o700);
  assert.match(opened.html, /http-equiv="refresh"/);
  assert.match(opened.html, /&amp;/);
  await until(() => !existsSync(fileURLToPath(opened.argument)));
  assert.equal(readdirSync(join(mine.home, '.chamade')).filter((name) => name.endsWith('.html')).length, 0);
});

test('a refused sign-in also removes the browser file', async (t) => {
  const { server, mine } = await world(t);
  server.seen.denies = true;
  await assert.rejects(mine.start(server.url));
  await until(() => mine.opened().length);
  await until(() => !existsSync(fileURLToPath(mine.opened()[0].argument)));
});

test('an unreadable local request returns 404 and the awaited sign-in still works', async (t) => {
  const { server, mine } = await world(t);
  const error = await mine.start(server.url, { env: { TEST_BROWSER: 'none' } }).catch((e) => e);
  const address = new URL(error.message.split(' ').at(-1));
  const callback = new URL(address.searchParams.get('redirect_uri'));
  const status = await new Promise((resolve, reject) => {
    const req = request({ hostname: callback.hostname, port: callback.port, path: '//' }, (res) => {
      res.resume(); resolve(res.statusCode);
    });
    req.on('error', reject).end();
  });
  assert.equal(status, 404);
  assert.match(await (await fetch(address)).text(), /^You are signed in to Chamade as Test persona\./);
});

for (const address of ['http://example.test/authorize', 'file:///tmp/authorize', 'javascript:alert(1)']) {
  test(`the authorization address is refused before opening a browser: ${address}`, async (t) => {
    const { server, mine } = await world(t);
    server.seen.authorizationEndpoint = address;
    await assert.rejects(mine.start(server.url), /sign-in address must use https/);
    assert.deepEqual(mine.opened(), []);
  });
}


for (const end of ['timeout', 'SIGTERM']) {
  test(`the private browser file is removed on ${end}`, async (t) => {
    const { server, mine } = await world(t);
    const shorten = `const original = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => original(fn, ms === 600000 ? 1000 : ms, ...args);`;
    const program = spawn(process.execPath, [fileURLToPath(new URL('../src/sign-in.js', import.meta.url)), server.url], {
      env: { ...mine.env, TEST_BROWSER: 'none',
        NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(shorten) }, stdio: 'ignore',
    });
    const exited = once(program, 'exit');
    t.after(() => program.kill());
    await until(() => mine.opened().length);
    const file = fileURLToPath(mine.opened()[0].argument);
    assert.equal(existsSync(file), true);
    if (end === 'SIGTERM') program.kill('SIGTERM');
    await exited;
    assert.equal(existsSync(file), false);
  });
}
