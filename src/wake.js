// A Codex session that wakes when a message waits in Chamade: MCP Events (SEP-3415) on one side, `codex queue` on the other.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events';
import { IDENTITY, reason } from './common.js';
import { access } from './sign-in.js';

// A queued message reads as typed by the user: these sentences are fixed, and nothing of an event ever enters them.
const STEPS = 'Call chamade_next, answer the message with chamade_reply, then do what its result says next.';
const SUBSCRIBED = `This session is subscribed to Chamade. ${STEPS}`;
const WAITING = `A message is waiting in Chamade. ${STEPS}`;
const ENDED = 'Chamade no longer wakes this session. Tell the user, who may ask you to subscribe again.';

export const TOOL = {
  name: 'chamade_subscribe',
  title: 'Subscribe to Chamade',
  description: 'Call it when the user asks this session to subscribe to Chamade, or to stop. While on, this session wakes by '
    + 'itself when a message waits in Chamade, until Codex closes.',
  inputSchema: {
    type: 'object',
    properties: { on: { type: 'boolean', description: 'true to subscribe, false to stop.' },
      address: { type: 'string', description: 'The address the sign-in page gave to copy, only when it gave one.' } },
    required: ['on'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const run = promisify(execFile);

async function queue(thread, sentence) {
  // On Windows, npm installs codex as a script that only a shell starts. Tell cmd to search PATH without the current folder.
  const shell = process.platform === 'win32';
  try {
    await run('codex', ['queue', '--thread', thread, '--message', shell ? `"${sentence}"` : sentence], { shell, timeout: 30_000,
      ...(shell && { env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } }) });
  } catch (error) {
    const why = error.stderr?.trim() || error.message;
    // Codex starts this program without its own CODEX_HOME, unless its configuration passes it.
    const moved = /no rollout found/.test(why) && !process.env.CODEX_HOME
      ? '. If CODEX_HOME is set, add "CODEX_HOME" to env_vars under [mcp_servers.chamade] in its config.toml, then start Codex again' : '';
    throw new Error(`Codex did not take a message for this session: ${why}${moved}`);
  }
}

export class Wake {
  #server;
  #client; // The connection of the current subscription.
  #last = Promise.resolve();

  constructor(server) {
    this.#server = server;
  }

  /** Does what the session that calls the tool asks, and says so. One change at a time. */
  call({ arguments: { on } = {}, _meta: { threadId: thread } = {} }) {
    const done = this.#last.then(async () => {
      if (typeof on !== 'boolean') throw new Error('Say on: true to subscribe, on: false to stop.');
      if (!/^\w[\w-]*$/.test(thread ?? '')) throw new Error('This version of Codex does not say which session is calling. Update Codex.');
      await this.#stop();
      if (!on) return 'Chamade no longer wakes this session.';
      await this.#start(thread).catch(async (error) => {
        await this.#stop();
        throw error;
      });
      return 'Subscribed: this session wakes when a message waits in Chamade. End your turn now.';
    });
    this.#last = done.catch(() => {});
    return done;
  }

  async #start(thread) {
    const events = new EventsClientExtension();
    const client = this.#client = new Client(IDENTITY, {
      versionNegotiation: { mode: 'auto' }, extensions: [events],
    });
    await client.connect(new StreamableHTTPClientTransport(this.#server, access(this.#server.href)));
    const waiting = await events.subscribe({ name: 'message.waiting', delivery: 'push' });
    await queue(thread, SUBSCRIBED);
    this.#follow(client, waiting, thread);
  }

  async #follow(client, waiting, thread) {
    const log = (error) => console.error(reason(error));
    try {
      // The library reconnects after a cut, later and later and at random, and gives each event once.
      for await (const _ of waiting) await queue(thread, WAITING).catch(log);
    } catch (error) {
      if (this.#client !== client) return; // Stopped on purpose.
      log(error);
      await this.#stop();
      await queue(thread, ENDED).catch(log);
    }
  }

  async #stop() {
    const client = this.#client;
    this.#client = undefined;
    await client?.close();
  }
}
