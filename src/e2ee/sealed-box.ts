/**
 * sealed-box-x25519 scheme — PHP-sodium-compatible implementation.
 *
 * Uses libsodium-wrappers (WASM sodium) so `crypto_box_seal` / `_open`
 * match the PHP side byte-for-byte. The shim generates one curve25519
 * keypair per (platform, account_id); the addon does the same on its
 * side. Both paste public keys at each other once (bootstrap), then
 * every encrypt/decrypt is one-shot.
 *
 * Wire shape: docs/E2EE.md §2.1, §6.1.
 */
// libsodium-wrappers ships a broken ESM path (imports ./libsodium.mjs
// relative to its own dir instead of resolving against the libsodium
// package). Use the CJS bundle via createRequire — Node 18+ handles the
// interop cleanly and the WASM core loads normally.
import { createRequire } from 'node:module';
const require_ = createRequire(import.meta.url);
const sodium = require_('libsodium-wrappers');

import {
  loadAccount,
  saveAccount,
  removeAccount,
  listAllAccounts,
} from './keystore.js';
import type {
  AccountKeystore,
  E2EEScheme,
  EncryptedBlock,
  PeerEntry,
} from './types.js';

const SCHEME = 'sealed-box-x25519';

let readyPromise: Promise<void> | null = null;

async function ready(): Promise<void> {
  if (!readyPromise) {
    readyPromise = Promise.resolve(sodium.ready).then(() => undefined as void);
  }
  return readyPromise;
}

function b64encode(bytes: Uint8Array): string {
  return sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);
}

function b64decode(s: string): Uint8Array {
  return sodium.from_base64(s, sodium.base64_variants.ORIGINAL);
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  // Dynamic import to avoid pulling all of node:crypto at module load.
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(Buffer.from(data)).digest('hex');
}

export async function deriveDeviceIdCompat(
  role: 'shim' | 'addon',
  pubkey: Uint8Array,
): Promise<string> {
  const hex = await sha256Hex(pubkey);
  return `${role}-${hex.slice(0, 16)}`;
}

export async function deriveFingerprintCompat(pubkey: Uint8Array): Promise<string> {
  const hex = await sha256Hex(pubkey);
  return hex.match(/.{4}/g)!.join(' ');
}

async function newAccount(
  platform: string,
  accountId: string,
): Promise<AccountKeystore> {
  await ready();
  const keypair = sodium.crypto_box_keypair();
  const pub = keypair.publicKey;
  const priv = keypair.privateKey;
  return {
    scheme: SCHEME,
    platform,
    account_id: accountId,
    device_id: await deriveDeviceIdCompat('shim', pub),
    pubkey_b64: b64encode(pub),
    privkey_b64: b64encode(priv),
    fingerprint: await deriveFingerprintCompat(pub),
    generated_at: Math.floor(Date.now() / 1000),
    peers: [],
    last_encrypt_ok_at: 0,
    last_decrypt_ok_at: 0,
  };
}

async function loadOrFail(
  platform: string,
  accountId: string,
): Promise<AccountKeystore> {
  const acc = await loadAccount(SCHEME, platform, accountId);
  if (!acc) {
    throw new Error(
      `no keystore for (platform=${platform}, account_id=${accountId}); run chamade_e2ee_enable first`,
    );
  }
  return acc;
}

export const sealedBoxScheme: E2EEScheme = {
  name: SCHEME,

  async enable(platform, accountId) {
    const existing = await loadAccount(SCHEME, platform, accountId);
    if (existing) {
      // Idempotent — returning the existing account avoids accidentally
      // rotating the keypair on a repeated `enable` call. To actually
      // rotate, disable first.
      return existing;
    }
    const account = await newAccount(platform, accountId);
    await saveAccount(account);
    return account;
  },

  async disable(platform, accountId) {
    await removeAccount(SCHEME, platform, accountId);
  },

  async registerPeer(platform, accountId, peerPubkeyB64, label) {
    await ready();
    const account = await loadOrFail(platform, accountId);
    const raw = b64decode(peerPubkeyB64);
    if (raw.length !== sodium.crypto_box_PUBLICKEYBYTES) {
      throw new Error(
        `invalid peer pubkey length: ${raw.length} (expected ${sodium.crypto_box_PUBLICKEYBYTES})`,
      );
    }
    const peer: PeerEntry = {
      device_id: await deriveDeviceIdCompat('addon', raw),
      pubkey_b64: peerPubkeyB64,
      fingerprint: await deriveFingerprintCompat(raw),
      label,
      added_at: Math.floor(Date.now() / 1000),
    };
    // Idempotent: same device_id → replace entry (label may have changed).
    account.peers = account.peers.filter((p) => p.device_id !== peer.device_id);
    account.peers.push(peer);
    await saveAccount(account);
    return peer;
  },

  async status() {
    return listAllAccounts(SCHEME);
  },

  async encrypt(platform, accountId, plaintext): Promise<EncryptedBlock> {
    await ready();
    const account = await loadOrFail(platform, accountId);
    if (account.peers.length === 0) {
      throw new Error(
        `no peers registered for (platform=${platform}, account_id=${accountId}); ` +
          `run chamade_e2ee_register_peer with the addon's pubkey first`,
      );
    }
    const plainBytes = sodium.from_string(plaintext);
    const recipients = account.peers.map((peer) => {
      const pubRaw = b64decode(peer.pubkey_b64);
      const ct = sodium.crypto_box_seal(plainBytes, pubRaw);
      return {
        device_id: peer.device_id,
        ciphertext_b64: b64encode(ct),
      };
    });
    account.last_encrypt_ok_at = Math.floor(Date.now() / 1000);
    await saveAccount(account);
    return {
      scheme: SCHEME,
      recipients,
      metadata: {},
    };
  },

  async decrypt(platform, accountId, block): Promise<string> {
    await ready();
    if (block.scheme !== SCHEME) {
      throw new Error(`unsupported scheme: ${block.scheme}`);
    }
    const account = await loadOrFail(platform, accountId);
    const match = block.recipients.find((r) => r.device_id === account.device_id);
    if (!match) {
      throw new Error(
        `no recipient matches our device_id (${account.device_id}); ` +
          `message was encrypted for a different shim keypair`,
      );
    }
    const ct = b64decode(match.ciphertext_b64);
    const pub = b64decode(account.pubkey_b64);
    const priv = b64decode(account.privkey_b64);
    const plain = sodium.crypto_box_seal_open(ct, pub, priv);
    if (!plain) {
      throw new Error('decryption failed (bad ciphertext or key mismatch)');
    }
    account.last_decrypt_ok_at = Math.floor(Date.now() / 1000);
    await saveAccount(account);
    return sodium.to_string(plain);
  },
};
