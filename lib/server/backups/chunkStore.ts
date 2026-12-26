import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { deflateSync, inflateSync } from 'node:zlib';
import yazl from 'yazl';
import serverStorage, { getLocalStorageRoot } from '@/lib/server/storage';
import { getBackupRoot, getBackupsBaseFolder, type BackupLocation } from './paths';

/** Content-defined chunking bounds (FastCDC / Gear rolling hash, avg ~8 KB chunks). */
export const MIN_CHUNK_BYTES = 2048;
export const AVG_CHUNK_MASK = (1 << 13) - 1; // ~8192-byte average chunk
export const MAX_CHUNK_BYTES = 32768;

/** Deterministic 256-entry Gear table (splitmix32 seeded for reproducibility across platforms). */
const GEAR_TABLE = new Uint32Array(256);
(() => {
    let seed = 0x9e3779b9;
    for (let i = 0; i < 256; i += 1) {
        seed = (seed + 0x9e3779b9) >>> 0;
        let z = seed;
        z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
        z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
        GEAR_TABLE[i] = (z ^ (z >>> 16)) >>> 0;
    }
})();

export interface ChunkHashSlice {
    hash: string;
    data: Buffer;
}

/** Splits a buffer into content-defined variable-size chunks using a Gear rolling hash. */
export function chunkBuffer(data: Buffer): ChunkHashSlice[] {
    if (data.length === 0) return [];

    const chunks: ChunkHashSlice[] = [];
    let start = 0;

    while (start < data.length) {
        const remaining = data.length - start;
        if (remaining <= MIN_CHUNK_BYTES) {
            const slice = data.subarray(start);
            chunks.push({
                hash: crypto.createHash('sha256').update(slice).digest('hex'),
                data: slice,
            });
            break;
        }

        const maxEnd = start + Math.min(remaining, MAX_CHUNK_BYTES);
        let cut = start + MIN_CHUNK_BYTES;
        let fp = 0;

        while (cut < maxEnd) {
            fp = (((fp << 1) >>> 0) + GEAR_TABLE[data[cut]]) >>> 0;
            cut += 1;
            if ((fp & AVG_CHUNK_MASK) === 0) {
                break;
            }
        }

        const slice = data.subarray(start, cut);
        chunks.push({
            hash: crypto.createHash('sha256').update(slice).digest('hex'),
            data: slice,
        });
        start = cut;
    }

    return chunks;
}

function assertValidHash(hash: string): void {
    if (!/^[a-f0-9]{64}$/.test(hash)) {
        throw new Error('Invalid chunk hash.');
    }
}

/** Returns the local filesystem root for the chunk store, or null when using WebDAV. */
function getLocalChunkRoot(location: BackupLocation): string | null {
    if (location === 'custom') {
        const backupRoot = getBackupRoot();
        if (!backupRoot) {
            throw new Error('BACKUP_PATH is not configured.');
        }
        return path.join(backupRoot, '.chunks');
    }
    const localRoot = getLocalStorageRoot();
    if (!localRoot) return null;
    const baseFolder = getBackupsBaseFolder().replace(/^\/+/, '');
    return path.join(localRoot, ...baseFolder.split('/').filter(Boolean), '.chunks');
}

function getVirtualChunkBase(): string {
    return `${getBackupsBaseFolder()}/.chunks`;
}

/**
 * Stores a zlib-compressed chunk in the content-addressed store if not already present.
 * Returns the number of new compressed bytes written (0 when deduplicated).
 */
export async function storeChunk(location: BackupLocation, hash: string, rawData: Buffer): Promise<number> {
    assertValidHash(hash);
    const shard = hash.slice(0, 2);
    const localRoot = getLocalChunkRoot(location);

    if (localRoot) {
        const shardDir = path.join(/*turbopackIgnore: true*/ localRoot, shard);
        const filePath = path.join(/*turbopackIgnore: true*/ shardDir, hash);
        try {
            await fs.access(filePath);
            return 0; // Already stored (deduplicated)
        } catch {
            // Write new chunk below
        }

        const compressed = deflateSync(rawData, { level: 6 });
        await fs.mkdir(shardDir, { recursive: true });
        const tmpPath = path.join(shardDir, `.${hash}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
        try {
            await fs.writeFile(tmpPath, compressed);
            await fs.rename(tmpPath, filePath);
        } catch (error) {
            await fs.rm(tmpPath, { force: true }).catch(() => undefined);
            // Ignore race if another snapshot wrote the exact same content-addressed chunk
            const existsNow = await fs.access(filePath).then(() => true, () => false);
            if (!existsNow) throw error;
            return 0;
        }
        return compressed.length;
    }

    const base = getVirtualChunkBase();
    const shardDir = `${base}/${shard}`;
    const virtualPath = `${shardDir}/${hash}`;
    if (await serverStorage.exists(virtualPath)) return 0;

    const compressed = deflateSync(rawData, { level: 6 });
    if (!(await serverStorage.exists(base))) await serverStorage.createDirectory(base);
    if (!(await serverStorage.exists(shardDir))) await serverStorage.createDirectory(shardDir);
    await serverStorage.uploadFile(virtualPath, compressed, true);
    return compressed.length;
}

/** Reads and decompresses a single chunk from the content-addressed store. */
export async function readChunk(location: BackupLocation, hash: string): Promise<Buffer> {
    assertValidHash(hash);
    const shard = hash.slice(0, 2);
    const localRoot = getLocalChunkRoot(location);

    if (localRoot) {
        const compressed = await fs.readFile(path.join(/*turbopackIgnore: true*/ localRoot, shard, hash));
        return inflateSync(compressed);
    }

    const compressed = await serverStorage.getFileContents(`${getVirtualChunkBase()}/${shard}/${hash}`);
    return inflateSync(compressed);
}

/** Removes any stored chunk files in `location` whose hash is not in `referencedHashes`. */
export async function garbageCollectChunks(location: BackupLocation, referencedHashes: Set<string>): Promise<number> {
    let removed = 0;
    const localRoot = getLocalChunkRoot(location);

    if (localRoot) {
        let shards: string[];
        try {
            shards = await fs.readdir(/*turbopackIgnore: true*/ localRoot);
        } catch {
            return 0;
        }
        for (const shard of shards) {
            if (!/^[a-f0-9]{2}$/.test(shard)) continue;
            const shardDir = path.join(/*turbopackIgnore: true*/ localRoot, shard);
            let files: string[];
            try {
                files = await fs.readdir(/*turbopackIgnore: true*/ shardDir);
            } catch {
                continue;
            }
            for (const name of files) {
                if (!/^[a-f0-9]{64}$/.test(name)) continue;
                if (!referencedHashes.has(name)) {
                    await fs.rm(path.join(/*turbopackIgnore: true*/ shardDir, name), { force: true }).catch(() => undefined);
                    removed += 1;
                }
            }
        }
        return removed;
    }

    const base = getVirtualChunkBase();
    let shards;
    try {
        shards = await serverStorage.getDirectoryContents(base);
    } catch {
        return 0;
    }
    for (const shard of shards) {
        if (shard.type !== 'directory' || !/^[a-f0-9]{2}$/.test(shard.basename)) continue;
        const shardDir = `${base}/${shard.basename}`;
        let files;
        try {
            files = await serverStorage.getDirectoryContents(shardDir);
        } catch {
            continue;
        }
        for (const file of files) {
            if (file.type !== 'file' || !/^[a-f0-9]{64}$/.test(file.basename)) continue;
            if (!referencedHashes.has(file.basename)) {
                await serverStorage.deleteFile(`${shardDir}/${file.basename}`).catch(() => undefined);
                removed += 1;
            }
        }
    }
    return removed;
}

/** Reconstructs a full Buffer for a single file from its ordered list of chunk hashes. */
export async function reconstructFileFromChunks(location: BackupLocation, chunkHashes: string[]): Promise<Buffer> {
    if (chunkHashes.length === 0) return Buffer.alloc(0);
    const buffers: Buffer[] = [];
    for (const hash of chunkHashes) {
        buffers.push(await readChunk(location, hash));
    }
    return Buffer.concat(buffers);
}

/**
 * Streams a complete downloadable zip directly from a chunk-dedup snapshot recipe without extracting
 * any temporary directory to disk.
 */
export function createChunkDedupZipStream(
    location: BackupLocation,
    files: Record<string, { chunks?: string[] }>,
): Readable {
    const zip = new yazl.ZipFile();
    const out = new PassThrough();
    let closed = false;

    out.once('close', () => { closed = true; });
    (zip.outputStream as unknown as Readable).on('error', error => {
        if (!out.destroyed) out.destroy(error);
    });
    (zip.outputStream as unknown as Readable).pipe(out);

    void (async () => {
        try {
            const sortedPaths = Object.keys(files).sort((a, b) => a.localeCompare(b));
            for (const relPath of sortedPaths) {
                if (closed || out.destroyed) return;
                const chunks = files[relPath]?.chunks ?? [];
                const buffer = await reconstructFileFromChunks(location, chunks);
                if (closed || out.destroyed) return;
                zip.addBuffer(buffer, relPath, { compress: true });
                if (!out.destroyed && out.writableNeedDrain) {
                    await new Promise<void>(resolve => {
                        const done = () => {
                            out.off('drain', done);
                            out.off('close', done);
                            out.off('error', done);
                            resolve();
                        };
                        out.once('drain', done);
                        out.once('close', done);
                        out.once('error', done);
                    });
                }
            }
            if (!closed && !out.destroyed) {
                zip.end();
            }
        } catch (error) {
            if (!out.destroyed) out.destroy(error as Error);
        }
    })();

    return out;
}
