import {
  appendFileSync,
  createWriteStream,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { describe, expect, it } from 'vitest';
import {
  backupKeyId,
  decryptBackup,
  encryptBackup,
  isEncryptedBackup,
  parseBackupKey,
  verifyBackupFile,
} from './backup-crypto';

const KEY = parseBackupKey('ab'.repeat(32));

async function encrypted(chunks: string[]): Promise<string> {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'spk-enc-')), 'x.dump.enc');
  await pipeline(
    Readable.from(chunks.map((c) => Buffer.from(c))),
    encryptBackup(KEY),
    createWriteStream(file),
  );
  return file;
}

async function read(file: string, key = KEY): Promise<string> {
  let text = '';
  for await (const chunk of await decryptBackup(file, key)) text += String(chunk);
  return text;
}

describe('§4.14 protected storage: encrypted backup files', () => {
  it('a backup reads back with its key and shows none of its content without it', async () => {
    const file = await encrypted(['PGDMP guardian ', 'telephone']);
    expect(readFileSync(file).toString('latin1')).not.toContain('guardian');
    expect(await isEncryptedBackup(file)).toBe(true);
    await verifyBackupFile(file, KEY);
    expect(await read(file)).toBe('PGDMP guardian telephone');
  });

  it('two backups of the same data differ', async () => {
    const [a, b] = await Promise.all([encrypted(['same']), encrypted(['same'])]);
    expect(readFileSync(a).equals(readFileSync(b))).toBe(false);
  });

  it('another key is named as the reason', async () => {
    const other = parseBackupKey('cd'.repeat(32));
    await expect(read(await encrypted(['x']), other)).rejects.toThrow(
      new RegExp(`encrypted with another key \\(key id ${backupKeyId(KEY)}`),
    );
  });

  it('a changed, extended, shortened or foreign file is refused', async () => {
    const file = await encrypted(['content that matters']);
    const whole = readFileSync(file);
    const flipped = Buffer.from(whole);
    flipped[30] = (flipped[30] ?? 0) ^ 1;
    writeFileSync(file, flipped);
    await expect(verifyBackupFile(file, KEY)).rejects.toThrow(/is damaged/);
    writeFileSync(file, whole);
    appendFileSync(file, 'x');
    await expect(verifyBackupFile(file, KEY)).rejects.toThrow(/is damaged/);
    writeFileSync(file, whole.subarray(0, whole.length - 1));
    await expect(verifyBackupFile(file, KEY)).rejects.toThrow(/is damaged/);
    writeFileSync(file, whole.subarray(0, 20));
    await expect(verifyBackupFile(file, KEY)).rejects.toThrow(/too short/);
    writeFileSync(file, 'PGDMP'.padEnd(100, '.'));
    await expect(verifyBackupFile(file, KEY)).rejects.toThrow(/not an encrypted/);
    expect(await isEncryptedBackup(file)).toBe(false);
  });

  it('a key that is not 32 bytes is refused with the command that makes one', () => {
    for (const value of [undefined, '', 'short', 'g'.repeat(64), 'ab'.repeat(16)]) {
      expect(() => parseBackupKey(value)).toThrow(/openssl rand -hex 32/);
    }
  });
});
