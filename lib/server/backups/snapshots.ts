import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import yazl from 'yazl';
import { applyBinaryPatch, createPatchIfSmaller } from './binaryDiff';
import { StreamingZipReader, StreamingZipWriter } from './zipReader';

export const BINARY_PATCH_SUFFIX = '.mcdp';

/**
 * Files smaller than this threshold are always SHA-256 hashed during incremental snapshot scans
 * (catches same-millisecond overwrites of critical files like level.dat, playerdata, and configs).
 * Larger files (e.g. .mca region files) use (size, mtimeMs) as a fast-path unchanged check.
 */
export const SMALL_FILE_HASH_BYTES = 64 * 1024;

export interface SnapshotFileEntry {
    size: number;
    mtimeMs: number;
    hash: string;
    /** Ordered SHA-256 chunk hashes when stored with the chunk-dedup engine */
    chunks?: string[];
}

export interface SnapshotManifest {
    /** Files present in this snapshot's zip (all files for a base snapshot; added/modified files for a delta) */
    entries: Record<string, SnapshotFileEntry>;
    /** Relative POSIX paths removed relative to the parent snapshot (always empty for a base snapshot) */
    deleted: string[];
    /** Relative POSIX paths stored as binary patches (`<path>.mcdp`) inside a binary-diff delta zip */
    patched?: string[];
}

export interface SnapshotNode {
    id: string;
    snapshotType: 'base' | 'delta' | 'full';
    parentId?: string | null;
}

export interface SnapshotLayer {
    /** Absolute path to the local zip file on disk */
    zipPath: string;
    /** Paths deleted by this layer relative to the previous layer */
    deleted: string[];
    /** Relative POSIX paths stored as `<path>.mcdp` binary patches inside zipPath */
    patched?: string[];
    /** Number of file entries expected inside zipPath (0 skips extraction) */
    entryCount: number;
}

export function hashBuffer(buffer: Buffer): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function serializeManifest(manifest: SnapshotManifest): Buffer {
    return gzipSync(Buffer.from(JSON.stringify(manifest), 'utf8'));
}

/** Safely extracts a Node Buffer from a Buffer, Uint8Array, or MongoDB BSON Binary returned by Mongoose. */
export function extractBinaryBuffer(value: unknown): Buffer | null {
    if (!value) return null;
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) {
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
    if (typeof value === 'object') {
        const bin = value as {
            buffer?: unknown;
            position?: number;
            length?: () => number;
            value?: (asRaw?: boolean) => unknown;
        };
        if (typeof bin.buffer === 'object' && bin.buffer !== null && (Buffer.isBuffer(bin.buffer) || bin.buffer instanceof Uint8Array)) {
            const raw = Buffer.isBuffer(bin.buffer)
                ? bin.buffer
                : Buffer.from(bin.buffer.buffer, bin.buffer.byteOffset, bin.buffer.byteLength);
            const len = typeof bin.length === 'function' ? bin.length() : typeof bin.position === 'number' ? bin.position : raw.length;
            return raw.subarray(0, len);
        }
        if (typeof bin.value === 'function') {
            const raw = bin.value(true);
            if (Buffer.isBuffer(raw)) return raw;
            if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        }
    }
    return null;
}

export function deserializeManifest(data: Buffer): SnapshotManifest {
    const parsed = JSON.parse(gunzipSync(data).toString('utf8')) as Partial<SnapshotManifest>;
    return {
        entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
        deleted: Array.isArray(parsed.deleted) ? parsed.deleted.filter((item): item is string => typeof item === 'string') : [],
        ...(Array.isArray(parsed.patched) ? { patched: parsed.patched.filter((item): item is string => typeof item === 'string') } : {}),
    };
}

/** Replays manifests from base to target and returns the complete effective file map at target. */
export function computeEffectiveManifest(chain: SnapshotManifest[]): Record<string, SnapshotFileEntry> {
    const state: Record<string, SnapshotFileEntry> = {};
    for (const layer of chain) {
        for (const removed of layer.deleted) {
            delete state[removed];
        }
        for (const [relPath, meta] of Object.entries(layer.entries)) {
            state[relPath] = meta;
        }
    }
    return state;
}

export function summarizeEffectiveManifest(effective: Record<string, SnapshotFileEntry>): { totalSizeBytes: number; fileCount: number } {
    let totalSizeBytes = 0;
    let fileCount = 0;
    for (const meta of Object.values(effective)) {
        totalSizeBytes += meta.size;
        fileCount += 1;
    }
    return { totalSizeBytes, fileCount };
}

/**
 * Computes the exact manifest resulting from folding `parent` into `child` (so `child` replaces `parent`
 * in the chain without losing a single file or deletion).
 *
 * - If `parent` is a base snapshot (`parentIsBase === true`), the merged result is a new base with `deleted: []`.
 * - If `parent` is a middle delta snapshot, the merged result is a delta relative to `parent`'s parent.
 */
export function mergeManifests(parent: SnapshotManifest, child: SnapshotManifest, parentIsBase: boolean): SnapshotManifest {
    const entries: Record<string, SnapshotFileEntry> = { ...parent.entries };
    for (const removed of child.deleted) {
        delete entries[removed];
    }
    for (const [relPath, meta] of Object.entries(child.entries)) {
        entries[relPath] = meta;
    }

    if (parentIsBase) {
        return { entries, deleted: [] };
    }

    const deleted = new Set<string>(parent.deleted);
    for (const removed of child.deleted) {
        deleted.add(removed);
    }
    for (const relPath of Object.keys(child.entries)) {
        deleted.delete(relPath);
    }
    return { entries, deleted: [...deleted].sort((a, b) => a.localeCompare(b)) };
}

/**
 * Resolves the ordered chain `[base, delta1, ..., target]` ending at `targetId`.
 * Throws if a parent link is missing or a cycle is detected.
 */
export function resolveChain<T extends SnapshotNode>(nodes: T[], targetId: string): T[] {
    const byId = new Map(nodes.map(node => [node.id, node]));
    const chain: T[] = [];
    const visited = new Set<string>();

    let current = byId.get(targetId);
    if (!current) {
        throw new Error(`Snapshot ${targetId} was not found.`);
    }

    for (;;) {
        if (visited.has(current.id)) {
            throw new Error(`Cycle detected in snapshot chain at ${current.id}.`);
        }
        visited.add(current.id);
        chain.push(current);

        if (current.snapshotType !== 'delta' || !current.parentId) {
            break;
        }
        const parent = byId.get(current.parentId);
        if (!parent) {
            throw new Error(`Missing parent snapshot ${current.parentId} for ${current.id}.`);
        }
        current = parent;
    }

    return chain.reverse();
}

/** Returns the immediate child snapshot whose `parentId` matches `parentId`, if any. */
export function findChildSnapshot<T extends SnapshotNode>(nodes: T[], parentId: string): T | null {
    return nodes.find(node => node.snapshotType === 'delta' && node.parentId === parentId) ?? null;
}

/** Resolves a POSIX relative path inside `root` and refuses traversal or NUL bytes. */
function resolveWithinDir(root: string, relPath: string): string | null {
    if (!relPath || relPath.includes('\0')) return null;
    const parts = relPath.replace(/\\/g, '/').split('/').filter(part => part !== '' && part !== '.');
    if (parts.length === 0 || parts.includes('..')) return null;
    const resolvedRoot = path.resolve(root);
    const absolute = path.resolve(resolvedRoot, ...parts);
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    return absolute.startsWith(prefix) ? absolute : null;
}

/**
 * Streams all entries from a zip archive (including > 2 GiB / ZIP64 files) safely into `destDir`,
 * rejecting zip-slip traversal entries.
 */
async function extractZipSafely(zipPath: string, destDir: string): Promise<void> {
    const reader = await StreamingZipReader.open(zipPath);
    for (const entry of reader.entries) {
        if (entry.isDirectory) continue;
        const targetPath = resolveWithinDir(destDir, entry.name);
        if (!targetPath) continue;
        await reader.extractEntryToFile(entry, targetPath);
    }
}

/**
 * Reconstructs a single file directly from an ordered snapshot chain of `StreamingZipReader`s
 * without extracting the rest of the archive to disk. Handles deletions and MCDP binary patches.
 */
export async function readFileFromChain(
    readers: StreamingZipReader[],
    layers: Array<{ deleted: string[]; patched?: string[] }>,
    relPath: string,
): Promise<Buffer | null> {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    let current: Buffer | null = null;

    for (let i = 0; i < readers.length; i += 1) {
        const reader = readers[i];
        const layer = layers[i];
        if (layer.deleted.includes(normalized)) {
            current = null;
        }
        const isPatched = Boolean(layer.patched && layer.patched.includes(normalized));
        if (isPatched) {
            if (!current) {
                throw new Error(`Missing base content for binary patch "${normalized}".`);
            }
            const patchBuf = await reader.readEntryBuffer(`${normalized}${BINARY_PATCH_SUFFIX}`);
            if (!patchBuf) {
                throw new Error(`Missing binary patch "${normalized}${BINARY_PATCH_SUFFIX}".`);
            }
            current = applyBinaryPatch(current, patchBuf);
        } else {
            const fullBuf = await reader.readEntryBuffer(normalized);
            if (fullBuf !== null) {
                current = fullBuf;
            }
        }
    }

    return current;
}

/** Applies a sequence of snapshot layers into `destDir`, deleting removed paths, extracting zips, and applying binary patches in order. */
export async function materializeLayersToDir(layers: SnapshotLayer[], destDir: string): Promise<void> {
    await fsp.mkdir(destDir, { recursive: true });
    for (const layer of layers) {
        for (const removed of layer.deleted) {
            const target = resolveWithinDir(destDir, removed);
            if (target) {
                await fsp.rm(target, { recursive: true, force: true }).catch(() => undefined);
            }
        }
        if (layer.entryCount > 0) {
            await extractZipSafely(layer.zipPath, destDir);
        }
        if (layer.patched && layer.patched.length > 0) {
            for (const rel of layer.patched) {
                const targetPath = resolveWithinDir(destDir, rel);
                const patchPath = resolveWithinDir(destDir, `${rel}${BINARY_PATCH_SUFFIX}`);
                if (!targetPath || !patchPath) {
                    throw new Error(`Invalid binary patch path: ${rel}`);
                }
                const sourceData = await fsp.readFile(/*turbopackIgnore: true*/ targetPath);
                const patchData = await fsp.readFile(/*turbopackIgnore: true*/ patchPath);
                const reconstructed = applyBinaryPatch(sourceData, patchData);
                await fsp.writeFile(targetPath, reconstructed);
                await fsp.rm(patchPath, { force: true }).catch(() => undefined);
            }
        }
    }
}

async function* walkLocalFiles(root: string, rel = ''): AsyncGenerator<{ abs: string; rel: string }> {
    const dir = rel ? path.join(root, rel) : root;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
        const abs = path.join(root, ...nextRel.split('/'));
        if (entry.isDirectory()) {
            yield* walkLocalFiles(root, nextRel);
        } else if (entry.isFile()) {
            yield { abs, rel: nextRel };
        }
    }
}

/** Writes every regular file inside `sourceDir` into a zip file at `outZipPath` using streaming file reads. */
export async function writeZipFromDirectory(sourceDir: string, outZipPath: string): Promise<number> {
    const zip = new yazl.ZipFile();
    const out = fs.createWriteStream(outZipPath);
    const done = pipeline(zip.outputStream as unknown as Readable, out);

    try {
        for await (const file of walkLocalFiles(sourceDir)) {
            zip.addFile(file.abs, file.rel, { compress: true });
        }
        zip.end();
        await done;
        return (await fsp.stat(outZipPath)).size;
    } catch (error) {
        out.destroy();
        await fsp.rm(outZipPath, { force: true }).catch(() => undefined);
        throw error;
    }
}

/**
 * Materializes `layers` into a temporary directory and returns a readable zip stream representing the
 * complete stitched backup. Automatically cleans up the temporary directory when the stream closes.
 */
export async function createStitchedZipStream(
    layers: SnapshotLayer[],
    onCleanup?: () => Promise<void> | void,
): Promise<Readable> {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mc-snap-dl-'));
    let cleaned = false;
    const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        if (onCleanup) await onCleanup();
    };

    try {
        await materializeLayersToDir(layers, tempDir);
    } catch (error) {
        await cleanup();
        throw error;
    }

    const zip = new yazl.ZipFile();
    const out = new PassThrough();
    out.once('close', () => {
        void cleanup();
    });
    (zip.outputStream as unknown as Readable).on('error', error => {
        if (!out.destroyed) out.destroy(error);
    });
    (zip.outputStream as unknown as Readable).pipe(out);

    void (async () => {
        try {
            for await (const file of walkLocalFiles(tempDir)) {
                if (out.destroyed) return;
                zip.addFile(file.abs, file.rel, { compress: true });
            }
            if (!out.destroyed) {
                zip.end();
            }
        } catch (error) {
            if (!out.destroyed) out.destroy(error as Error);
        }
    })();

    return out;
}

export interface MergeSnapshotOptions {
    /** Reconstructs a file's bytes as of `parent` (across `[base, ..., parent]`) when merging two deltas. */
    resolveParentFile?: (relPath: string) => Promise<Buffer | null>;
    /** Reconstructs a file's bytes as of `parent`'s parent (`grandparent`) to re-emit a compact binary patch. */
    resolveGrandparentFile?: (relPath: string) => Promise<Buffer | null>;
}

/**
 * Merges a parent snapshot zip + manifest with its immediate child snapshot zip + manifest into
 * `outZipPath` using raw-deflate entry copying (no extraction to /tmp, no recompression of untouched files).
 *
 * When `parent` is itself a delta (e.g. pruning oldest `auto` deltas after a `manual` base),
 * `options.resolveParentFile` and `options.resolveGrandparentFile` allow reconstructing chained
 * `.mcdp` binary patches (or patches against files unmodified in `parent`) losslessly while keeping
 * the merged delta compact.
 */
export async function mergeSnapshotZipFiles(
    parent: { layer: SnapshotLayer; manifest: SnapshotManifest; isBase: boolean },
    child: { layer: SnapshotLayer; manifest: SnapshotManifest },
    outZipPath: string,
    options?: MergeSnapshotOptions,
): Promise<{ sizeBytes: number; manifest: SnapshotManifest }> {
    const parentReader = parent.layer.entryCount > 0 ? await StreamingZipReader.open(parent.layer.zipPath) : null;
    const childReader = child.layer.entryCount > 0 ? await StreamingZipReader.open(child.layer.zipPath) : null;
    const writer = await StreamingZipWriter.open(outZipPath);

    const deletedSet = new Set(child.layer.deleted.map(p => p.replace(/\\/g, '/').replace(/^\/+/, '')));
    const childPatchedSet = new Set((child.layer.patched ?? []).map(p => p.replace(/\\/g, '/').replace(/^\/+/, '')));
    const parentPatchedSet = new Set((parent.layer.patched ?? []).map(p => p.replace(/\\/g, '/').replace(/^\/+/, '')));
    const childPlainNames = new Set(
        (childReader?.entries ?? [])
            .filter(entry => !entry.isDirectory)
            .map(entry => entry.name),
    );
    const parentPatchEntries = new Set<string>();
    for (const rel of parentPatchedSet) {
        parentPatchEntries.add(`${rel}${BINARY_PATCH_SUFFIX}`);
    }
    const childPatchEntries = new Set<string>();
    for (const rel of childPatchedSet) {
        childPatchEntries.add(`${rel}${BINARY_PATCH_SUFFIX}`);
    }

    try {
        // 1. Copy untouched entries straight from parent.zip (zero inflate/deflate)
        if (parentReader) {
            for (const entry of parentReader.entries) {
                if (entry.isDirectory) continue;
                // Skip if deleted, overridden by child plain entry, or replaced by child patch
                if (deletedSet.has(entry.name)) continue;
                if (childPlainNames.has(entry.name)) continue;
                if (childPatchedSet.has(entry.name)) continue;
                // Skip old parent .mcdp patch if child replaces or deletes the target file
                if (parentPatchEntries.has(entry.name)) {
                    const baseName = entry.name.slice(0, -BINARY_PATCH_SUFFIX.length);
                    if (deletedSet.has(baseName) || childPlainNames.has(baseName) || childPatchedSet.has(baseName)) {
                        continue;
                    }
                }
                await writer.copyRawEntry(parentReader, entry);
            }
        }

        // 2. Copy new/overridden plain entries straight from child.zip (zero inflate/deflate)
        if (childReader) {
            for (const entry of childReader.entries) {
                if (entry.isDirectory) continue;
                if (childPatchEntries.has(entry.name)) continue;
                await writer.copyRawEntry(childReader, entry);
            }
        }

        // 3. Apply any child binary patches (only for files patched relative to parent)
        const survivingPatched: string[] = [];
        for (const rel of parentPatchedSet) {
            if (!deletedSet.has(rel) && !childPlainNames.has(rel) && !childPatchedSet.has(rel)) {
                survivingPatched.push(rel);
            }
        }

        for (const rel of childPatchedSet) {
            if (!childReader) {
                throw new Error(`Cannot apply binary patch for "${rel}": missing child reader.`);
            }
            const patchEntryName = `${rel}${BINARY_PATCH_SUFFIX}`;
            const patchBuf = await childReader.readEntryBuffer(patchEntryName);
            if (!patchBuf) {
                throw new Error(`Missing binary patch entry "${patchEntryName}".`);
            }
            let sourceBuf = parentReader ? await parentReader.readEntryBuffer(rel) : null;
            if (sourceBuf === null && options?.resolveParentFile) {
                sourceBuf = await options.resolveParentFile(rel);
            }
            if (sourceBuf === null) {
                throw new Error(
                    parentPatchedSet.has(rel)
                        ? `Cannot merge chained binary patches for "${rel}" without base content.`
                        : `Missing source file "${rel}" in parent snapshot for binary patch.`,
                );
            }

            const reconstructed = applyBinaryPatch(sourceBuf, patchBuf);
            if (!parent.isBase && options?.resolveGrandparentFile) {
                const grandparentBuf = await options.resolveGrandparentFile(rel);
                if (grandparentBuf !== null) {
                    const repatch = createPatchIfSmaller(grandparentBuf, reconstructed);
                    if (repatch) {
                        await writer.addBuffer(patchEntryName, repatch);
                        survivingPatched.push(rel);
                        continue;
                    }
                }
            }
            await writer.addBuffer(rel, reconstructed);
        }

        const sizeBytes = await writer.finalize();
        const manifest = mergeManifests(parent.manifest, child.manifest, parent.isBase);
        if (survivingPatched.length > 0) {
            manifest.patched = survivingPatched;
        }
        return { sizeBytes, manifest };
    } catch (error) {
        await writer.abort();
        await fsp.rm(outZipPath, { force: true }).catch(() => undefined);
        throw error;
    }
}
