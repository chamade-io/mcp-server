// Who this computer is to Chamade: a sign-in made once in the browser, kept in one private file, renewed by itself.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  Client, OAuthError, OAuthErrorCode, refreshAuthorization, StreamableHTTPClientTransport, UnauthorizedError,
} from '@modelcontextprotocol/client';
import { IDENTITY } from './common.js';

const PROGRAM = fileURLToPath(import.meta.url);
const FOLDER = join(homedir(), '.chamade');
const FILE = join(FOLDER, 'sign-in.json');
const LOCK = join(FOLDER, 'sign-in.lock');
const RENEWAL_MS = 20_000;
const ABANDONED_MS = 30_000; // Longer than a renewal: whoever held the lock is gone.
const SIGN_IN_MS = 10 * 60_000;
const ADDRESS_ERROR = 'The Chamade sign-in address must use https (or http on 127.0.0.1/localhost for development).';
const OVER = [OAuthErrorCode.InvalidGrant, OAuthErrorCode.InvalidClient, OAuthErrorCode.UnauthorizedClient];

function kept() {
  try {
    return JSON.parse(readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
}

function keep(server, signIn) {
  writeFileSync(`${FILE}.new`, JSON.stringify({ ...kept(), [server]: signIn }), { mode: 0o600 });
  renameSync(`${FILE}.new`, FILE);
}

/** One program at a time changes the file: a refresh token serves once, and several sessions share it. */
async function locked(work) {
  const release = () => rmSync(LOCK, { recursive: true, force: true });
  mkdirSync(FOLDER, { recursive: true });
  chmodSync(FOLDER, 0o700);
  for (;;) {
    try {
      mkdirSync(LOCK);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const since = statSync(LOCK, { throwIfNoEntry: false })?.mtimeMs;
    if (since < Date.now() - ABANDONED_MS) release();
    else await sleep(50);
  }
  try {
    return await work();
  } finally {
    release();
  }
}

/** Whether another token than the refused one is there now, renewed here or by another session. */
const renewed = (server, refused) => locked(async () => {
  const { client, discovery, tokens } = kept()[server] ?? {};
  if (!tokens) return false;
  if (tokens.access_token !== refused) return true;
  const signal = AbortSignal.timeout(RENEWAL_MS);
  try {
    const fresh = await refreshAuthorization(discovery.authorizationServerUrl, {
      metadata: discovery.authorizationServerMetadata,
      clientInformation: client,
      refreshToken: tokens.refresh_token,
      resource: discovery.resourceMetadata?.resource,
      fetchFn: (url, init) => fetch(url, { ...init, signal }),
    });
    keep(server, { client, discovery, tokens: fresh });
    return true;
  } catch (error) {
    if (!(error instanceof OAuthError && OVER.includes(error.code))) throw new Error('Chamade could not renew the sign-in. Try again later.');
    keep(server, undefined);
    return false;
  }
});

/** What a connection to Chamade needs to be let in. Without anybody signed in, it fails with an UnauthorizedError. */
export function access(server) {
  const given = process.env.CHAMADE_CLIENT_TOKEN;
  const shown = new WeakMap(); // The token each response is about: others may have been renewed since.
  return {
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      shown.set(response, new Headers(init.headers).get('authorization')?.slice('Bearer '.length));
      return response;
    },
    authProvider: {
      token: async () => given || kept()[server]?.tokens.access_token,
      onUnauthorized: async ({ response }) => {
        if (given || !(await renewed(server, shown.get(response)))) throw new UnauthorizedError('Nobody is signed in to Chamade.');
      },
    },
  };
}

let underWay; // The sign-in this program asked for, until its browser or its time is over.
let returning;
let browserPage;
let browserNotice;
const clearBrowserPage = () => { if (browserPage) rmSync(browserPage, { force: true }); };

/**
 * Signs in with the browser, or fails with the address to open in one. It runs in a program of its own: Codex may stop
 * this one before the person is done.
 */
export async function signIn(server, address) {
  if (process.env.CHAMADE_CLIENT_TOKEN) throw new Error('Chamade refused CHAMADE_CLIENT_TOKEN.');
  if (address !== undefined) {
    if (!returning || typeof address !== 'string' || !address.startsWith(returning + '?')) {
      throw new Error('Give only the return address this Chamade sign-in page gave to copy.');
    }
    if (!(await fetch(address, { redirect: 'error' })).ok) throw new Error('Chamade could not finish that sign-in. Try again.');
    return;
  }
  if (!underWay) {
    const program = spawn(process.execPath, [PROGRAM, server], { detached: true, stdio: ['ignore', 'pipe', 'ignore', 'ipc'], windowsHide: true });
    program.on('message', (address) => { returning = address; });
    const told = once(program.stdout, 'data').then(([sentence]) => { throw new Error(sentence); });
    program.on('close', () => { underWay = returning = undefined; });
    underWay = Promise.race([told, once(program, 'close')]);
  }
  return underWay;
}

function signInAddress(address) {
  let url;
  try { url = new URL(address); } catch {}
  if (url?.protocol !== 'https:' && !(url?.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) {
    throw new Error(ADDRESS_ERROR);
  }
  return url;
}

async function openBrowser(address) {
  const url = signInAddress(address);
  const escaped = url.href.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  browserPage = join(FOLDER, `sign-in-${randomUUID()}.html`);
  await locked(async () => writeFileSync(browserPage,
    `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escaped}"><a href="${escaped}">Sign in to Chamade</a>`,
    { mode: 0o600, flag: 'wx' }));
  const [command, ...before] = {
    darwin: ['open'], win32: [win32.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler'],
  }[process.platform] ?? ['xdg-open'];
  const browser = spawn(command, [...before, pathToFileURL(browserPage).href], { stdio: 'ignore' });
  let shown = false;
  const show = () => {
    if (shown) return;
    shown = true;
    process.stdout.write(`Open this address to sign in to Chamade, then try again; if the page gives an address to copy, give it back here: ${address}`);
  };
  browserNotice = setTimeout(show, 20_000);
  browserNotice.unref();
  browser.on('error', show);
  browser.on('exit', (code) => code && show());
}

async function browse(server) {
  const state = randomUUID();
  const callback = createServer((request, response) => {
    let url;
    try { url = new URL(request.url, 'http://127.0.0.1'); } catch { response.writeHead(404).end(); return; }
    const { pathname, searchParams } = url;
    if (pathname === '/callback' && searchParams.get('state') === state) callback.emit('back', searchParams, response);
    else response.writeHead(404).end();
  });
  const returned = once(callback, 'back');
  await once(callback.listen(0, '127.0.0.1'), 'listening');
  const redirectUrl = `http://127.0.0.1:${callback.address().port}/callback`;
  process.send?.(redirectUrl, () => {});
  const made = {};
  let verifier;
  const transport = new StreamableHTTPClientTransport(new URL(server), {
    authProvider: {
      redirectUrl,
      clientMetadata: { client_name: 'Chamade on this computer', redirect_uris: [redirectUrl], token_endpoint_auth_method: 'none' },
      state: () => state,
      clientInformation: () => made.client,
      saveClientInformation: (client) => { made.client = client; },
      discoveryState: () => made.discovery,
      saveDiscoveryState: (discovery) => { made.discovery = discovery; },
      codeVerifier: () => verifier,
      saveCodeVerifier: (value) => { verifier = value; },
      tokens: () => undefined,
      saveTokens: (tokens) => locked(() => keep(server, { ...made, tokens })),
      redirectToAuthorization: openBrowser,
    },
  });
  await new Client(IDENTITY).connect(transport).catch((error) => {
    if (error.issues?.some((issue) => issue.path?.[0] === 'authorization_endpoint')) throw new Error(ADDRESS_ERROR);
    if (!(error instanceof UnauthorizedError)) throw error;
  });
  const [searchParams, response] = await returned;
  clearTimeout(browserNotice);
  const page = (sentence) => once(response.setHeader('content-type', 'text/plain; charset=utf-8').end(sentence), 'close');
  const client = new Client(IDENTITY);
  let signedIn = false;
  try {
    await transport.finishAuth(searchParams);
    signedIn = true;
    await client.connect(new StreamableHTTPClientTransport(new URL(server), access(server)));
    const result = await client.callTool({ name: 'chamade_agent_list', arguments: { limit: 1 } });
    const body = result.structuredContent ?? JSON.parse(result.content[0].text);
    const persona = body.self?.name;
    if (typeof persona !== 'string' || !persona) throw new Error('Chamade could not identify the signed-in persona.');
    await page(`You are signed in to Chamade as ${persona}. Close this page, and go back to your agent. If it stopped waiting, start it again.`);
  } catch (error) {
    await page(signedIn
      ? 'You are signed in to Chamade, but the persona could not be read. Close this page, and go back to your agent.'
      : 'The Chamade sign-in could not be completed. Close this page, and try again from your agent.');
    if (!signedIn) throw error;
  } finally { await client.close(); }
}

if (process.argv[1] === PROGRAM) {
  process.on('exit', clearBrowserPage);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit());
  process.stdout.on('error', () => {}); // The session that asked may be gone.
  setTimeout(() => process.exit(), SIGN_IN_MS);
  await browse(process.argv[2]).catch((error) => process.stdout.write(error.message === ADDRESS_ERROR ? ADDRESS_ERROR : 'The sign-in to Chamade did not finish. Try again.'))
    .finally(clearBrowserPage);
  process.exit();
}
