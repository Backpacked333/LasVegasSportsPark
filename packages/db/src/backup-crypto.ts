import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { Transform, Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * Encryption of backup files (§4.14 protected storage, §5.8): AES-256-GCM with one random nonce per
 * file, so a copied backup is unreadable without BACKUP_ENCRYPTION_KEY and a changed one is refused.
 *
 *   bytes 0-7    "SPKBAK01"
 *   bytes 8-15   key id: the first 8 bytes of SHA-256("sportspark-backup-key-id" + key)
 *   bytes 16-27  nonce
 *   ...          ciphertext (a pg_dump custom-format archive)
 *   last 16      authentication tag; the 28-byte header is authenticated too
 *
 * The key id tells a file written with another key from a damaged one. It reveals nothing useful
 * about a random 256-bit key.
 */
const MAGIC = Buffer.from('SPKBAK01', 'ascii');
const KEY_ID_BYTES = 8;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + KEY_ID_BYTES + NONCE_BYTES;

/** The suffix of an encrypted backup file. */
export const ENCRYPTED_SUFFIX = '.enc';

export class BackupFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupFileError';
  }
}

/** Reads BACKUP_ENCRYPTION_KEY: 32 random bytes as 64 hexadecimal characters. */
export function parseBackupKey(value: string | undefined): Buffer {
  const text = value?.trim() ?? '';
  if (!/^[0-9a-fA-F]{64}$/.test(text)) {
    throw new BackupFileError(
      'BACKUP_ENCRYPTION_KEY must be 64 hexadecimal characters: generate it once with "openssl rand -hex 32" and keep a copy away from the server, because without it no backup can be read',
    );
  }
  return Buffer.from(text, 'hex');
}

export function backupKeyId(key: Buffer): string {
  return createHash('sha256')
    .update('sportspark-backup-key-id')
    .update(key)
    .digest()
    .subarray(0, KEY_ID_BYTES)
    .toString('hex');
}

/** Encrypts a stream into the format above. */
export function encryptBackup(key: Buffer): Transform {
  const nonce = randomBytes(NONCE_BYTES);
  const header = Buffer.concat([MAGIC, Buffer.from(backupKeyId(key), 'hex'), nonce]);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(header);
  let started = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (!started) {
        started = true;
        this.push(header);
      }
      done(null, cipher.update(chunk));
    },
    flush(done) {
      if (!started) this.push(header);
      this.push(cipher.final());
      this.push(cipher.getAuthTag());
      done();
    },
  });
}

/** Whether a file starts like an encrypted backup. */
export async function isEncryptedBackup(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(MAGIC.length), 0, MAGIC.length, 0);
    return bytesRead === MAGIC.length && buffer.equals(MAGIC);
  } finally {
    await handle.close();
  }
}

/**
 * The decrypted archive as a stream. The last bytes prove the file is whole, so a reader must not
 * act on the content before the stream ended without an error: `verifyBackupFile` runs first.
 */
export async function decryptBackup(file: string, key: Buffer): Promise<Readable> {
  const { size } = statSync(file);
  // An archive is never empty, so a file with no ciphertext is damaged too.
  if (size <= HEADER_BYTES + TAG_BYTES) {
    throw new BackupFileError(`${file} is too short to be a backup (${size} bytes)`);
  }
  const header = Buffer.alloc(HEADER_BYTES);
  const tag = Buffer.alloc(TAG_BYTES);
  const handle = await open(file, 'r');
  try {
    await handle.read(header, 0, HEADER_BYTES, 0);
    await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await handle.close();
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new BackupFileError(`${file} is not an encrypted Sportspark backup`);
  }
  const keyId = header.subarray(MAGIC.length, MAGIC.length + KEY_ID_BYTES).toString('hex');
  if (keyId !== backupKeyId(key)) {
    throw new BackupFileError(
      `${file} was encrypted with another key (key id ${keyId}, this key is ${backupKeyId(key)}): set BACKUP_ENCRYPTION_KEY to the key in use when it was taken`,
    );
  }
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(-NONCE_BYTES));
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const source = createReadStream(file, { start: HEADER_BYTES, end: size - TAG_BYTES - 1 });
  source.on('error', (error) => decipher.destroy(error));
  return source.pipe(decipher);
}

/** Reads the whole file once and fails when it was changed, cut short or written with another key. */
export async function verifyBackupFile(file: string, key: Buffer): Promise<void> {
  const plain = await decryptBackup(file, key);
  try {
    await pipeline(plain, new Writable({ write: (_chunk, _encoding, done) => done() }));
  } catch {
    throw new BackupFileError(
      `${file} is damaged: its authentication tag does not match, so it was changed or cut short after it was written`,
    );
  }
}
