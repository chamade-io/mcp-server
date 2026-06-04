/**
 * Filesystem keystore for E2EE — `~/.chamade/e2ee/<scheme>/<platform>_<account>.json`.
 *
 * The shim process is the sole writer. Permissions: 0700 dir, 0600 files —
 * the private key lives here and must not be readable by other users on
 * the host.
 */
import { mkdir, readFile, readdir, writeFile, unlink, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

import type { AccountKeystore } from './types.js';

function baseDir(scheme: string): string {
  const root = process.env.CHAMADE_E2EE_HOME || join(homedir(), '.chamade', 'e2ee');
  return join(root, scheme);
}

function filePath(scheme: string, platform: string, accountId: string): string {
  // Platform + account are user-controlled strings; restrict to a safe
  // subset so a malicious "account_id" can't escape the keystore dir via
  // "../". The MCP tool layer also validates but defence-in-depth.
  const safePlatform = platform.replace(/[^a-z0-9_-]/gi, '_').slice(0, 64);
  const safeAccount = accountId.replace(/[^a-z0-9_-]/gi, '_').slice(0, 128);
  return join(baseDir(scheme), `${safePlatform}_${safeAccount}.json`);
}

async function ensureDir(scheme: string): Promise<string> {
  const dir = baseDir(scheme);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export async function loadAccount(
  scheme: string,
  platform: string,
  accountId: string,
): Promise<AccountKeystore | null> {
  try {
    const data = await readFile(filePath(scheme, platform, accountId), 'utf8');
    return JSON.parse(data) as AccountKeystore;
  } catch (e: any) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
}

export async function saveAccount(account: AccountKeystore): Promise<void> {
  await ensureDir(account.scheme);
  const path = filePath(account.scheme, account.platform, account.account_id);
  // Write atomically: tmp file + rename, chmod before rename so readers
  // never see a 0644 snapshot of the privkey.
  const tmp = path + '.tmp';
  await writeFile(tmp, JSON.stringify(account, null, 2), 'utf8');
  await chmod(tmp, 0o600);
  await (async () => {
    const fs = await import('node:fs/promises');
    await fs.rename(tmp, path);
  })();
}

export async function removeAccount(
  scheme: string,
  platform: string,
  accountId: string,
): Promise<boolean> {
  try {
    await unlink(filePath(scheme, platform, accountId));
    return true;
  } catch (e: any) {
    if (e?.code === 'ENOENT') return false;
    throw e;
  }
}

export async function listAllAccounts(scheme: string): Promise<AccountKeystore[]> {
  try {
    const dir = baseDir(scheme);
    const entries = await readdir(dir);
    const accounts: AccountKeystore[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      try {
        const data = await readFile(join(dir, entry), 'utf8');
        accounts.push(JSON.parse(data) as AccountKeystore);
      } catch {
        // Skip corrupt entries; don't break status for one bad file.
      }
    }
    return accounts;
  } catch (e: any) {
    if (e?.code === 'ENOENT') return [];
    throw e;
  }
}
