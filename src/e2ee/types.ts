/**
 * E2EE wire types — mirror of chamade/docs/E2EE.md §3.
 *
 * Any change here must first land in docs/E2EE.md.
 */

export interface EncryptedRecipient {
  device_id: string;
  ciphertext_b64: string;
}

export interface EncryptedBlock {
  scheme: string;
  recipients: EncryptedRecipient[];
  metadata: Record<string, unknown>;
}

/** Per-account keystore record persisted to disk. */
export interface AccountKeystore {
  scheme: string;
  platform: string;
  account_id: string;
  device_id: string;
  pubkey_b64: string;
  privkey_b64: string;
  fingerprint: string;
  generated_at: number;
  peers: PeerEntry[];
  last_encrypt_ok_at: number;
  last_decrypt_ok_at: number;
}

export interface PeerEntry {
  device_id: string;
  pubkey_b64: string;
  fingerprint: string;
  label: string;
  added_at: number;
}

export interface E2EEScheme {
  readonly name: string;
  enable(platform: string, accountId: string): Promise<AccountKeystore>;
  disable(platform: string, accountId: string): Promise<void>;
  registerPeer(
    platform: string,
    accountId: string,
    peerPubkeyB64: string,
    label: string,
  ): Promise<PeerEntry>;
  status(): Promise<AccountKeystore[]>;
  encrypt(
    platform: string,
    accountId: string,
    plaintext: string,
  ): Promise<EncryptedBlock>;
  decrypt(
    platform: string,
    accountId: string,
    block: EncryptedBlock,
  ): Promise<string>;
}
