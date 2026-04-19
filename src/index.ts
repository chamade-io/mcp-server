#!/usr/bin/env node
/**
 * @chamade/mcp-server v3 — thin stdio → HTTP shim
 *
 * Chamade's MCP server is now hosted at https://mcp.chamade.io/mcp/
 * (Streamable HTTP). This package is a backwards-compat shim: it reads
 * the same env vars as v2.x (CHAMADE_URL, CHAMADE_API_KEY) and spawns
 * `mcp-remote` under the hood to bridge a local stdio MCP client
 * (Claude Desktop, Claude Code, Cursor, Windsurf, …) to the hosted
 * HTTP endpoint.
 *
 * Why a shim instead of updating v2's native stdio implementation in
 * place: the hosted HTTP MCP is now the single source of truth. Every
 * tool, every resource, every push event lives there. Keeping a second
 * stdio implementation in parallel would immediately drift — so v3
 * erases the native stdio server entirely and forwards.
 *
 * Config contract (unchanged from v2.x so existing .mcp.json files
 * keep working with no modification beyond a version bump):
 *
 *   {
 *     "chamade": {
 *       "command": "npx",
 *       "args": ["-y", "@chamade/mcp-server@3"],
 *       "env": {
 *         "CHAMADE_API_KEY": "chmd_...",
 *         "CHAMADE_URL": "https://chamade.io"        // optional
 *       }
 *     }
 *   }
 *
 * The legacy `--channel` CLI flag is silently accepted for v2.x
 * compat; channel mode is always on in v3 because the HTTP server
 * declares the `experimental.claude/channel` capability and Claude
 * Code clients pick it up automatically during the initialize
 * handshake.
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
  const CHAMADE_URL = (process.env.CHAMADE_URL || 'https://chamade.io').replace(/\/$/, '');
  const API_KEY = process.env.CHAMADE_API_KEY || '';
  const MCP_URL_OVERRIDE = process.env.CHAMADE_MCP_URL || '';

  if (!API_KEY) {
    console.error(
      '[chamade-mcp] CHAMADE_API_KEY is required.\n' +
      '[chamade-mcp] Get one at https://chamade.io/dashboard'
    );
    process.exit(1);
  }

  // CLI flag parsing. Accept `--stateful` as an opt-in for the
  // hosted server's persistent-session mode (push notifications on
  // `notifications/claude/channel`); without it the server falls
  // back to stateless per-request transport which is restart-proof
  // but push-less. Legacy `--channel` alias kept for v2.x compat —
  // same semantic on the wire.
  const rawArgs = process.argv.slice(2);
  const wantsStateful = rawArgs.includes('--stateful') || rawArgs.includes('--channel');
  const unknownArgs = rawArgs.filter(a => a !== '--stateful' && a !== '--channel');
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
