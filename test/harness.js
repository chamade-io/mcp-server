// The program as Codex starts it, in a home of its own, with a scripted browser and a `codex` that writes down what it is told.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

export const CODEX = 'codex-mcp-client';
export const PROGRAM = fileURLToPath(new URL('../src/index.js', import.meta.url));

const BROWSER = `#!/usr/bin/env node
const { appendFileSync, readFileSync, statSync } = require('node:fs');
const { fileURLToPath } = require('node:url');
const written = (page) => appendFileSync(process.env.HOME + '/browser', JSON.stringify(page) + '\\n');
const file = fileURLToPath(process.argv[2]);
const html = readFileSync(file, 'utf8');
appendFileSync(process.env.HOME + '/opened', JSON.stringify({ argument: process.argv[2], html, mode: statSync(file).mode & 0o777 }) + '\\n');
const address = /<a href="([^"]+)"/.exec(html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
if (process.env.TEST_BROWSER === 'none') process.exit(3);
if (process.env.TEST_BROWSER === 'quiet') process.exit(0);
setTimeout(() => fetch(address).then((page) => page.text()).then(written), Number(process.env.TEST_BROWSER ?? 0));
`;
const QUEUE = `#!/usr/bin/env node
const { appendFileSync, existsSync } = require('node:fs');
if (existsSync(process.env.HOME + '/codex-refuses')) { console.error('Error: no rollout found for thread id'); process.exit(1); }
appendFileSync(process.env.HOME + '/queued', JSON.stringify(process.argv.slice(2)) + '\\n');
`;

export async function until(condition, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) {
    const value = condition();
    if (value) return value;
  }
  throw new Error(`Not within ${ms} ms: ${condition}`);
}

/** A person's computer. Everything it starts is stopped when the test ends. */
export function computer(t) {
  const home = mkdtempSync(join(tmpdir(), 'chamade-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  for (const [name, script] of [['xdg-open', BROWSER], ['open', BROWSER], ['codex', QUEUE]]) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
  symlinkSync(process.execPath, join(bin, 'node'));
  const started = [];
  t.after(async () => {
    await stop();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const stop = () => Promise.all(started.map((client) => client.close()));
  const lines = (name) => (existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8').trim().split('\n').map(JSON.parse) : []);

  return {
    home,
    file: join(home, '.chamade', 'sign-in.json'),
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    stop,
    browsed: () => lines('browser'),
    opened: () => lines('opened'),
    queued: () => lines('queued'),
    async start(url, { name = 'claude-code', env = {}, args = [url], options = {} } = {}) {
      const transport = new StdioClientTransport({
        command: process.execPath, args: [PROGRAM, ...args], env: { ...this.env, ...env }, stderr: 'pipe',
      });
      const client = new Client({ name, version: '0' }, options);
      client.said = '';
      transport.stderr.on('data', (chunk) => { client.said += chunk; });
      started.push(client);
      await client.connect(transport);
      return client;
    },
  };
}

export const subscribe = (client, on = true, threadId = '0199-thread') => client.callTool({
  name: 'chamade_subscribe', arguments: { on }, ...(threadId && { _meta: { threadId } }),
});
