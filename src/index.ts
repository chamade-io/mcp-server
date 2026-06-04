#!/usr/bin/env node
/**
 * @chamade/mcp-server v4 — thin stdio → HTTP shim
 *
 * Chamade's MCP server is hosted at https://mcp.chamade.io/mcp/
 * (Streamable HTTP). This package is a stdio shim that spawns
 * `mcp-remote` under the hood to bridge a local stdio MCP client
 * (Claude Desktop, Claude Code, Cursor, Windsurf, …) to the hosted
 * HTTP endpoint.
 *
 * Why a shim instead of a native stdio server: the hosted HTTP MCP
 * is the single source of truth. Every tool, every resource, every
 * push event lives there. Keeping a parallel stdio implementation
 * would immediately drift, so the shim simply forwards.
 *
 * v4 picks up the channels → agents wire rename + event payload v2
 * + explicit-target XML tags + auto-MCP attachment automatically:
 * the shim doesn't touch the wire content, the hosted server emits
 * the new shapes. See the parent repo's docs/AGENTS.md for full
 * details.
 *
 * Config contract (unchanged so existing .mcp.json files keep
 * working with no modification beyond a version bump):
 *
 *   {
 *     "chamade": {
 *       "command": "npx",
 *       "args": ["-y", "@chamade/mcp-server@4"],
 *       "env": {
 *         "CHAMADE_API_KEY": "chmd_...",
 *         "CHAMADE_URL": "https://chamade.io"        // optional
 *       }
 *     }
 *   }
 *
 * The legacy `--channel` CLI flag is silently accepted for v2.x
 * compat; push mode is always on because the HTTP server declares
 * the `experimental.claude/channel` capability and Claude Code
 * clients pick it up automatically during the initialize handshake.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// ---------------------------------------------------------------------------
// Exported pure helpers (unit-tested in test/run.ts)
// ---------------------------------------------------------------------------

/**
 * Map a Chamade instance URL to its hosted MCP HTTP endpoint.
 *
 * - https://chamade.io           → https://mcp.chamade.io/mcp/
 * - https://dev.chamade.io       → https://mcp.dev.chamade.io/mcp/
 * - http://localhost:8093        → http://localhost:8093/mcp/   (same host)
 * - http://127.0.0.1:8093        → http://127.0.0.1:8093/mcp/   (same host)
 * - https://example.com          → https://mcp.example.com/mcp/ (convention)
 *
 * If CHAMADE_MCP_URL is set, it overrides everything.
 */
export function deriveMcpUrl(chamadeUrl: string, mcpUrlOverride?: string): string {
  if (mcpUrlOverride && mcpUrlOverride.trim()) {
    return mcpUrlOverride.trim();
  }
  const cleaned = chamadeUrl.replace(/\/$/, '');
  let u: URL;
  try {
    u = new URL(cleaned);
  } catch {
    throw new Error(`invalid CHAMADE_URL: ${chamadeUrl}`);
  }
  // Local development: no subdomain split — hit the same host with /mcp/
  if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
    return `${cleaned}/mcp/`;
  }
  // Production / dev convention: mcp.<host>/mcp/
  return `${u.protocol}//mcp.${u.hostname}/mcp/`;
}

/**
 * Append the `?stateful` opt-in query param to an MCP URL if not
 * already present. Preserves any existing params.
 *
 * The server treats presence of the `stateful` key alone as the
 * signal (value is ignored), so we emit the shortest form.
 */
export function withStateful(mcpUrl: string): string {
  try {
    const u = new URL(mcpUrl);
    if (!u.searchParams.has('stateful')) {
      u.searchParams.set('stateful', '');
    }
    // URL serializes `?stateful=` with the trailing `=`; rewrite to
    // the bare `?stateful` form for readability in logs / debug.
    return u.toString().replace(/([?&])stateful=(?=&|$)/, '$1stateful');
  } catch {
    return mcpUrl;
  }
}

/**
 * Validate CHAMADE_API_KEY. Returns { ok: true } on a real key,
 * { ok: false, reason } on anything that looks like an unfilled
 * placeholder or a missing key.
 *
 * Without a valid key, mcp-remote silently falls back to OAuth via
 * Dynamic Client Registration — the shim would appear to start, then
 * loop on refresh-and-revoke against an endpoint that never honored
 * its registration (one real user hit 2168 retries before giving up).
 * Fail-fast at the shim layer so the misconfig is obvious.
 *
 * Real keys are `chmd_` + secrets.token_urlsafe(32), which produces 43
 * characters in the [A-Za-z0-9_-] alphabet. We require ≥ 40 of those
 * characters after the prefix to leave headroom for any future bump.
 */
export type ApiKeyValidation =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'placeholder' | 'malformed' };

const REAL_KEY_RE = /^chmd_[A-Za-z0-9_-]{40,}$/;

// Common placeholder shapes copy-pasted from docs/READMEs/example configs
// by users (and LLMs) who forget to substitute their actual key. Matched
// case-insensitively after the `chmd_` prefix.
const PLACEHOLDER_TAILS = [
  '...',          // chmd_...
  '*',            // chmd_*
  'your_key',     // chmd_your_key, chmd_your_key_here
  'your-key',
  'your_api_key',
  'your-api-key',
  'yourkey',
  'yourapikey',
  'placeholder',
  'example',
  'changeme',
  'todo',
  'tbd',
  'xxx',
  'fixme',
  'fill_me_in',
];

export function validateApiKey(rawKey: string | undefined | null): ApiKeyValidation {
  const key = (rawKey ?? '').trim();
  if (!key) return { ok: false, reason: 'missing' };

  if (!key.startsWith('chmd_')) return { ok: false, reason: 'malformed' };

  const tail = key.slice('chmd_'.length).toLowerCase();
  // Reject obvious placeholder patterns. "X...X", "X____X", etc — anything
  // that's mostly a repeated marker char rather than entropy.
  if (
    /^x+$/.test(tail) ||                          // chmd_xxxxx
    /^x[\.\-_]*\.{2,}[\.\-_]*x$/.test(tail) ||    // chmd_x...x (the canonical doc placeholder)
    /^[\.\-_]{3,}$/.test(tail)                     // chmd_---, chmd_..., chmd____
  ) {
    return { ok: false, reason: 'placeholder' };
  }
  for (const needle of PLACEHOLDER_TAILS) {
    if (tail === needle) return { ok: false, reason: 'placeholder' };
    if (tail.startsWith(needle + '_') || tail.startsWith(needle + '-')) {
      return { ok: false, reason: 'placeholder' };
    }
    if (tail.endsWith('_' + needle) || tail.endsWith('-' + needle)) {
      return { ok: false, reason: 'placeholder' };
    }
  }

  if (!REAL_KEY_RE.test(key)) return { ok: false, reason: 'malformed' };
  return { ok: true };
}

/**
 * Build the mcp-remote CLI argv from a resolved MCP URL + bearer token.
 * Pure function — no side effects, unit-testable.
 */
export function buildRemoteArgs(mcpUrl: string, apiKey: string): string[] {
  const args = [
    mcpUrl,
    '--transport', 'http-only',
    '--header', `Authorization:Bearer ${apiKey}`,
  ];
  if (mcpUrl.startsWith('http://')) {
    args.push('--allow-http');
  }
  return args;
}

// ---------------------------------------------------------------------------
// Main — only runs when this file is invoked directly (not during tests)
// ---------------------------------------------------------------------------

function main(): void {
  const rawArgs = process.argv.slice(2);

  // --e2ee-local short-circuits the whole mcp-remote pipeline and serves
  // a local stdio MCP server with just the E2EE tools. The main Chamade
  // server stays on the hosted HTTP endpoint (start it as a separate
  // MCP entry in .mcp.json). Keys never leave the host, so hosting these
  // tools on mcp.chamade.io is a non-starter — docs/E2EE.md §1.
  if (rawArgs.includes('--e2ee-local')) {
    // Lazy import: don't pay the libsodium WASM load on the normal path.
    import('./e2ee/server.js').then((m) => m.runE2eeServer()).catch((e) => {
      console.error(`[chamade-mcp] e2ee server failed to start: ${e?.stack || e}`);
      process.exit(1);
    });
    return;
  }

  const CHAMADE_URL = (process.env.CHAMADE_URL || 'https://chamade.io').replace(/\/$/, '');
  const API_KEY = process.env.CHAMADE_API_KEY || '';
  const MCP_URL_OVERRIDE = process.env.CHAMADE_MCP_URL || '';

  const keyCheck = validateApiKey(API_KEY);
  if (!keyCheck.ok) {
    // Echo enough about the parsed value to debug copy-paste mistakes
    // (truncated env, wrong env var, placeholder forgotten) without
    // leaking a real key into logs. Length is the most useful single
    // datapoint when the value is empty or truncated.
    const trimmed = (API_KEY ?? '').trim();
    const safePrefix = trimmed
      ? `${trimmed.slice(0, 9)}…  (length=${trimmed.length})`
      : '<empty>';
    let why: string;
    switch (keyCheck.reason) {
      case 'missing':
        why = 'CHAMADE_API_KEY is missing or empty.';
        break;
      case 'placeholder':
        why = `CHAMADE_API_KEY looks like an unfilled placeholder: ${safePrefix}`;
        break;
      case 'malformed':
        why = `CHAMADE_API_KEY does not match the expected chmd_… shape: ${safePrefix}`;
        break;
    }
    console.error(
      `[chamade-mcp] ${why}\n` +
      `[chamade-mcp] Generate a real one at https://chamade.io/dashboard → API keys\n` +
      `[chamade-mcp] (refusing to fall back to OAuth — mcp-remote loops indefinitely on that path)`
    );
    process.exit(1);
  }

  // CLI flag parsing. Accept `--stateful` as an opt-in for the
  // hosted server's persistent-session mode (push notifications on
  // `notifications/claude/channel`); without it the server falls
  // back to stateless per-request transport which is restart-proof
  // but push-less. Legacy `--channel` alias kept for v2.x compat —
  // same semantic on the wire.
  const wantsStateful = rawArgs.includes('--stateful') || rawArgs.includes('--channel');
  const unknownArgs = rawArgs.filter(
    a => a !== '--stateful' && a !== '--channel' && a !== '--e2ee-local'
  );
  if (unknownArgs.length > 0) {
    console.error(
      `[chamade-mcp] ignoring unexpected CLI args: ${unknownArgs.join(' ')}`
    );
  }

  let mcpUrl: string;
  try {
    mcpUrl = deriveMcpUrl(CHAMADE_URL, MCP_URL_OVERRIDE);
    if (wantsStateful) {
      mcpUrl = withStateful(mcpUrl);
    }
  } catch (e) {
    console.error(`[chamade-mcp] ${(e as Error).message}`);
    process.exit(1);
  }

  // Resolve mcp-remote's bin from our own node_modules so we don't pay
  // the `npx -y` bootstrap cost on every cold start.
  const require = createRequire(import.meta.url);
  let mcpRemoteBin: string;
  try {
    const mcpRemotePkg = require.resolve('mcp-remote/package.json');
    mcpRemoteBin = join(dirname(mcpRemotePkg), 'dist', 'proxy.js');
  } catch (e) {
    console.error(
      '[chamade-mcp] mcp-remote dependency missing — reinstall @chamade/mcp-server'
    );
    process.exit(1);
  }

  const remoteArgs = [mcpRemoteBin, ...buildRemoteArgs(mcpUrl, API_KEY)];

  // Log to stderr (stdout is the MCP transport, stdin/stdout must stay clean)
  console.error(`[chamade-mcp] bridging stdio → ${mcpUrl}`);

  const child = spawn(process.execPath, remoteArgs, {
    stdio: ['inherit', 'inherit', 'inherit'],
    env: process.env,
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      // Re-raise the signal so the parent observes the same exit cause
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });

  child.on('error', (err) => {
    console.error(`[chamade-mcp] failed to spawn mcp-remote: ${err.message}`);
    process.exit(1);
  });

  // Forward termination signals to the child so Ctrl+C cleans up fast
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => {
      child.kill(sig);
    });
  }
}

// Run main only when invoked as a script (not when imported by tests)
const isMain = import.meta.url === `file://${process.argv[1]}`
  || process.argv[1]?.endsWith('chamade-mcp')
  || process.argv[1]?.endsWith('dist/index.js');

if (isMain) {
  main();
}
