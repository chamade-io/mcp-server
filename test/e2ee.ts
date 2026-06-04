#!/usr/bin/env tsx
/**
 * E2EE round-trip smoke test.
 *
 * Spins a real chamade-mcp --e2ee-local subprocess, drives it via JSON-RPC
 * over stdio, and verifies the sealed-box-x25519 round-trip both ways
 * against an ad-hoc "addon" keypair minted with the same libsodium build.
 *
 * Run: `tsx test/e2ee.ts`  (or `npm test:e2ee` if we wire that script).
 *
 * Uses CHAMADE_E2EE_HOME to sandbox the keystore so no state leaks onto
 * the dev machine's ~/.chamade dir.
 */
import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const sodium = require_('libsodium-wrappers');

let passed = 0;
let failed = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) {
    passed++;
    console.log(`  ok: ${msg}`);
  } else {
    failed++;
    console.error(`  FAIL: ${msg}`);
  }
}

// ── JSON-RPC client over a spawned subprocess ────────────────────────────

interface Client {
  call(method: string, params?: unknown): Promise<any>;
  notify(method: string, params?: unknown): void;
  kill(): void;
}

function startServer(e2eeHome: string): Client {
  const entry = resolve(import.meta.dirname, '..', 'dist', 'index.js');
  const proc = spawn('node', [entry, '--e2ee-local'], {
    env: { ...process.env, CHAMADE_E2EE_HOME: e2eeHome },
  }) as ChildProcessWithoutNullStreams;

  let buf = '';
  const pending = new Map<number, (msg: any) => void>();
  let nextId = 1;

  proc.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    while (true) {
      const i = buf.indexOf('\n');
      if (i < 0) break;
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      const cb = pending.get(msg.id);
      if (cb) { pending.delete(msg.id); cb(msg); }
    }
  });

  proc.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write('[server stderr] ' + chunk.toString('utf8'));
  });

  return {
    call(method, params) {
      const id = nextId++;
      const payload = { jsonrpc: '2.0', id, method, params };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`call ${method} timed out after 5s`));
        }, 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        });
        proc.stdin.write(JSON.stringify(payload) + '\n');
      });
    },
    notify(method, params) {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    kill() { proc.kill('SIGTERM'); },
  };
}

function parseToolResult(result: any): any {
  // tools/call returns { content: [{type:"text", text: "<json>"}], isError: bool }.
  if (result.isError) {
    throw new Error('tool returned error: ' + result.content?.[0]?.text);
  }
  return JSON.parse(result.content[0].text);
}

// ── Test ─────────────────────────────────────────────────────────────────

async function run(): Promise<void> {
  await sodium.ready;

  const sandbox = await mkdtemp(join(tmpdir(), 'chamade-e2ee-'));
  const client = startServer(sandbox);
  try {
    await client.call('initialize', {
      protocolVersion: '2025-03-26', capabilities: {},
    });
    client.notify('notifications/initialized');

    // tools/list — sanity
    const list = await client.call('tools/list');
    const toolNames: string[] = list.tools.map((t: any) => t.name);
    for (const expected of [
      'chamade_e2ee_enable', 'chamade_e2ee_disable',
      'chamade_e2ee_register_peer', 'chamade_e2ee_status',
      'chamade_e2ee_encrypt', 'chamade_e2ee_decrypt',
    ]) {
      assert(toolNames.includes(expected), `tools/list exposes ${expected}`);
    }

    // Enable — shim keypair generated
    const enableResult = parseToolResult(await client.call('tools/call', {
      name: 'chamade_e2ee_enable',
      arguments: { platform: 'nctalk', account_id: 'alice' },
    }));
    assert(enableResult.scheme === 'sealed-box-x25519', 'scheme is sealed-box-x25519');
    assert(enableResult.device_id.startsWith('shim-'), 'device_id prefixed shim-');
    assert(enableResult.device_id.length === 'shim-'.length + 16,
      'device_id hash is 16 hex chars');
    assert(typeof enableResult.pubkey_b64 === 'string' && enableResult.pubkey_b64.length > 20,
      'pubkey_b64 present');
    assert(enableResult.fingerprint.split(' ').length === 16,
      'fingerprint is 16 groups of 4 hex');

    // Enable again — idempotent
    const enableAgain = parseToolResult(await client.call('tools/call', {
      name: 'chamade_e2ee_enable',
      arguments: { platform: 'nctalk', account_id: 'alice' },
    }));
    assert(enableAgain.pubkey_b64 === enableResult.pubkey_b64,
      'enable is idempotent (same pubkey on repeat)');

    // Encrypt without peers — should fail with a useful message
    try {
      await client.call('tools/call', {
        name: 'chamade_e2ee_encrypt',
        arguments: { platform: 'nctalk', account_id: 'alice', plaintext: 'no peer' },
      }).then(parseToolResult);
      assert(false, 'encrypt without peers throws');
    } catch (e: any) {
      assert(/no peers registered/.test(e.message),
        'encrypt without peers: helpful error message');
    }

    // Generate an "addon" keypair for round-trip, register as peer
    const addonKP = sodium.crypto_box_keypair();
    const addonPubB64 = sodium.to_base64(
      addonKP.publicKey, sodium.base64_variants.ORIGINAL);

    const peerResult = parseToolResult(await client.call('tools/call', {
      name: 'chamade_e2ee_register_peer',
      arguments: {
        platform: 'nctalk', account_id: 'alice',
        peer_pubkey_b64: addonPubB64, peer_label: 'test-addon',
      },
    }));
    assert(peerResult.peer.device_id.startsWith('addon-'),
      'registered peer device_id prefixed addon-');

    // Round-trip forward (shim → addon)
    const plaintext = 'Hello, encrypted world! 🔐';
    const encrypted = parseToolResult(await client.call('tools/call', {
      name: 'chamade_e2ee_encrypt',
      arguments: { platform: 'nctalk', account_id: 'alice', plaintext },
    }));
    assert(encrypted.encrypted.scheme === 'sealed-box-x25519',
      'encrypted.scheme correct');
    assert(encrypted.encrypted.recipients.length === 1,
      'one recipient (one peer registered)');
    assert(encrypted.encrypted.recipients[0].device_id === peerResult.peer.device_id,
      'recipient device_id matches registered peer');

    const ct = sodium.from_base64(
      encrypted.encrypted.recipients[0].ciphertext_b64,
      sodium.base64_variants.ORIGINAL,
    );
    const decryptedByAddon = sodium.crypto_box_seal_open(
      ct, addonKP.publicKey, addonKP.privateKey,
    );
    assert(sodium.to_string(decryptedByAddon) === plaintext,
      'addon decrypts shim-encrypted message');

    // Round-trip reverse (addon → shim)
    const shimPubRaw = sodium.from_base64(
      enableResult.pubkey_b64, sodium.base64_variants.ORIGINAL);
    const reply = 'Reply from the addon! ✅';
    const replyCt = sodium.crypto_box_seal(sodium.from_string(reply), shimPubRaw);
    const replyBlock = {
      scheme: 'sealed-box-x25519',
      recipients: [{
        device_id: enableResult.device_id,
        ciphertext_b64: sodium.to_base64(replyCt, sodium.base64_variants.ORIGINAL),
      }],
      metadata: {},
    };
    const decResult = parseToolResult(await client.call('tools/call', {
      name: 'chamade_e2ee_decrypt',
      arguments: { platform: 'nctalk', account_id: 'alice', encrypted: replyBlock },
    }));
    assert(decResult.plaintext === reply, 'shim decrypts addon-encrypted reply');

    // Decrypt with mismatched recipient device_id → error
    try {
      await client.call('tools/call', {
        name: 'chamade_e2ee_decrypt',
        arguments: {
          platform: 'nctalk', account_id: 'alice',
          encrypted: {
            scheme: 'sealed-box-x25519',
            recipients: [{
              device_id: 'shim-ffffffffffffffff',
              ciphertext_b64: sodium.to_base64(replyCt, sodium.base64_variants.ORIGINAL),
            }],
            metadata: {},
          },
        },
      }).then(parseToolResult);
      assert(false, 'decrypt with wrong device_id throws');
    } catch (e: any) {
      assert(/no recipient matches/.test(e.message),
        'decrypt with wrong device_id: helpful error');
    }

    // Status reports last_encrypt_ok_at and last_decrypt_ok_at
    const statusResult = parseToolResult(await client.call('tools/call', {
      name: 'chamade_e2ee_status', arguments: {},
    }));
    assert(statusResult.accounts.length === 1, 'status lists one account');
    const acc = statusResult.accounts[0];
    assert(acc.peer_configured === true, 'status: peer_configured true');
    assert(acc.last_encrypt_ok_at > 0, 'status: last_encrypt_ok_at recorded');
    assert(acc.last_decrypt_ok_at > 0, 'status: last_decrypt_ok_at recorded');

    // Disable wipes the keystore
    await client.call('tools/call', {
      name: 'chamade_e2ee_disable',
      arguments: { platform: 'nctalk', account_id: 'alice' },
    });
    const statusAfter = parseToolResult(await client.call('tools/call', {
      name: 'chamade_e2ee_status', arguments: {},
    }));
    assert(statusAfter.accounts.length === 0, 'disable removes the keystore');

  } finally {
    client.kill();
    await rm(sandbox, { recursive: true, force: true });
  }
}

run()
  .then(() => {
    console.log(`\n${passed} passed, ${failed} failed\n`);
    process.exit(failed > 0 ? 1 : 0);
  })
  .catch((e) => {
    console.error('test runner crashed:', e);
    process.exit(2);
  });
