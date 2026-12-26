import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { crc32 as zlibCrc32 } from 'node:zlib';
import serverStorage, { getLocalStorageRoot } from '@/lib/server/storage';
import { isHiddenFromUsers } from '@/lib/server/accessPolicy';
import { findWorldFolders, type BackupScope } from '@/lib/server/backup';
import { SMALL_FILE_HASH_BYTES, type SnapshotFileEntry } from './snapshots';
import { StreamingZipReader } from './zipReader';

const SKIPPED_TOP_DIRS = new Set(['logs', 'cache', '.backups']);
const SKIPPED_FILES = new Set(['session.lock']);

export interface RestoreStats {
    filesRestored: number;
    filesSkipped: number;
    filesRemoved: number;
    bytesWritten: number;
}

export interface SnapshotChainRecord {
    id: string;
    snapshotType: 'base' | 'delta' | 'full';
    engine: 'binary-diff' | 'chunk-dedup' | 'file-zip';
    scope: BackupScope;
    location: 'storage' | 'custom';
    parentId?: string | null;
    createdAtMs: number;
}

function normalizeRelPath(relPath: string): string | null {
    if (!relPath || relPath.includes('\0')) return null;
    const parts = relPath.replace(/\\/g, '/').split('/').filter(part => part !== '' && part !== '.');
    if (parts.length === 0 || parts.includes('..')) return null;
    return parts.join('/');
}

function shouldProtectFromDelete(rel: string, raw = false): boolean {
    const base = path.posix.basename(rel).toLowerCase();
    if (SKIPPED_FILES.has(base) || /\.(lck|partial)$/i.test(base)) return true;
    const top = rel.split('/')[0].toLowerCase();
    if (top === '.backups' || (!raw && SKIPPED_TOP_DIRS.has(top))) return true;
    if (!raw && isHiddenFromUsers(`/${rel}`) && base !== 'paper-global.yml' && base !== 'paper.yml') return true;
    return false;
}

function getLocalAbsolute(base: string, rel?: string): string | null {
    const localRoot = getLocalStorageRoot();
    if (!localRoot) return null;
    const resolvedRoot = path.resolve(localRoot);
    const normalizedBase = normalizeRelPath(base);
    const normalizedRel = rel ? normalizeRelPath(rel) : null;
    if (rel && !normalizedRel) return null;

    const abs = path.resolve(
        resolvedRoot,
        ...(normalizedBase ? normalizedBase.split('/') : []),
        ...(normalizedRel ? normalizedRel.split('/') : []),
    );
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    if (abs !== resolvedRoot && !abs.startsWith(prefix)) return null;
    return abs;
}

async function listLiveFiles(base: string, scope: BackupScope, targetPaths: Set<string>): Promise<string[]> {
    let scanRoots: string[];
    if (scope === 'worlds') {
        const discovered = await findWorldFolders(base).catch(() => [] as string[]);
        const fromTarget = new Set<string>();
        for (const rel of targetPaths) {
            const first = rel.split('/')[0];
            if (first && !SKIPPED_TOP_DIRS.has(first.toLowerCase())) {
                fromTarget.add(first);
            }
        }
        scanRoots = [...new Set([...discovered, ...fromTarget])];
    } else {
        scanRoots = [''];
    }

    const result: string[] = [];
    const walk = async (folder: string) => {
        let entries;
        try {
            entries = await serverStorage.getDirectoryContents(folder ? `${base}/${folder}` : base);
        } catch {
            return;
        }
        for (const entry of entries) {
            const rel = folder ? `${folder}/${entry.basename}` : entry.basename;
            if (entry.type === 'directory') {
                const lower = entry.basename.toLowerCase();
                if (lower === '.backups' || (!folder && SKIPPED_TOP_DIRS.has(lower))) continue;
                await walk(rel);
            } else {
                if (shouldProtectFromDelete(rel)) continue;
                result.push(rel);
            }
        }
    };

    for (const root of scanRoots) {
        await walk(root);
    }
    return result;
}

async function writeFileAtomic(base: string, rel: string, data: Buffer, mtimeMs?: number): Promise<void> {
    const localAbs = getLocalAbsolute(base, rel);
    if (localAbs) {
        await fsp.mkdir(path.dirname(localAbs), { recursive: true });
        const tmp = `${localAbs}.rollback.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
            await fsp.writeFile(tmp, data);
            if (mtimeMs && Number.isFinite(mtimeMs) && mtimeMs > 0) {
                const dt = new Date(mtimeMs);
                await fsp.utimes(tmp, dt, dt).catch(() => undefined);
            }
            await fsp.rename(tmp, localAbs);
        } catch (error) {
            await fsp.rm(tmp, { force: true }).catch(() => undefined);
            throw error;
        }
        return;
    }

    // WebDAV fallback: ensure parent directories exist and upload
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) {
        const dir = `${base}/${parts.slice(0, i).join('/')}`;
        if (!(await serverStorage.exists(dir))) {
            await serverStorage.createDirectory(dir).catch(() => undefined);
        }
    }
    await serverStorage.uploadFile(`${base}/${rel}`, data, true);
}

async function removeFileAndEmptyParents(base: string, rel: string): Promise<void> {
    const localAbs = getLocalAbsolute(base, rel);
    if (localAbs) {
        await fsp.rm(localAbs, { force: true }).catch(() => undefined);
        const baseAbs = getLocalAbsolute(base);
        if (baseAbs) {
            let dir = path.dirname(localAbs);
            const resolvedBase = path.resolve(/*turbopackIgnore: true*/ baseAbs);
            while (dir !== resolvedBase && dir.startsWith(resolvedBase + path.sep)) {
                const entries = await fsp.readdir(/*turbopackIgnore: true*/ dir).catch(() => ['non-empty']);
                if (entries.length > 0) break;
                await fsp.rmdir(dir).catch(() => undefined);
                dir = path.dirname(dir);
            }
        }
        return;
    }
    await serverStorage.deleteFile(`${base}/${rel}`).catch(() => undefined);
}

function sha256Hex(buf: Buffer): string {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Differentially restores `targetFiles` onto `base`, writing ONLY files that are missing or differ
 * from the target snapshot, and deleting ONLY files that were added after the target snapshot (within scope).
 */
export async function applyDifferentialRestore(
    base: string,
    targetFiles: Record<string, SnapshotFileEntry>,
    readTargetFile: (relPath: string) => Promise<Buffer | null>,
    scope: BackupScope,
): Promise<RestoreStats> {
    const stats: RestoreStats = { filesRestored: 0, filesSkipped: 0, filesRemoved: 0, bytesWritten: 0 };
    const normalizedTargetPaths = new Set<string>();

    for (const [rawRel, meta] of Object.entries(targetFiles)) {
        const rel = normalizeRelPath(rawRel);
        if (!rel) continue;
        normalizedTargetPaths.add(rel);
        if (shouldProtectFromDelete(rel)) {
            stats.filesSkipped += 1;
            continue;
        }

        // Fast-path check on live disk (size + mtimeMs, or SHA-256 for small/touched files)
        const localAbs = getLocalAbsolute(base, rel);
        let unchanged = false;
        if (localAbs) {
            try {
                const liveStat = await fsp.stat(/*turbopackIgnore: true*/ localAbs);
                if (liveStat.isFile() && liveStat.size === meta.size) {
                    if (
                        liveStat.size >= SMALL_FILE_HASH_BYTES &&
                        meta.mtimeMs > 0 &&
                        Math.abs(liveStat.mtimeMs - meta.mtimeMs) < 1
                    ) {
                        unchanged = true;
                    } else if (meta.hash) {
                        const liveData = await fsp.readFile(/*turbopackIgnore: true*/ localAbs);
                        if (sha256Hex(liveData) === meta.hash) {
                            unchanged = true;
                        }
                    }
                }
            } catch {
                // Missing on disk — restore below
            }
        } else if (meta.hash) {
            try {
                const liveData = await serverStorage.getFileContents(`${base}/${rel}`);
                if (liveData.length === meta.size && sha256Hex(liveData) === meta.hash) {
                    unchanged = true;
                }
            } catch {
                // Missing on WebDAV — restore below
            }
        }

        if (unchanged) {
            stats.filesSkipped += 1;
            continue;
        }

        const data = await readTargetFile(rel);
        if (data === null) {
            throw new Error(`Backup is missing required file "${rel}".`);
        }
        await writeFileAtomic(base, rel, data, meta.mtimeMs);
        stats.filesRestored += 1;
        stats.bytesWritten += data.length;
    }

    // Remove only files added after the target snapshot (within the backup's scope)
    const liveFiles = await listLiveFiles(base, scope, normalizedTargetPaths);
    for (const rel of liveFiles) {
        if (normalizedTargetPaths.has(rel)) continue;
        await removeFileAndEmptyParents(base, rel);
        stats.filesRemoved += 1;
    }

    return stats;
}

/**
 * Differentially restores a standalone zip (no manifest) onto `base`, comparing live file CRC32
 * against the zip Central Directory so unchanged files are never rewritten.
 */
export async function applyDifferentialRestoreFromZip(
    base: string,
    zipPath: string,
    scope: BackupScope,
): Promise<RestoreStats> {
    const reader = await StreamingZipReader.open(zipPath);
    const stats: RestoreStats = { filesRestored: 0, filesSkipped: 0, filesRemoved: 0, bytesWritten: 0 };
    const normalizedTargetPaths = new Set<string>();

    for (const entry of reader.entries) {
        if (entry.isDirectory) continue;
        const rel = normalizeRelPath(entry.name);
        if (!rel) continue;
        normalizedTargetPaths.add(rel);
        if (shouldProtectFromDelete(rel)) {
            stats.filesSkipped += 1;
            continue;
        }

        const localAbs = getLocalAbsolute(base, rel);
        let unchanged = false;
        if (localAbs) {
            try {
                const liveStat = await fsp.stat(/*turbopackIgnore: true*/ localAbs);
                if (liveStat.isFile() && liveStat.size === entry.uncompressedSize) {
                    const liveCrc = await computeFileCrc32(localAbs);
                    if ((liveCrc >>> 0) === (entry.crc32 >>> 0)) {
                        unchanged = true;
                    }
                }
            } catch {
                // Missing on disk — restore below
            }
        } else {
            try {
                const liveData = await serverStorage.getFileContents(`${base}/${rel}`);
                if (liveData.length === entry.uncompressedSize && (zlibCrc32(liveData) >>> 0) === (entry.crc32 >>> 0)) {
                    unchanged = true;
                }
            } catch {
                // Missing on WebDAV — restore below
            }
        }

        if (unchanged) {
            stats.filesSkipped += 1;
            continue;
        }

        if (localAbs) {
            await fsp.mkdir(path.dirname(localAbs), { recursive: true });
            const tmp = `${localAbs}.rollback.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
            try {
                await reader.extractEntryToFile(entry, tmp);
                await fsp.rename(tmp, localAbs);
            } catch (error) {
                await fsp.rm(tmp, { force: true }).catch(() => undefined);
                throw error;
            }
        } else {
            const data = await reader.readEntryBuffer(entry.name);
            if (data === null) continue;
            await writeFileAtomic(base, rel, data);
        }

        stats.filesRestored += 1;
        stats.bytesWritten += entry.uncompressedSize;
    }

    const liveFiles = await listLiveFiles(base, scope, normalizedTargetPaths);
    for (const rel of liveFiles) {
        if (normalizedTargetPaths.has(rel)) continue;
        await removeFileAndEmptyParents(base, rel);
        stats.filesRemoved += 1;
    }

    return stats;
}

async function computeFileCrc32(filePath: string): Promise<number> {
    let crc = 0;
    const stream = fs.createReadStream(filePath);
    for await (const chunk of stream) {
        crc = zlibCrc32(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array), crc);
    }
    return crc >>> 0;
}

/**
 * Finds all incremental snapshots that come strictly AFTER `targetId` in the server's history
 * (and should be deleted when rolling back to `targetId`):
 *   - For chained engines (`file-zip`, `binary-diff`): all descendants linked via `parentId`.
 *   - For `chunk-dedup`: all snapshots of the same `(scope, location)` created strictly after `target`.
 *   - For standalone `full` backups: returns an empty array.
 */
export function findSnapshotsAfter(records: SnapshotChainRecord[], targetId: string): SnapshotChainRecord[] {
    const target = records.find(item => item.id === targetId);
    if (!target || target.snapshotType === 'full') return [];

    if (target.engine === 'chunk-dedup') {
        return records
            .filter(item =>
                item.id !== target.id &&
                item.engine === 'chunk-dedup' &&
                item.scope === target.scope &&
                item.location === target.location &&
                item.createdAtMs > target.createdAtMs,
            )
            .sort((a, b) => b.createdAtMs - a.createdAtMs);
    }

    // BFS descendants in the parentId chain
    const childrenByParent = new Map<string, SnapshotChainRecord[]>();
    for (const item of records) {
        if (!item.parentId) continue;
        const list = childrenByParent.get(item.parentId) ?? [];
        list.push(item);
        childrenByParent.set(item.parentId, list);
    }

    const descendants: SnapshotChainRecord[] = [];
    const visited = new Set<string>([target.id]);
    const queue = [target.id];
    while (queue.length > 0) {
        const current = queue.shift()!;
        for (const child of childrenByParent.get(current) ?? []) {
            if (visited.has(child.id)) continue;
            visited.add(child.id);
            descendants.push(child);
            queue.push(child.id);
        }
    }

    return descendants.sort((a, b) => b.createdAtMs - a.createdAtMs);
}
