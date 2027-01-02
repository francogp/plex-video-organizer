import crypto from 'node:crypto';
import fs from 'node:fs/promises';

const FULL_HASH_THRESHOLD_BYTES = 256 * 1024;
const SAMPLE_CHUNK_BYTES = 64 * 1024;
const UINT64_BYTE_LENGTH = 8;

export interface FileContentFingerprint {
  readonly contentHash: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export type FingerprintCache = Map<string, FileContentFingerprint | null>;

/** Builds a stable content identity key combining SHA-256 digest and integer byte length. */
export function buildContentIdentityKey(contentHash: string, sizeBytes: number): string {
  return `${contentHash}:${String(Math.trunc(sizeBytes))}`;
}

/** Returns the SHA-256 hash when the fingerprint represents a non-empty file. */
export function getNonEmptyContentHash(
  fp: FileContentFingerprint | null | undefined
): string | undefined {
  return fp && fp.sizeBytes > 0 ? fp.contentHash : undefined;
}

async function readExact(
  handle: fs.FileHandle,
  buffer: Buffer,
  position: number
): Promise<boolean> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      buffer.length - offset,
      position + offset
    );
    if (bytesRead === 0) {
      return false;
    }
    offset += bytesRead;
  }
  return true;
}

/**
 * Computes a fast, SMB/NAS-friendly SHA-256 content fingerprint.
 * Files <= 256 KiB are hashed completely; larger files hash head/mid/tail 64 KiB + uint64LE(size).
 */
export async function computeFastFileFingerprint(
  filePath: string,
  cache?: FingerprintCache
): Promise<FileContentFingerprint | null> {
  if (cache?.has(filePath)) {
    return cache.get(filePath) ?? null;
  }
  let handle: fs.FileHandle | undefined;
  let result: FileContentFingerprint | null = null;
  let shouldCache = false;
  try {
    handle = await fs.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) {
      shouldCache = true;
      return null;
    }
    const sizeBytes = Math.trunc(stat.size);
    const mtimeMs = Math.round(stat.mtimeMs);
    const hasher = crypto.createHash('sha256');

    if (sizeBytes <= FULL_HASH_THRESHOLD_BYTES) {
      const buf = Buffer.alloc(sizeBytes);
      if (sizeBytes > 0 && !(await readExact(handle, buf, 0))) {
        return null;
      }
      hasher.update(buf);
    } else {
      const head = Buffer.alloc(SAMPLE_CHUNK_BYTES);
      const mid = Buffer.alloc(SAMPLE_CHUNK_BYTES);
      const tail = Buffer.alloc(SAMPLE_CHUNK_BYTES);
      const sizeBuf = Buffer.alloc(UINT64_BYTE_LENGTH);
      const midOffset = Math.floor((sizeBytes - SAMPLE_CHUNK_BYTES) / 2);
      sizeBuf.writeBigUInt64LE(BigInt(sizeBytes));
      const okHead = await readExact(handle, head, 0);
      const okMid = await readExact(handle, mid, midOffset);
      const okTail = await readExact(handle, tail, sizeBytes - SAMPLE_CHUNK_BYTES);
      if (!okHead || !okMid || !okTail) {
        return null;
      }
      hasher.update(head);
      hasher.update(mid);
      hasher.update(tail);
      hasher.update(sizeBuf);
    }

    result = {
      contentHash: hasher.digest('hex'),
      sizeBytes,
      mtimeMs
    };
    shouldCache = true;
    return result;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      shouldCache = true;
    }
    return null;
  } finally {
    await handle?.close();
    if (shouldCache) {
      cache?.set(filePath, result);
    }
  }
}
