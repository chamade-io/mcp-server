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

import { deriveMcpUrl, buildRemoteArgs, withStateful, validateApiKey } from '../src/index.js';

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
// validateApiKey
// =========================================================================

console.log('\n=== validateApiKey ===\n');

// A real chmd_ key has 43 chars of token_urlsafe(32) entropy after the
// prefix. Use a synthetic 43-char tail for the "ok" cases — the regex
// allows _ and - too.
const REAL_KEY = 'chmd_' + 'A'.repeat(43);
const REAL_KEY_WITH_DASH = 'chmd_' + 'a1B2-c3D4-e5F6_g7H8_i9J0kLmNoPqRsTuVwXyZ_-_';  // 44 chars

assertEq(validateApiKey(REAL_KEY), { ok: true }, 'valid 43-char key passes');
assertEq(
  validateApiKey(REAL_KEY_WITH_DASH),
  { ok: true },
  'valid key with - and _ in tail passes',
);
assertEq(
  validateApiKey('  ' + REAL_KEY + '  '),
  { ok: true },
  'leading/trailing whitespace is trimmed',
);

// Missing
assertEq(validateApiKey(undefined), { ok: false, reason: 'missing' }, 'undefined → missing');
assertEq(validateApiKey(null), { ok: false, reason: 'missing' }, 'null → missing');
assertEq(validateApiKey(''), { ok: false, reason: 'missing' }, 'empty string → missing');
assertEq(validateApiKey('   '), { ok: false, reason: 'missing' }, 'whitespace-only → missing');

// Placeholders that real users / LLMs paste verbatim
assertEq(validateApiKey('chmd_...'), { ok: false, reason: 'placeholder' }, 'chmd_... → placeholder');
assertEq(validateApiKey('chmd_*'), { ok: false, reason: 'placeholder' }, 'chmd_* → placeholder');
assertEq(
  validateApiKey('chmd_x...x'),
  { ok: false, reason: 'placeholder' },
  'chmd_x...x (docs convention) → placeholder',
);
assertEq(
  validateApiKey('chmd_X...X'),
  { ok: false, reason: 'placeholder' },
  'chmd_X...X case-insensitive → placeholder',
);
assertEq(
  validateApiKey('chmd_your_key_here'),
  { ok: false, reason: 'placeholder' },
  'chmd_your_key_here → placeholder',
);
assertEq(
  validateApiKey('chmd_YOUR-API-KEY'),
  { ok: false, reason: 'placeholder' },
  'chmd_YOUR-API-KEY → placeholder',
);
assertEq(
  validateApiKey('chmd_placeholder'),
  { ok: false, reason: 'placeholder' },
  'chmd_placeholder → placeholder',
);
assertEq(
  validateApiKey('chmd_xxxxxx'),
  { ok: false, reason: 'placeholder' },
  'chmd_xxxxxx → placeholder',
);

// Malformed shapes — wrong prefix, too short
assertEq(
  validateApiKey('sk_live_abcdef123456'),
  { ok: false, reason: 'malformed' },
  'wrong prefix → malformed',
);
assertEq(
  validateApiKey('chmd_short'),
  { ok: false, reason: 'malformed' },
  'too short (< 40 chars after prefix) → malformed',
);
assertEq(
  validateApiKey('chmd_' + 'A'.repeat(40) + '!!'),
  { ok: false, reason: 'malformed' },
  'illegal chars (!) in tail → malformed',
);
assertEq(
  validateApiKey('chmd_' + 'A'.repeat(40) + ' embedded space'),
  { ok: false, reason: 'malformed' },
  'embedded whitespace in tail → malformed',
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
