#!/usr/bin/env tsx
/**
 * @chamade/mcp-server v3 test suite.
 *
 * Since v3 is a thin stdio→HTTP shim that spawns mcp-remote under the
 * hood, we only test the pure helpers here (URL derivation + argv
 * builder). The full MCP tool surface is tested in the Python e2e
 * suite under tests/e2e/test_mcp_http.py which talks to the hosted
 * server directly — that is the source of truth for tool behavior.
 *
 * Usage:  npm test
 */

import { deriveMcpUrl, buildRemoteArgs, withStateful } from '../src/index.js';

let passed = 0;
let failed = 0;

function assertEq<T>(actual: T, expected: T, msg: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
    console.log(`  ok: ${msg}`);
  } else {
    failed++;
    console.error(`  FAIL: ${msg}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

function assertThrows(fn: () => unknown, msg: string) {
  try {
    fn();
    failed++;
    console.error(`  FAIL: ${msg} — expected throw, got result`);
  } catch {
    passed++;
    console.log(`  ok: ${msg}`);
  }
}

// =========================================================================
// deriveMcpUrl
// =========================================================================

console.log('\n=== deriveMcpUrl ===\n');

assertEq(
  deriveMcpUrl('https://chamade.io'),
  'https://mcp.chamade.io/mcp/',
  'prod → mcp subdomain'
);

assertEq(
  deriveMcpUrl('https://chamade.io/'),
  'https://mcp.chamade.io/mcp/',
  'prod trailing slash normalized'
);

assertEq(
  deriveMcpUrl('https://dev.chamade.io'),
  'https://mcp.dev.chamade.io/mcp/',
  'dev → mcp.dev subdomain'
);

assertEq(
  deriveMcpUrl('http://localhost:8093'),
  'http://localhost:8093/mcp/',
  'localhost: same host, /mcp/ path'
);

assertEq(
  deriveMcpUrl('http://127.0.0.1:8093'),
  'http://127.0.0.1:8093/mcp/',
  '127.0.0.1: same host, /mcp/ path'
);

assertEq(
  deriveMcpUrl('https://my-custom-domain.example'),
  'https://mcp.my-custom-domain.example/mcp/',
  'custom host → mcp. subdomain convention'
);

assertEq(
  deriveMcpUrl('https://chamade.io', 'https://staging.mcp.chamade.io/mcp/'),
  'https://staging.mcp.chamade.io/mcp/',
  'CHAMADE_MCP_URL override takes precedence'
);

assertEq(
  deriveMcpUrl('https://chamade.io', '  '),
  'https://mcp.chamade.io/mcp/',
  'blank override is ignored'
);

assertThrows(
  () => deriveMcpUrl('not a url'),
  'garbage URL throws'
);

// =========================================================================
// buildRemoteArgs
// =========================================================================

console.log('\n=== buildRemoteArgs ===\n');

assertEq(
  buildRemoteArgs('https://mcp.chamade.io/mcp/', 'chmd_test'),
  [
    'https://mcp.chamade.io/mcp/',
    '--transport', 'http-only',
    '--header', 'Authorization:Bearer chmd_test',
  ],
  'https: no --allow-http'
);

assertEq(
  buildRemoteArgs('http://localhost:8093/mcp/', 'chmd_test'),
  [
    'http://localhost:8093/mcp/',
    '--transport', 'http-only',
    '--header', 'Authorization:Bearer chmd_test',
    '--allow-http',
  ],
  'http localhost: --allow-http appended'
);

// =========================================================================
// withStateful
// =========================================================================

console.log('\n=== withStateful ===\n');

assertEq(
  withStateful('https://mcp.chamade.io/mcp/'),
  'https://mcp.chamade.io/mcp/?stateful',
  'appends ?stateful to bare URL'
);

assertEq(
  withStateful('https://mcp.chamade.io/mcp/?stateful'),
  'https://mcp.chamade.io/mcp/?stateful',
  'idempotent: already-stateful URL unchanged'
);

assertEq(
  withStateful('https://mcp.chamade.io/mcp/?foo=bar'),
  'https://mcp.chamade.io/mcp/?foo=bar&stateful',
  'preserves existing query params'
);

// =========================================================================
// Summary
// =========================================================================

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
