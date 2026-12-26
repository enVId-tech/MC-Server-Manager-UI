import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import dbConnect from '@/lib/db/dbConnect';
import Backup, { type IBackup } from '@/lib/objects/Backup';
import BackupManifest from '@/lib/objects/BackupManifest';
import BackupPruneJournal, { type IBackupPruneJournal } from '@/lib/objects/BackupPruneJournal';
import Server, { type IServer } from '@/lib/objects/Server';
import portainer from '@/lib/server/portainer';
import serverStorage, { getLocalStorageRoot } from '@/lib/server/storage';
import { createBackupStream, createChunkDedupSnapshot, createSnapshotStream, findWorldFolders, type BackupScope } from '@/lib/server/backup';
import { createChunkDedupZipStream, garbageCollectChunks, reconstructFileFromChunks } from './chunkStore';
import {
    applyDifferentialRestore,
    applyDifferentialRestoreFromZip,
    findSnapshotsAfter,
    type RestoreStats,
    type SnapshotChainRecord,
} from './restore';
import { clearStartGuard } from '@/lib/server/startGuard';
import { getContainerName } from '@/lib/server/containerNames';
import { getServerFolderPath } from '@/lib/server/serverPaths';
import { listProxies } from '@/lib/server/network/service';
import {
    assertBackupPathWithinRoot,
    buildBackupTarget,
    getBackupRoot,
    getBackupsBaseFolder,
    getStructuredServerBackupFolder,
    isBackupStructurePreserved,
    resolveLocalBackupPath,
    type BackupLocation,
    type BackupTarget,
} from './paths';
import {
    computeEffectiveManifest,
    createStitchedZipStream,
    deserializeManifest,
    extractBinaryBuffer,
    mergeSnapshotZipFiles,
    readFileFromChain,
    resolveChain,
    serializeManifest,
    summarizeEffectiveManifest,
    type SnapshotFileEntry,
    type SnapshotLayer,
    type SnapshotManifest,
} from './snapshots';
import { StreamingZipReader } from './zipReader';
import { getLatestIntervalSlot, getLatestScheduledOccurrence } from './schedule';
import { effectivePolicy, getBackupDefaults, type BackupEngine } from './settings';

/** Most that is held in memory when the storage is WebDAV, which cannot be written as a stream */
const MAX_WEBDAV_BYTES = 1024 * 1024 * 1024;
/** A failing backup is tried again after at most this long */
const RETRY_HOURS = 1;
/** Automatic backups started per run, so a first run on many servers does not read every disk at once */
const PER_RUN = 2;

const running = new Set<string>();

export interface PruneProgress {
    serverId: string;
    active: boolean;
    targetKeep: number;
    total: number;
    completed: number;
    remaining: number;
    removed: number;
    failed: number;
    currentFile: string | null;
    phase: 'scanning' | 'deleting' | 'gc' | 'reversing' | 'done';
    errors: string[];
    skippedRunning?: boolean;
    aborted?: boolean;
    startedAt: string;
    finishedAt: string | null;
}

interface BackupRuntimeState {
    pruning: Set<string>;
    pruneJobs: Map<string, PruneProgress>;
    shutdownRequested: boolean;
}

const RUNTIME_KEY = '__mcBackupPruneRuntime';
const COMPLETED_PRUNE_TTL_MS = 2 * 60 * 1000;

function getRuntime(): BackupRuntimeState {
    const g = globalThis as unknown as Record<string, BackupRuntimeState | undefined>;
    if (!g[RUNTIME_KEY]) {
        g[RUNTIME_KEY] = {
            pruning: new Set<string>(),
            pruneJobs: new Map<string, PruneProgress>(),
            shutdownRequested: false,
        };
    }
    return g[RUNTIME_KEY];
}

const runtime = getRuntime();
const pruning = runtime.pruning;
const pruneJobs = runtime.pruneJobs;

export class PruneAbortedError extends Error {
    constructor(message = 'Backup prune interrupted and reversed safely.') {
        super(message);
        this.name = 'PruneAbortedError';
    }
}

/** Signals any active prune jobs to stop and reverse their in-progress merge cleanly. */
export function requestPruneAbort(): void {
    runtime.shutdownRequested = true;
}

/** Returns true if shutdown/interruption has requested active prune jobs to stop and reverse. */
export function isPruneAbortRequested(): boolean {
    return runtime.shutdownRequested;
}

/** Resets the shutdown abort flag (used by tests or after a controlled recovery). */
export function resetPruneAbort(): void {
    runtime.shutdownRequested = false;
}

/** Waits up to `timeoutMs` for any active in-process prune jobs to finish stopping/reversing. */
export async function waitForActivePrunesToStop(timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (pruning.size > 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    return pruning.size === 0;
}

/**
 * Pure commit-point recovery decision for a persisted BackupPruneJournal entry:
 *   - `parentStillExists === true`: commit point (`Backup.deleteOne(parent)`) was NOT reached,
 *     so reverse all child file/manifest/DB mutations back to the pre-prune state.
 *   - `parentStillExists === false`: commit point PASSED, so finalize cleanup of any leftover files.
 */
export function decideJournalRecoveryAction(parentStillExists: boolean): 'reverse' | 'finalize' {
    return parentStillExists ? 'reverse' : 'finalize';
}

function cloneProgress(progress: PruneProgress): PruneProgress {
    return { ...progress, errors: [...progress.errors] };
}

function pruneExpiredJobs(now = Date.now()): void {
    for (const [id, job] of pruneJobs.entries()) {
        if (job.active || !job.finishedAt) continue;
        const finishedMs = Date.parse(job.finishedAt);
        if (Number.isFinite(finishedMs) && now - finishedMs > COMPLETED_PRUNE_TTL_MS) {
            pruneJobs.delete(id);
        }
    }
}

export function getPruneProgress(serverId: string): PruneProgress | null {
    pruneExpiredJobs();
    const job = pruneJobs.get(serverId);
    return job ? cloneProgress(job) : null;
}

export function getAllPruneProgress(): Record<string, PruneProgress> {
    pruneExpiredJobs();
    const out: Record<string, PruneProgress> = {};
    for (const [id, job] of pruneJobs.entries()) {
        out[id] = cloneProgress(job);
    }
    return out;
}

export function computePrunePercent(progress: Pick<PruneProgress, 'total' | 'completed'>): number {
    if (progress.total <= 0) return 100;
    return Math.max(0, Math.min(100, Math.round((progress.completed / progress.total) * 100)));
}

export interface PruneResult {
    removed: number;
    errors: string[];
    skippedRunning?: boolean;
    aborted?: boolean;
}

/**
 * Pure helper: selects the oldest automatic (`kind === 'auto'`) backups exceeding `keep`,
 * ordered oldest-first so rolling chains forward preserves all newer kept backups.
 * Manual backups are never selected.
 */
export function selectSurplusAutoBackups<T extends { _id: unknown; kind: string; createdAt: Date | string }>(
    backups: T[],
    keep: number,
): T[] {
    const safeKeep = Math.max(0, Math.floor(Number.isFinite(keep) ? keep : 0));
    const automatic = backups
        .filter(item => item.kind === 'auto')
        .sort((a, b) => {
            const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
            if (diff !== 0) return diff;
            return String(b._id).localeCompare(String(a._id));
        });
    return automatic.slice(safeKeep).reverse();
}

function stamp(date: Date): string {
    return date.toISOString().replace(/\.\d+Z$/, '').replace('T', '_').replace(/:/g, '-');
}

async function saveManifest(backupId: string, manifest: SnapshotManifest): Promise<void> {
    await BackupManifest.updateOne(
        { backupId },
        { $set: { backupId, data: serializeManifest(manifest) } },
        { upsert: true },
    );
}

async function loadManifest(backupId: string): Promise<SnapshotManifest | null> {
    const doc = await BackupManifest.findOne({ backupId });
    const buffer = extractBinaryBuffer(doc?.data);
    if (!buffer) return null;
    return deserializeManifest(buffer);
}

async function deleteManifest(backupId: string): Promise<void> {
    await BackupManifest.deleteOne({ backupId });
}

/** Streams a zip directly to a local filesystem path inside the given root, rejecting symlink escapes */
async function writeLocalZip(root: string, target: string, source: Readable): Promise<number> {
    await fsp.mkdir(root, { recursive: true });
    await assertBackupPathWithinRoot(root, target, false);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await assertBackupPathWithinRoot(root, target, false);

    const partial = `${target}.partial`;
    try {
        await pipeline(source, fs.createWriteStream(partial));
        await fsp.rename(partial, target);
    } catch (error) {
        await fsp.rm(partial, { force: true });
        throw error;
    }
    return (await fsp.stat(target)).size;
}

/** Writes a zip stream to custom BACKUP_PATH or storage. Local storage is written as a stream, WebDAV in one piece */
async function writeZip(target: BackupTarget, source: Readable): Promise<number> {
    if (target.location === 'custom') {
        const backupRoot = getBackupRoot();
        if (!backupRoot || !target.absolutePath) {
            throw new Error('BACKUP_PATH is not configured.');
        }
        return writeLocalZip(backupRoot, target.absolutePath, source);
    }

    const localRoot = getLocalStorageRoot();
    const localTarget = resolveLocalBackupPath(target, { localStorageRoot: localRoot });
    if (localRoot && localTarget) {
        return writeLocalZip(localRoot, localTarget, source);
    }

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of source) {
        const buffer = Buffer.from(chunk as Buffer);
        size += buffer.length;
        if (size > MAX_WEBDAV_BYTES) throw new Error('The backup is too large to store over WebDAV. Use local storage for big servers.');
        chunks.push(buffer);
    }
    const folders = [...new Set([getBackupsBaseFolder(), target.folder])];
    for (const part of folders) {
        if (!(await serverStorage.exists(part))) await serverStorage.createDirectory(part);
    }
    await serverStorage.uploadFile(target.path, Buffer.concat(chunks), true);
    return size;
}

/** Resolves a backup zip to a local file path, downloading to a temp file when stored over WebDAV. */
async function materializeZipPath(
    backup: Pick<IBackup, 'path' | 'location'>,
): Promise<{ zipPath: string; cleanup?: () => Promise<void> }> {
    if (backup.location === 'custom') {
        const backupRoot = getBackupRoot();
        if (!backupRoot) {
            throw new Error('This backup is stored in a custom backup folder, but BACKUP_PATH is not configured.');
        }
        const local = resolveLocalBackupPath(backup, { backupRoot });
        if (!local) throw new Error('The backup path is invalid.');
        await assertBackupPathWithinRoot(backupRoot, local, true);
        await fsp.access(local);
        return { zipPath: local };
    }

    const localRoot = getLocalStorageRoot();
    const local = resolveLocalBackupPath(backup, { localStorageRoot: localRoot });
    if (localRoot && local) {
        await assertBackupPathWithinRoot(localRoot, local, true);
        await fsp.access(local);
        return { zipPath: local };
    }

    const buffer = await serverStorage.getFileContents(backup.path);
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mc-snap-zip-'));
    const tempFile = path.join(tempDir, 'layer.zip');
    await fsp.writeFile(tempFile, buffer);
    return {
        zipPath: tempFile,
        cleanup: () => fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined),
    };
}

/** Removes the physical file of a single backup without touching its DB record or children. */
async function deleteBackupFile(backup: Pick<IBackup, 'path' | 'location'>): Promise<void> {
    if (backup.location === 'custom') {
        const backupRoot = getBackupRoot();
        if (!backupRoot) {
            throw new Error('This backup is stored in a custom backup folder, but BACKUP_PATH is not configured.');
        }
        const local = resolveLocalBackupPath(backup, { backupRoot });
        if (local) {
            try {
                await assertBackupPathWithinRoot(backupRoot, local, false);
                await fsp.rm(local, { force: true });
            } catch (error) {
                if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                    throw error;
                }
            }
        }
    } else {
        try {
            await serverStorage.deleteFile(backup.path);
        } catch {
            // A file that is already gone is what was wanted
        }
    }
}

/** The raw zip file of a single backup as a stream. */
export async function readBackup(backup: Pick<IBackup, 'path' | 'location'>): Promise<Readable> {
    if (backup.location === 'custom') {
        const backupRoot = getBackupRoot();
        if (!backupRoot) {
            throw new Error('This backup is stored in a custom backup folder, but BACKUP_PATH is not configured.');
        }
        const local = resolveLocalBackupPath(backup, { backupRoot });
        if (!local) throw new Error('The backup path is invalid.');
        await assertBackupPathWithinRoot(backupRoot, local, true);
        await fsp.access(local);
        return fs.createReadStream(local);
    }

    const localRoot = getLocalStorageRoot();
    const local = resolveLocalBackupPath(backup, { localStorageRoot: localRoot });
    if (localRoot && local) {
        await assertBackupPathWithinRoot(localRoot, local, true);
        await fsp.access(local);
        return fs.createReadStream(local);
    }
    return Readable.from(await serverStorage.getFileContents(backup.path));
}

export interface BackupDownload {
    stream: Readable;
    /** Exact Content-Length when streaming a standalone base/full zip directly; undefined when stitching on the fly */
    contentLength?: number;
}

/** Garbage-collects unreferenced chunks in `location` by checking all remaining chunk-dedup manifests there. */
async function gcChunksForLocation(location: BackupLocation): Promise<void> {
    const remaining = await Backup.find({ engine: 'chunk-dedup' }, '_id location').lean<Array<{ _id: unknown; location?: BackupLocation }>>();
    const referenced = new Set<string>();
    for (const item of remaining) {
        if ((item.location ?? 'storage') !== location) continue;
        const manifest = await loadManifest(String(item._id)).catch(() => null);
        if (!manifest) continue;
        for (const meta of Object.values(manifest.entries)) {
            if (Array.isArray(meta.chunks)) {
                for (const hash of meta.chunks) referenced.add(hash);
            }
        }
    }
    await garbageCollectChunks(location, referenced).catch(error => {
        console.warn('[backups] chunk GC warning:', error instanceof Error ? error.message : error);
    });
}

/**
 * Opens a complete downloadable zip for any backup, regardless of which engine stored it:
 *   - 'chunk-dedup': streams files directly from the content-addressed chunk store
 *   - 'file-zip' / 'binary-diff' delta: stitches chain `[base, ..., target]` (applying any MCDP patches)
 *   - 'base' / legacy 'full': streams the standalone zip directly with Content-Length
 */
export async function openBackupDownload(backup: IBackup): Promise<BackupDownload> {
    await dbConnect();

    if (backup.engine === 'chunk-dedup') {
        const manifest = await loadManifest(String(backup._id));
        if (!manifest) throw new Error('Snapshot manifest is missing.');
        const location: BackupLocation = backup.location === 'custom' ? 'custom' : 'storage';
        return {
            stream: createChunkDedupZipStream(location, manifest.entries),
        };
    }

    if (backup.snapshotType !== 'delta') {
        return {
            stream: await readBackup(backup),
            contentLength: backup.sizeBytes,
        };
    }

    const all = await Backup.find({ serverId: backup.serverId });
    const byId = new Map(all.map(item => [String(item._id), item]));
    const chainNodes = resolveChain(
        all.map(item => ({
            id: String(item._id),
            snapshotType: (item.snapshotType ?? 'full') as 'base' | 'delta' | 'full',
            parentId: item.parentId ?? null,
        })),
        String(backup._id),
    );

    const cleanups: Array<() => Promise<void>> = [];
    const cleanupAll = async () => {
        for (const fn of cleanups) {
            await fn().catch(() => undefined);
        }
    };

    try {
        const layers: SnapshotLayer[] = [];
        for (const node of chainNodes) {
            const doc = byId.get(node.id);
            if (!doc) throw new Error(`Snapshot ${node.id} is missing.`);
            const manifest = await loadManifest(node.id);
            if (!manifest) throw new Error(`Snapshot manifest for ${node.id} is missing.`);
            const mat = await materializeZipPath(doc);
            if (mat.cleanup) cleanups.push(mat.cleanup);
            layers.push({
                zipPath: mat.zipPath,
                deleted: manifest.deleted,
                patched: manifest.patched,
                entryCount: Object.keys(manifest.entries).length,
            });
        }
        const stream = await createStitchedZipStream(layers, cleanupAll);
        return { stream };
    } catch (error) {
        await cleanupAll();
        throw error;
    }
}

/** Finds the latest valid snapshot chain tail for `(serverId, scope, location, engine)` to base the next delta on. */
async function findLatestSnapshotParent(
    serverId: string,
    scope: BackupScope,
    location: BackupLocation,
    engine: 'file-zip' | 'binary-diff',
): Promise<{ parent: IBackup; effective: Record<string, SnapshotFileEntry>; chain: IBackup[]; manifests: SnapshotManifest[] } | null> {
    const candidates = await Backup.find({ serverId, scope }).sort({ createdAt: -1 });

    // Only chain snapshots stored on the same root (custom BACKUP_PATH vs default storage)
    const compatible = candidates.filter(item => (item.location ?? 'storage') === location);
    if (compatible.length === 0) return null;

    // Start a fresh base chain if the newest backup used a different engine or standalone full mode
    const newestEngine = compatible[0].engine ?? 'file-zip';
    if ((compatible[0].snapshotType ?? 'full') === 'full' || newestEngine !== engine) return null;

    const snapshotCandidates = compatible.filter(
        item => (item.snapshotType === 'base' || item.snapshotType === 'delta') && (item.engine ?? 'file-zip') === engine,
    );
    const byId = new Map(snapshotCandidates.map(item => [String(item._id), item]));
    const nodes = snapshotCandidates.map(item => ({
        id: String(item._id),
        snapshotType: (item.snapshotType ?? 'full') as 'base' | 'delta' | 'full',
        parentId: item.parentId ?? null,
    }));

    for (const candidate of snapshotCandidates) {
        try {
            const chainNodes = resolveChain(nodes, String(candidate._id));
            const chainDocs: IBackup[] = [];
            const manifests: SnapshotManifest[] = [];
            let complete = true;
            for (const node of chainNodes) {
                const doc = byId.get(node.id);
                const manifest = await loadManifest(node.id);
                if (!doc || !manifest) {
                    complete = false;
                    break;
                }
                chainDocs.push(doc);
                manifests.push(manifest);
            }
            if (!complete) continue;
            return {
                parent: candidate,
                effective: computeEffectiveManifest(manifests),
                chain: chainDocs,
                manifests,
            };
        } catch (error) {
            console.warn(`[backups] skipping snapshot chain ending at ${candidate._id}:`, error instanceof Error ? error.message : error);
        }
    }

    return null;
}

/** Finds the latest chunk-dedup snapshot entries for `(serverId, scope, location)` to skip unchanged files quickly. */
async function findLatestChunkDedupEntries(
    serverId: string,
    scope: BackupScope,
    location: BackupLocation,
): Promise<Record<string, SnapshotFileEntry> | null> {
    const latest = await Backup.findOne({ serverId, scope, engine: 'chunk-dedup' }).sort({ createdAt: -1 });
    if (!latest || (latest.location ?? 'storage') !== location) return null;
    const manifest = await loadManifest(String(latest._id)).catch(() => null);
    return manifest?.entries ?? null;
}

/** Secrets that must not be in any backup: the forwarding secrets of the proxies and the server's RCON password */
export async function collectSecrets(server: IServer): Promise<string[]> {
    const proxies = await listProxies().catch(() => []);
    const values = [...proxies.map(proxy => proxy.secret), server.serverConfig?.rconPassword];
    return [...new Set(values.filter((value): value is string => typeof value === 'string' && value.length >= 8))];
}

/**
 * Asks a running server to flush its world to disk and stop writing while the files are copied, and returns a
 * function that lets it write again. Best effort: a server without RCON is copied as it is.
 */
async function pauseSaving(server: IServer): Promise<() => Promise<void>> {
    const nothing = async () => undefined;
    try {
        const environmentId = await portainer.getValidEnvironmentId(server.environmentId ?? (process.env.PORTAINER_ENV_ID ? parseInt(process.env.PORTAINER_ENV_ID, 10) : null));
        const container = await portainer.getContainerByIdentifier(getContainerName(server), environmentId);
        if (!container || container.State !== 'running') return nothing;
        const rcon = (command: string) => portainer.executeCommand(container.Id, `rcon-cli ${command}`, environmentId);
        const off = await rcon('save-off');
        if (off.exitCode !== 0) return nothing;
        await rcon('save-all flush').catch(() => undefined);
        return async () => {
            try {
                await rcon('save-on');
            } catch (error) {
                console.warn(`[backups] could not switch saving back on for ${server.serverName}:`, error instanceof Error ? error.message : error);
            }
        };
    } catch {
        return nothing;
    }
}

export type BackupRunMode = 'incremental' | 'base' | 'full';

/**
 * Makes a backup of a server and records it.
 *   - `snapshotModeOverride: 'incremental'` (default when incremental is on): creates a `delta` off the latest
 *     compatible snapshot chain, falling back automatically to a new `base` snapshot if none exists.
 *   - `snapshotModeOverride: 'base'`: forces a new full `base` snapshot that starts a fresh snapshot chain.
 *   - `snapshotModeOverride: 'full'`: creates a standalone full zip outside any snapshot chain.
 * Defaults to world-and-dimension backups unless full-server scope is enabled for this server by an admin.
 */
export async function createServerBackup(
    server: IServer,
    kind: 'auto' | 'manual',
    scopeOverride?: BackupScope,
    snapshotModeOverride?: BackupRunMode,
    engineOverride?: BackupEngine,
): Promise<IBackup> {
    await dbConnect();
    if (running.has(server.uniqueId)) throw new Error('A backup of this server is already running.');
    running.add(server.uniqueId);
    const started = new Date();
    try {
        const base = getServerFolderPath(server, server.email);
        if (!(await serverStorage.exists(base))) throw new Error('The server folder was not found.');

        const defaults = await getBackupDefaults();
        const policy = effectivePolicy(server, defaults);
        const scope: BackupScope = scopeOverride ?? policy.scope;
        if (scope === 'worlds') {
            const worlds = await findWorldFolders(base);
            if (worlds.length === 0) {
                throw new Error('No world folders were found in this server. Start the server once to generate a world, or enable full-server backups for this server.');
            }
        }

        const safeName = server.serverName.replace(/[^\w.-]+/g, '_') || 'server';
        const fileName = `${safeName}-${scope === 'worlds' ? 'worlds-' : ''}${stamp(started)}.zip`;
        const target = buildBackupTarget(server.uniqueId, stamp(started), kind);

        const runMode: BackupRunMode = snapshotModeOverride ?? (defaults.incremental ? 'incremental' : 'full');
        const activeEngine: BackupEngine = engineOverride ?? policy.engine;
        const secrets = await collectSecrets(server);

        if (runMode === 'full') {
            // Standalone whole-folder backup (not part of any snapshot chain)
            const resume = await pauseSaving(server);
            let sizeBytes: number;
            try {
                sizeBytes = await writeZip(target, createBackupStream(base, { secrets, scope }));
            } finally {
                await resume();
            }

            const finished = new Date();
            const record = await Backup.create({
                serverId: server.uniqueId,
                serverName: server.serverName,
                ownerEmail: server.email,
                kind,
                scope,
                snapshotType: 'full',
                engine: 'file-zip',
                parentId: null,
                fileName,
                path: target.path,
                location: target.location,
                sizeBytes,
                startedAt: started,
                finishedAt: finished,
            });
            await Server.updateOne({ _id: server._id }, { $set: { lastBackupAt: finished, lastBackupAttemptAt: started }, $unset: { lastBackupError: '' } });
            return record;
        }

        // Engine 2: Content-defined chunk deduplication
        if (activeEngine === 'chunk-dedup') {
            const parentEntries = runMode === 'incremental'
                ? await findLatestChunkDedupEntries(server.uniqueId, scope, target.location)
                : null;
            const resume = await pauseSaving(server);
            let result;
            try {
                result = await createChunkDedupSnapshot(base, {
                    scope,
                    secrets,
                    location: target.location,
                    parentEntries,
                });
            } finally {
                await resume();
            }

            const snapshotType = parentEntries ? 'delta' : 'base';
            const finished = new Date();
            const record = await Backup.create({
                serverId: server.uniqueId,
                serverName: server.serverName,
                ownerEmail: server.email,
                kind,
                scope,
                snapshotType,
                engine: 'chunk-dedup',
                parentId: null,
                fileName,
                path: `dedup://${stamp(started)}-${kind}`,
                location: target.location,
                sizeBytes: result.newBytes,
                totalSizeBytes: result.totalSizeBytes,
                fileCount: result.fileCount,
                changedFiles: result.changedFiles,
                deletedFiles: result.deletedFiles,
                startedAt: started,
                finishedAt: finished,
            });

            try {
                await saveManifest(String(record._id), result.manifest);
            } catch (error) {
                await Backup.deleteOne({ _id: record._id }).catch(() => undefined);
                throw error;
            }

            await Server.updateOne({ _id: server._id }, { $set: { lastBackupAt: finished, lastBackupAttemptAt: started }, $unset: { lastBackupError: '' } });
            return record;
        }

        // Engine 1 ('binary-diff') and Engine 3 ('file-zip')
        const parentInfo = runMode === 'incremental'
            ? await findLatestSnapshotParent(server.uniqueId, scope, target.location, activeEngine)
            : null;
        const snapshotType = parentInfo ? 'delta' : 'base';

        // Open parent chain Central Directories directly (zero full extraction, works on > 2 GiB / ZIP64 archives)
        const parentLayerCleanups: Array<() => Promise<void>> = [];
        const cleanupParentTemp = async () => {
            for (const fn of parentLayerCleanups) await fn().catch(() => undefined);
            parentLayerCleanups.length = 0;
        };

        let getParentFile: ((relPath: string) => Promise<Buffer | null>) | undefined;
        if (activeEngine === 'binary-diff' && parentInfo) {
            try {
                const readers: StreamingZipReader[] = [];
                const layerMeta: Array<{ deleted: string[]; patched?: string[] }> = [];
                for (let i = 0; i < parentInfo.chain.length; i += 1) {
                    const mat = await materializeZipPath(parentInfo.chain[i]);
                    if (mat.cleanup) parentLayerCleanups.push(mat.cleanup);
                    readers.push(await StreamingZipReader.open(mat.zipPath));
                    layerMeta.push({
                        deleted: parentInfo.manifests[i].deleted,
                        patched: parentInfo.manifests[i].patched,
                    });
                }
                getParentFile = async (relPath: string) => {
                    return readFileFromChain(readers, layerMeta, relPath);
                };
            } catch (error) {
                await cleanupParentTemp();
                console.warn('[backups] could not open parent chain for binary-diff, storing full files in delta:', error instanceof Error ? error.message : error);
            }
        }

        const resume = await pauseSaving(server);
        let sizeBytes: number;
        let manifest: SnapshotManifest;
        try {
            const handle = createSnapshotStream(base, {
                secrets,
                scope,
                engine: activeEngine,
                parentEffective: parentInfo?.effective ?? null,
                getParentFile,
            });
            handle.manifestPromise.catch(() => undefined);
            const [written, resolvedManifest] = await Promise.all([
                writeZip(target, handle.stream),
                handle.manifestPromise,
            ]);
            sizeBytes = written;
            manifest = resolvedManifest;
        } finally {
            await resume();
            await cleanupParentTemp();
        }

        const effective = parentInfo
            ? computeEffectiveManifest([
                { entries: parentInfo.effective, deleted: [] },
                manifest,
            ])
            : manifest.entries;
        const { totalSizeBytes, fileCount } = summarizeEffectiveManifest(effective);
        const changedFiles = Object.keys(manifest.entries).length;
        const deletedFiles = manifest.deleted.length;

        const finished = new Date();
        const record = await Backup.create({
            serverId: server.uniqueId,
            serverName: server.serverName,
            ownerEmail: server.email,
            kind,
            scope,
            snapshotType,
            engine: activeEngine,
            parentId: parentInfo ? String(parentInfo.parent._id) : null,
            fileName,
            path: target.path,
            location: target.location,
            sizeBytes,
            totalSizeBytes,
            fileCount,
            changedFiles,
            deletedFiles,
            startedAt: started,
            finishedAt: finished,
        });

        try {
            await saveManifest(String(record._id), manifest);
        } catch (error) {
            await Backup.deleteOne({ _id: record._id }).catch(() => undefined);
            await deleteBackupFile(target).catch(() => undefined);
            throw error;
        }

        await Server.updateOne({ _id: server._id }, { $set: { lastBackupAt: finished, lastBackupAttemptAt: started }, $unset: { lastBackupError: '' } });
        return record;
    } catch (error) {
        const message = error instanceof Error ? error.message : 'The backup failed.';
        await Server.updateOne({ _id: server._id }, { $set: { lastBackupAttemptAt: started, lastBackupError: message.slice(0, 300) } });
        throw error;
    } finally {
        running.delete(server.uniqueId);
    }
}

export function isBackupRunning(serverId: string): boolean {
    return running.has(serverId);
}

/** Resolves the local target path and root for overwriting a backup zip atomically in place (or null for WebDAV). */
function getLocalOverwriteTarget(targetBackup: IBackup): { root: string; abs: string } | null {
    if (targetBackup.location === 'custom') {
        const backupRoot = getBackupRoot();
        if (!backupRoot) {
            throw new Error('BACKUP_PATH is not configured.');
        }
        const targetAbs = resolveLocalBackupPath(targetBackup, { backupRoot });
        if (!targetAbs) throw new Error('Target backup path is invalid.');
        return { root: backupRoot, abs: targetAbs };
    }
    const localRoot = getLocalStorageRoot();
    const targetAbs = resolveLocalBackupPath(targetBackup, { localStorageRoot: localRoot });
    if (localRoot && targetAbs) {
        return { root: localRoot, abs: targetAbs };
    }
    return null;
}

function resolveSafeLocalFile(location: BackupLocation, relPath: string): { root: string; abs: string } | null {
    if (location === 'custom') {
        const backupRoot = getBackupRoot();
        if (!backupRoot) return null;
        const abs = resolveLocalBackupPath({ path: relPath, location }, { backupRoot });
        return abs ? { root: backupRoot, abs } : null;
    }
    const localRoot = getLocalStorageRoot();
    if (!localRoot) return null;
    const abs = resolveLocalBackupPath({ path: relPath, location }, { localStorageRoot: localRoot });
    return abs ? { root: localRoot, abs } : null;
}

/** Creates an instant hardlink snapshot of `sourceAbs` at `backupCopyAbs` (copying if hardlinks fail). */
async function createRollbackCopy(sourceAbs: string, backupCopyAbs: string): Promise<void> {
    await fsp.rm(/*turbopackIgnore: true*/ backupCopyAbs, { force: true }).catch(() => undefined);
    try {
        await fsp.link(/*turbopackIgnore: true*/ sourceAbs, /*turbopackIgnore: true*/ backupCopyAbs);
    } catch {
        await fsp.copyFile(/*turbopackIgnore: true*/ sourceAbs, /*turbopackIgnore: true*/ backupCopyAbs);
    }
}

/** Safely reverses an uncommitted `BackupPruneJournal` entry back to the exact pre-prune state. */
async function reversePruneJournal(journal: IBackupPruneJournal): Promise<void> {
    const childTarget = resolveSafeLocalFile(journal.childLocation, journal.childPath);
    if (childTarget) {
        await assertBackupPathWithinRoot(childTarget.root, childTarget.abs, false).catch(() => undefined);
        const partialAbs = journal.partialPath || `${childTarget.abs}.merge.partial`;
        await fsp.rm(/*turbopackIgnore: true*/ partialAbs, { force: true }).catch(() => undefined);

        const bakAbs = journal.backupCopyPath || `${childTarget.abs}.prune.bak`;
        const bakExists = await fsp.access(/*turbopackIgnore: true*/ bakAbs).then(() => true, () => false);
        if (bakExists) {
            await assertBackupPathWithinRoot(childTarget.root, bakAbs, false);
            await fsp.rename(/*turbopackIgnore: true*/ bakAbs, /*turbopackIgnore: true*/ childTarget.abs);
        }
    }

    const originalManifestBuf = extractBinaryBuffer(journal.childOriginalManifest);
    if (originalManifestBuf) {
        await BackupManifest.updateOne(
            { backupId: journal.childId },
            { $set: { backupId: journal.childId, data: originalManifestBuf } },
            { upsert: true },
        );
    }

    const restoreFields: Record<string, unknown> = {
        snapshotType: journal.childOriginalSnapshotType,
        parentId: journal.childOriginalParentId ?? null,
        sizeBytes: journal.childOriginalSizeBytes,
    };
    if (journal.childOriginalChangedFiles !== undefined && journal.childOriginalChangedFiles !== null) {
        restoreFields.changedFiles = journal.childOriginalChangedFiles;
    }
    if (journal.childOriginalDeletedFiles !== undefined && journal.childOriginalDeletedFiles !== null) {
        restoreFields.deletedFiles = journal.childOriginalDeletedFiles;
    }
    await Backup.updateOne({ _id: journal.childId }, { $set: restoreFields });
    await BackupPruneJournal.deleteOne({ _id: journal._id });
}

/** Cleans up temporary files & leftover parent artifacts for a journal whose commit point already passed. */
async function finalizePruneJournal(journal: IBackupPruneJournal): Promise<void> {
    const childTarget = resolveSafeLocalFile(journal.childLocation, journal.childPath);
    if (childTarget) {
        await assertBackupPathWithinRoot(childTarget.root, childTarget.abs, false).catch(() => undefined);
        const partialAbs = journal.partialPath || `${childTarget.abs}.merge.partial`;
        const bakAbs = journal.backupCopyPath || `${childTarget.abs}.prune.bak`;
        await fsp.rm(/*turbopackIgnore: true*/ partialAbs, { force: true }).catch(() => undefined);
        await fsp.rm(/*turbopackIgnore: true*/ bakAbs, { force: true }).catch(() => undefined);
    }
    await deleteManifest(journal.parentId).catch(() => undefined);
    await deleteBackupFile({ path: journal.parentPath, location: journal.parentLocation }).catch(() => undefined);
    await BackupPruneJournal.deleteOne({ _id: journal._id });
}

/**
 * Reverses any interrupted or crashed prune transactions left over from a previous shutdown/crash
 * (or cleans up leftover temp files if the parent deletion commit point already completed).
 */
export async function recoverInterruptedPrunes(): Promise<{ reversed: number; finalized: number; errors: string[] }> {
    await dbConnect();
    const journals = await BackupPruneJournal.find({}).sort({ createdAt: -1 });
    let reversed = 0;
    let finalized = 0;
    const errors: string[] = [];

    for (const journal of journals) {
        try {
            const parentStillExists = Boolean(await Backup.exists({ _id: journal.parentId }));
            const action = decideJournalRecoveryAction(parentStillExists);
            if (action === 'reverse') {
                await reversePruneJournal(journal);
                reversed += 1;
                console.log(`[backups] Reversed interrupted prune of ${journal.parentId} into ${journal.childId}`);
            } else {
                await finalizePruneJournal(journal);
                finalized += 1;
                console.log(`[backups] Finalized committed prune cleanup for ${journal.parentId}`);
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            errors.push(`${journal.parentId}: ${msg}`);
            console.warn(`[backups] Failed to recover prune journal ${String(journal._id)}:`, msg);
        }
    }

    return { reversed, finalized, errors };
}

/**
 * Merges `parent` + `child` straight into `targetBackup`'s directory (`.merge.partial` -> atomic rename)
 * when on local disk, avoiding any /tmp copy or space bloat. Falls back to /tmp only for WebDAV.
 */
async function mergeAndOverwriteBackup(
    parent: IBackup,
    child: IBackup,
    targetBackup: IBackup,
    hooks?: {
        checkAbort?: () => boolean;
        onPaths?: (paths: { partialPath: string | null; backupCopyPath: string | null }) => Promise<void>;
        onMergedFile?: () => Promise<void>;
    },
): Promise<{ mergedSizeBytes: number; mergedManifest: SnapshotManifest }> {
    const parentManifest = await loadManifest(String(parent._id));
    const childManifest = await loadManifest(String(child._id));
    if (!parentManifest || !childManifest) {
        throw new Error('Cannot delete snapshot because a required snapshot manifest is missing.');
    }

    const parentMat = await materializeZipPath(parent);
    const childMat = await materializeZipPath(child);
    const localTarget = getLocalOverwriteTarget(targetBackup);
    let tempDir: string | null = null;
    let partialPath: string;
    let backupCopyPath: string | null = null;
    const ancestorCleanups: Array<() => Promise<void>> = [];

    if (localTarget) {
        await assertBackupPathWithinRoot(localTarget.root, localTarget.abs, false);
        partialPath = `${localTarget.abs}.merge.partial`;
        backupCopyPath = `${localTarget.abs}.prune.bak`;
        await createRollbackCopy(localTarget.abs, backupCopyPath);
        await hooks?.onPaths?.({ partialPath, backupCopyPath });
    } else {
        tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mc-snap-out-'));
        partialPath = path.join(tempDir, 'merged.zip');
        await hooks?.onPaths?.({ partialPath: null, backupCopyPath: null });
    }

    // Lazily open ancestor chain [base, ..., grandparent] when merging two deltas that carry binary patches
    let ancestorReadersPromise: Promise<{
        ancestorReaders: StreamingZipReader[];
        ancestorMeta: Array<{ deleted: string[]; patched?: string[] }>;
        parentChainReader: StreamingZipReader;
        parentMeta: { deleted: string[]; patched?: string[] };
    } | null> | null = null;

    const loadAncestors = () => {
        if (ancestorReadersPromise) return ancestorReadersPromise;
        ancestorReadersPromise = (async () => {
            if (parent.snapshotType !== 'delta' || !parent.parentId) return null;
            const all = await Backup.find({ serverId: parent.serverId });
            const byId = new Map(all.map(item => [String(item._id), item]));
            const chainNodes = resolveChain(
                all.map(item => ({
                    id: String(item._id),
                    snapshotType: (item.snapshotType ?? 'full') as 'base' | 'delta' | 'full',
                    parentId: item.parentId ?? null,
                })),
                String(parent.parentId),
            );
            const ancestorReaders: StreamingZipReader[] = [];
            const ancestorMeta: Array<{ deleted: string[]; patched?: string[] }> = [];
            for (const node of chainNodes) {
                const doc = byId.get(node.id);
                const manifest = await loadManifest(node.id);
                if (!doc || !manifest) {
                    throw new Error(`Ancestor snapshot ${node.id} or its manifest is missing.`);
                }
                const mat = await materializeZipPath(doc);
                if (mat.cleanup) ancestorCleanups.push(mat.cleanup);
                ancestorReaders.push(await StreamingZipReader.open(mat.zipPath));
                ancestorMeta.push({ deleted: manifest.deleted, patched: manifest.patched });
            }
            const parentChainReader = await StreamingZipReader.open(parentMat.zipPath);
            const parentMeta = { deleted: parentManifest.deleted, patched: parentManifest.patched };
            return { ancestorReaders, ancestorMeta, parentChainReader, parentMeta };
        })();
        return ancestorReadersPromise;
    };

    const mergeOptions =
        parent.snapshotType === 'delta' &&
        parent.parentId &&
        childManifest.patched &&
        childManifest.patched.length > 0
            ? {
                resolveParentFile: async (relPath: string) => {
                    const ctx = await loadAncestors();
                    if (!ctx) return null;
                    return readFileFromChain(
                        [...ctx.ancestorReaders, ctx.parentChainReader],
                        [...ctx.ancestorMeta, ctx.parentMeta],
                        relPath,
                    );
                },
                resolveGrandparentFile: async (relPath: string) => {
                    const ctx = await loadAncestors();
                    if (!ctx) return null;
                    return readFileFromChain(ctx.ancestorReaders, ctx.ancestorMeta, relPath);
                },
            }
            : undefined;

    try {
        const { sizeBytes, manifest: mergedManifest } = await mergeSnapshotZipFiles(
            {
                layer: {
                    zipPath: parentMat.zipPath,
                    deleted: parentManifest.deleted,
                    patched: parentManifest.patched,
                    entryCount: Object.keys(parentManifest.entries).length,
                },
                manifest: parentManifest,
                isBase: parent.snapshotType === 'base',
            },
            {
                layer: {
                    zipPath: childMat.zipPath,
                    deleted: childManifest.deleted,
                    patched: childManifest.patched,
                    entryCount: Object.keys(childManifest.entries).length,
                },
                manifest: childManifest,
            },
            partialPath,
            mergeOptions,
        );

        if (hooks?.checkAbort?.()) {
            throw new PruneAbortedError();
        }

        if (localTarget) {
            await fsp.rename(partialPath, localTarget.abs);
            await hooks?.onMergedFile?.();
            return { mergedSizeBytes: sizeBytes, mergedManifest };
        }

        const buffer = await fsp.readFile(/*turbopackIgnore: true*/ partialPath);
        if (buffer.length > MAX_WEBDAV_BYTES) {
            throw new Error('Merged snapshot exceeds the WebDAV upload limit.');
        }
        if (hooks?.checkAbort?.()) {
            throw new PruneAbortedError();
        }
        await serverStorage.uploadFile(targetBackup.path, buffer, true);
        await hooks?.onMergedFile?.();
        return { mergedSizeBytes: buffer.length, mergedManifest };
    } catch (error) {
        await fsp.rm(partialPath, { force: true }).catch(() => undefined);
        throw error;
    } finally {
        for (const fn of ancestorCleanups) await fn().catch(() => undefined);
        if (parentMat.cleanup) await parentMat.cleanup().catch(() => undefined);
        if (childMat.cleanup) await childMat.cleanup().catch(() => undefined);
        if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

/**
 * Folds `parent` into `child` with a durable `BackupPruneJournal` record so any shutdown, error,
 * or hard crash before `parent` is committed deleted can reverse `child` verbatim.
 */
async function mergeParentIntoChild(
    parent: IBackup,
    child: IBackup,
    options?: { checkAbort?: () => boolean },
): Promise<IBackupPruneJournal> {
    const childId = String(child._id);
    const parentId = String(parent._id);
    const origManifestDoc = await BackupManifest.findOne({ backupId: childId });
    const origManifestBuf = extractBinaryBuffer(origManifestDoc?.data);
    if (!origManifestBuf) {
        throw new Error(`Cannot prune snapshot ${parentId}: child manifest for ${childId} is missing.`);
    }

    const journal = await BackupPruneJournal.create({
        serverId: parent.serverId,
        parentId,
        parentPath: parent.path,
        parentLocation: parent.location === 'custom' ? 'custom' : 'storage',
        childId,
        childPath: child.path,
        childLocation: child.location === 'custom' ? 'custom' : 'storage',
        childOriginalSnapshotType: (child.snapshotType ?? 'full') as 'base' | 'delta' | 'full',
        childOriginalParentId: child.parentId ?? null,
        childOriginalSizeBytes: child.sizeBytes,
        childOriginalChangedFiles: child.changedFiles ?? null,
        childOriginalDeletedFiles: child.deletedFiles ?? null,
        childOriginalManifest: origManifestBuf,
        status: 'preparing',
    });

    try {
        const { mergedSizeBytes, mergedManifest } = await mergeAndOverwriteBackup(parent, child, child, {
            checkAbort: options?.checkAbort,
            onPaths: async ({ partialPath, backupCopyPath }) => {
                await BackupPruneJournal.updateOne(
                    { _id: journal._id },
                    { $set: { partialPath, backupCopyPath } },
                );
                journal.partialPath = partialPath;
                journal.backupCopyPath = backupCopyPath;
            },
            onMergedFile: async () => {
                await BackupPruneJournal.updateOne(
                    { _id: journal._id },
                    { $set: { status: 'merged-files' } },
                );
                journal.status = 'merged-files';
            },
        });

        await saveManifest(childId, mergedManifest);
        const newSnapshotType = parent.snapshotType === 'base' ? 'base' : 'delta';
        const newParentId = parent.snapshotType === 'base' ? null : (parent.parentId ?? null);

        await Backup.updateOne(
            { _id: child._id },
            {
                $set: {
                    snapshotType: newSnapshotType,
                    parentId: newParentId,
                    sizeBytes: mergedSizeBytes,
                    changedFiles: Object.keys(mergedManifest.entries).length,
                    deletedFiles: mergedManifest.deleted.length,
                },
            },
        );
        await BackupPruneJournal.updateOne(
            { _id: journal._id },
            { $set: { status: 'updated-child' } },
        );
        journal.status = 'updated-child';

        if (options?.checkAbort?.()) {
            throw new PruneAbortedError();
        }
        return journal;
    } catch (error) {
        await reversePruneJournal(journal).catch(revErr => {
            console.warn(`[backups] Failed immediate rollback for prune journal ${String(journal._id)}:`, revErr);
        });
        throw error;
    }
}

/**
 * Folds a delta `child` into its previous snapshot (`parent`), mixing the child's changed/deleted files into
 * the parent and re-pointing any later child snapshots to `parent`. Used when manually deleting a manual delta.
 */
async function mergeChildIntoParent(parent: IBackup, child: IBackup): Promise<void> {
    const { mergedSizeBytes, mergedManifest } = await mergeAndOverwriteBackup(parent, child, parent);
    await saveManifest(String(parent._id), mergedManifest);
    await Backup.updateOne(
        { _id: parent._id },
        {
            $set: {
                sizeBytes: mergedSizeBytes,
                ...(child.totalSizeBytes !== undefined ? { totalSizeBytes: child.totalSizeBytes } : {}),
                ...(child.fileCount !== undefined ? { fileCount: child.fileCount } : {}),
                changedFiles: Object.keys(mergedManifest.entries).length,
                deletedFiles: mergedManifest.deleted.length,
            },
        },
    );
    await Backup.updateMany(
        { serverId: child.serverId, parentId: String(child._id) },
        { $set: { parentId: String(parent._id) } },
    );
}

/**
 * Deletes one backup safely.
 *   - When `options.foldIntoParent` is true and the backup is a delta with an existing parent, folds its
 *     increment data into the previous snapshot and re-parents any newer child snapshot to that parent.
 *   - Otherwise, if another snapshot depends on it (`parentId === backup._id`), folds `backup` forward into
 *     its child first before removing `backup`'s file, manifest, and DB record.
 */
export async function deleteBackup(
    backup: IBackup,
    options?: { foldIntoParent?: boolean; checkAbort?: () => boolean },
): Promise<void> {
    await dbConnect();
    const id = String(backup._id);

    // Chunk-dedup snapshots are self-contained: delete DB record first so crashes leave recoverable state
    if (backup.engine === 'chunk-dedup') {
        const location: BackupLocation = backup.location === 'custom' ? 'custom' : 'storage';
        await Backup.deleteOne({ _id: backup._id });
        await deleteManifest(id).catch(() => undefined);
        await gcChunksForLocation(location);
        return;
    }

    if (options?.foldIntoParent && backup.snapshotType === 'delta' && backup.parentId) {
        const parent = await Backup.findOne({ _id: backup.parentId, serverId: backup.serverId });
        if (parent && (parent.snapshotType === 'base' || parent.snapshotType === 'delta')) {
            await mergeChildIntoParent(parent, backup);
            await Backup.deleteOne({ _id: backup._id });
            await deleteManifest(id).catch(() => undefined);
            await deleteBackupFile(backup).catch(() => undefined);
            return;
        }
    }

    const activeJournals: IBackupPruneJournal[] = [];
    try {
        if (backup.snapshotType === 'base' || backup.snapshotType === 'delta') {
            const children = await Backup.find({ serverId: backup.serverId, parentId: id }).sort({ createdAt: 1 });
            for (const child of children) {
                if (options?.checkAbort?.()) {
                    throw new PruneAbortedError();
                }
                const journal = await mergeParentIntoChild(backup, child, { checkAbort: options?.checkAbort });
                activeJournals.push(journal);
            }
        }

        if (options?.checkAbort?.()) {
            throw new PruneAbortedError();
        }

        // COMMIT POINT: delete the parent DB record first. Any interruption before this reverses all child
        // merges back to the pre-prune state; any interruption after this simply cleans up leftover files.
        if (activeJournals.length > 0) {
            await BackupPruneJournal.updateMany(
                { _id: { $in: activeJournals.map(j => j._id) } },
                { $set: { status: 'committing' } },
            );
        }
        await Backup.deleteOne({ _id: backup._id });
    } catch (error) {
        for (const journal of [...activeJournals].reverse()) {
            await reversePruneJournal(journal).catch(revErr => {
                console.warn(`[backups] Failed to roll back prune journal ${String(journal._id)}:`, revErr);
            });
        }
        throw error;
    }

    await deleteManifest(id).catch(() => undefined);
    await deleteBackupFile(backup).catch(() => undefined);
    for (const journal of activeJournals) {
        await finalizePruneJournal(journal).catch(cleanErr => {
            console.warn(`[backups] Failed to finalize prune journal ${String(journal._id)}:`, cleanErr);
        });
    }
}

export interface RollbackResult {
    stats: RestoreStats;
    snapshotsDeleted: number;
    restarted: boolean;
}

/** Converts a list of Backup documents into pure records for `findSnapshotsAfter`. */
export function toSnapshotChainRecords(backups: Array<Pick<IBackup, '_id' | 'snapshotType' | 'engine' | 'scope' | 'location' | 'parentId' | 'createdAt'>>): SnapshotChainRecord[] {
    return backups.map(item => ({
        id: String(item._id),
        snapshotType: (item.snapshotType ?? 'full') as 'base' | 'delta' | 'full',
        engine: (item.engine ?? 'file-zip') as 'binary-diff' | 'chunk-dedup' | 'file-zip',
        scope: item.scope === 'worlds' ? 'worlds' : 'full',
        location: item.location === 'custom' ? 'custom' : 'storage',
        parentId: item.parentId ?? null,
        createdAtMs: new Date(item.createdAt).getTime(),
    }));
}

/**
 * Stops the server container, differentially restores ONLY changed/missing files back to `targetBackup`
 * (deleting only extra files added afterwards within scope), deletes all newer incremental snapshots after
 * that point, and starts the server again.
 */
export async function rollbackServerToBackup(server: IServer, targetBackup: IBackup): Promise<RollbackResult> {
    await dbConnect();
    if (running.has(server.uniqueId)) {
        throw new Error('A backup or rollback is already running for this server.');
    }
    running.add(server.uniqueId);

    let environmentId: number | null = null;
    let containerId: string | null = null;
    let wasRunning = false;
    let restarted = false;

    const cleanups: Array<() => Promise<void>> = [];
    const cleanupAll = async () => {
        for (const fn of cleanups) await fn().catch(() => undefined);
        cleanups.length = 0;
    };

    try {
        const base = getServerFolderPath(server, server.email);
        if (!(await serverStorage.exists(base))) {
            throw new Error('The server folder was not found.');
        }

        // 1. Validate target backup files & manifests BEFORE stopping the server
        const scope: BackupScope = targetBackup.scope === 'worlds' ? 'worlds' : 'full';
        const location: BackupLocation = targetBackup.location === 'custom' ? 'custom' : 'storage';
        const targetEngine = targetBackup.engine ?? 'file-zip';
        const targetId = String(targetBackup._id);

        const allBackups = await Backup.find({ serverId: server.uniqueId });
        const byId = new Map(allBackups.map(item => [String(item._id), item]));
        const chainRecords = toSnapshotChainRecords(allBackups);

        let preparedChunkManifest: SnapshotManifest | null = null;
        const preparedChainReaders: StreamingZipReader[] = [];
        const preparedLayerMeta: Array<{ deleted: string[]; patched?: string[] }> = [];
        let preparedEffective: Record<string, SnapshotFileEntry> | null = null;
        let preparedFullZipPath: string | null = null;

        if (targetEngine === 'chunk-dedup') {
            preparedChunkManifest = await loadManifest(targetId);
            if (!preparedChunkManifest) {
                throw new Error('Snapshot manifest is missing for this backup.');
            }
        } else if (targetBackup.snapshotType === 'base' || targetBackup.snapshotType === 'delta') {
            const chainNodes = resolveChain(
                allBackups.map(item => ({
                    id: String(item._id),
                    snapshotType: (item.snapshotType ?? 'full') as 'base' | 'delta' | 'full',
                    parentId: item.parentId ?? null,
                })),
                targetId,
            );
            const manifests: SnapshotManifest[] = [];
            for (const node of chainNodes) {
                const doc = byId.get(node.id);
                const manifest = await loadManifest(node.id);
                if (!doc || !manifest) {
                    throw new Error(`Snapshot data is missing for ${node.id}.`);
                }
                const mat = await materializeZipPath(doc);
                if (mat.cleanup) cleanups.push(mat.cleanup);
                preparedChainReaders.push(await StreamingZipReader.open(mat.zipPath));
                preparedLayerMeta.push({ deleted: manifest.deleted, patched: manifest.patched });
                manifests.push(manifest);
            }
            preparedEffective = computeEffectiveManifest(manifests);
        } else {
            const mat = await materializeZipPath(targetBackup);
            if (mat.cleanup) cleanups.push(mat.cleanup);
            preparedFullZipPath = mat.zipPath;
        }

        // 2. Shut down the server container if it exists and is running
        try {
            environmentId = await portainer.getValidEnvironmentId(
                server.environmentId ?? (process.env.PORTAINER_ENV_ID ? parseInt(process.env.PORTAINER_ENV_ID, 10) : null),
            );
            const container = await portainer.getContainerByIdentifier(getContainerName(server), environmentId);
            if (container) {
                containerId = container.Id;
                wasRunning = container.State === 'running';
                if (wasRunning) {
                    await Server.updateOne({ _id: server._id }, { $set: { transition: { action: 'stopping', at: new Date() } } });
                    await portainer.stopContainer(container.Id, environmentId, 20);
                    await Server.updateOne({ _id: server._id }, { $set: { isOnline: false }, $unset: { transition: '' } });
                }
            }
        } catch (stopError) {
            await Server.updateOne({ _id: server._id }, { $unset: { transition: '' } }).catch(() => undefined);
            if (wasRunning) throw stopError;
            console.warn(`[rollback] could not inspect/stop container for ${server.serverName}:`, stopError instanceof Error ? stopError.message : stopError);
        }

        // 3. Apply fast differential restore (only changed/missing files written, only extra files removed)
        let stats: RestoreStats;
        if (targetEngine === 'chunk-dedup' && preparedChunkManifest) {
            const manifestEntries = preparedChunkManifest.entries;
            stats = await applyDifferentialRestore(
                base,
                manifestEntries,
                async (rel) => reconstructFileFromChunks(location, manifestEntries[rel]?.chunks ?? []),
                scope,
            );
        } else if (preparedEffective) {
            stats = await applyDifferentialRestore(
                base,
                preparedEffective,
                async (rel) => readFileFromChain(preparedChainReaders, preparedLayerMeta, rel),
                scope,
            );
        } else if (preparedFullZipPath) {
            stats = await applyDifferentialRestoreFromZip(base, preparedFullZipPath, scope);
        } else {
            throw new Error('Could not prepare backup data for rollback.');
        }

        // 4. Delete all incremental snapshots strictly after the target backup point
        const newerRecords = findSnapshotsAfter(chainRecords, targetId);
        let deletedChunkSnapshot = false;
        for (const rec of newerRecords) {
            const doc = byId.get(rec.id);
            if (!doc) continue;
            if (doc.engine === 'chunk-dedup') {
                deletedChunkSnapshot = true;
            } else {
                await deleteBackupFile(doc).catch(() => undefined);
            }
            await deleteManifest(rec.id).catch(() => undefined);
            await Backup.deleteOne({ _id: doc._id });
        }
        if (deletedChunkSnapshot) {
            await gcChunksForLocation(location);
        }

        // 5. Start the server again if it has a container
        if (containerId && environmentId !== null) {
            try {
                if (server.startGuard) {
                    await clearStartGuard(server.uniqueId, containerId, environmentId);
                }
                await portainer.startContainer(containerId, environmentId);
                await Server.updateOne(
                    { _id: server._id },
                    { $set: { isOnline: true, transition: { action: 'starting', at: new Date() } } },
                );
                restarted = true;
            } catch (startError) {
                console.warn(`[rollback] restored files but could not restart ${server.serverName}:`, startError instanceof Error ? startError.message : startError);
            }
        }

        return { stats, snapshotsDeleted: newerRecords.length, restarted };
    } catch (error) {
        // Best effort restart if we stopped a running server before hitting a restore error
        if (wasRunning && containerId && environmentId !== null && !restarted) {
            try {
                await portainer.startContainer(containerId, environmentId);
                await Server.updateOne(
                    { _id: server._id },
                    { $set: { isOnline: true, transition: { action: 'starting', at: new Date() } } },
                );
            } catch {
                // Leave original error intact
            }
        }
        throw error;
    } finally {
        await cleanupAll();
        running.delete(server.uniqueId);
    }
}

/** Deletes every backup of a server without unnecessary merging, for when the server itself is deleted. */
export async function deleteAllBackups(serverId: string): Promise<number> {
    await dbConnect();
    const all = await Backup.find({ serverId });
    const hadStorageBackup = all.some(item => item.location !== 'custom');
    const chunkLocations = new Set<BackupLocation>();
    for (const backup of all) {
        if (backup.engine === 'chunk-dedup') {
            chunkLocations.add(backup.location === 'custom' ? 'custom' : 'storage');
        } else {
            await deleteBackupFile(backup).catch(() => undefined);
        }
        await deleteManifest(String(backup._id)).catch(() => undefined);
        await Backup.deleteOne({ _id: backup._id });
    }
    for (const location of chunkLocations) {
        await gcChunksForLocation(location);
    }

    // Only delete the per-server directory when structured folders are enabled; never remove a shared flat folder
    if (isBackupStructurePreserved()) {
        const structuredFolder = getStructuredServerBackupFolder(serverId);
        const backupRoot = getBackupRoot();
        if (backupRoot) {
            const customDir = resolveLocalBackupPath({ path: structuredFolder, location: 'custom' }, { backupRoot });
            if (customDir) {
                try {
                    await assertBackupPathWithinRoot(backupRoot, customDir, false);
                    await fsp.rm(customDir, { recursive: true, force: true });
                } catch {
                    // Nothing was there
                }
            }
        }
        if (hadStorageBackup || !backupRoot) {
            try {
                await serverStorage.deleteDirectoryRecursively(structuredFolder);
            } catch {
                // Nothing was there
            }
        }
    }
    return all.length;
}

/**
 * Deletes the oldest automatic backups beyond `keep`, rolling base snapshots forward safely.
 * - Manual backups are never pruned.
 * - Batches `chunk-dedup` deletions so chunk GC runs once per location instead of once per backup.
 * - Isolates per-backup errors so one corrupted/missing old backup cannot block pruning the rest.
 * - Tracks live progress in `globalThis` so page refreshes continue showing remaining count and status.
 */
export async function pruneBackupsDetailed(
    serverId: string,
    keep: number,
    onProgress?: (progress: PruneProgress) => void,
    initialTotal = 0,
): Promise<PruneResult> {
    await dbConnect();
    if (running.has(serverId) || pruning.has(serverId)) {
        return { removed: 0, errors: [], skippedRunning: true };
    }
    pruning.add(serverId);
    let removed = 0;
    let failed = 0;
    let completed = 0;
    const errors: string[] = [];
    const touchedChunkLocations = new Set<BackupLocation>();
    const startedAt = new Date().toISOString();

    const publish = (progress: PruneProgress) => {
        pruneJobs.set(serverId, progress);
        onProgress?.(cloneProgress(progress));
    };

    try {
        publish({
            serverId,
            active: true,
            targetKeep: keep,
            total: initialTotal,
            completed: 0,
            remaining: initialTotal,
            removed: 0,
            failed: 0,
            currentFile: pruneJobs.get(serverId)?.currentFile ?? null,
            phase: initialTotal > 0 ? 'deleting' : 'scanning',
            errors: [],
            startedAt,
            finishedAt: null,
        });

        const allAuto = await Backup.find({ serverId, kind: 'auto' }).sort({ createdAt: -1, _id: -1 });
        const surplus = selectSurplusAutoBackups(allAuto, keep);
        const total = surplus.length;
        if (total === 0) {
            publish({
                serverId,
                active: false,
                targetKeep: keep,
                total: 0,
                completed: 0,
                remaining: 0,
                removed: 0,
                failed: 0,
                currentFile: null,
                phase: 'done',
                errors: [],
                startedAt,
                finishedAt: new Date().toISOString(),
            });
            return { removed: 0, errors: [] };
        }

        for (const backup of surplus) {
            if (isPruneAbortRequested()) {
                publish({
                    serverId,
                    active: false,
                    targetKeep: keep,
                    total,
                    completed,
                    remaining: Math.max(0, total - completed),
                    removed,
                    failed,
                    currentFile: null,
                    phase: 'done',
                    errors: ['Prune was interrupted and safely stopped. Any in-progress backup merge was reversed.'],
                    aborted: true,
                    startedAt,
                    finishedAt: new Date().toISOString(),
                });
                return { removed, errors, aborted: true };
            }

            const id = String(backup._id);
            const label = backup.fileName || id;
            publish({
                serverId,
                active: true,
                targetKeep: keep,
                total,
                completed,
                remaining: Math.max(0, total - completed),
                removed,
                failed,
                currentFile: label,
                phase: 'deleting',
                errors: errors.slice(0, 10),
                startedAt,
                finishedAt: null,
            });
            try {
                // Re-fetch from DB because prior mergeParentIntoChild calls update the next snapshot's
                // snapshotType, parentId, and sizeBytes in MongoDB (the initial surplus array goes stale).
                const current = await Backup.findById(backup._id);
                if (!current) {
                    continue;
                }

                if (current.engine === 'chunk-dedup') {
                    touchedChunkLocations.add(current.location === 'custom' ? 'custom' : 'storage');
                    await Backup.deleteOne({ _id: current._id });
                    await deleteManifest(id).catch(() => undefined);
                    removed += 1;
                } else if (current.snapshotType === 'base' || current.snapshotType === 'delta') {
                    const childCount = await Backup.countDocuments({ serverId: current.serverId, parentId: id });
                    if (childCount === 0) {
                        // Delete DB record first so an unexpected crash never leaves a dangling DB reference
                        await Backup.deleteOne({ _id: current._id });
                        await deleteManifest(id).catch(() => undefined);
                        await deleteBackupFile(current).catch(() => undefined);
                        removed += 1;
                    } else {
                        await deleteBackup(current, { checkAbort: isPruneAbortRequested });
                        removed += 1;
                    }
                } else {
                    await deleteBackup(current, { checkAbort: isPruneAbortRequested });
                    removed += 1;
                }
            } catch (error) {
                if (error instanceof PruneAbortedError) {
                    publish({
                        serverId,
                        active: false,
                        targetKeep: keep,
                        total,
                        completed,
                        remaining: Math.max(0, total - completed),
                        removed,
                        failed,
                        currentFile: label,
                        phase: 'done',
                        errors: ['Prune was interrupted; the in-progress backup merge was safely reversed.'],
                        aborted: true,
                        startedAt,
                        finishedAt: new Date().toISOString(),
                    });
                    return { removed, errors, aborted: true };
                }
                const msg = error instanceof Error ? error.message : String(error);
                failed += 1;
                errors.push(`${label}: ${msg}`);
                console.warn(`[backups] Failed to prune backup ${label} for ${serverId}:`, msg);
            } finally {
                if (!isPruneAbortRequested()) {
                    completed += 1;
                    publish({
                        serverId,
                        active: true,
                        targetKeep: keep,
                        total,
                        completed,
                        remaining: Math.max(0, total - completed),
                        removed,
                        failed,
                        currentFile: label,
                        phase: 'deleting',
                        errors: errors.slice(0, 10),
                        startedAt,
                        finishedAt: null,
                    });
                }
            }
        }

        if (touchedChunkLocations.size > 0) {
            publish({
                serverId,
                active: true,
                targetKeep: keep,
                total,
                completed,
                remaining: 0,
                removed,
                failed,
                currentFile: null,
                phase: 'gc',
                errors: errors.slice(0, 10),
                startedAt,
                finishedAt: null,
            });
        }

        for (const location of touchedChunkLocations) {
            await gcChunksForLocation(location).catch(error => {
                const msg = error instanceof Error ? error.message : String(error);
                errors.push(`chunk GC (${location}): ${msg}`);
                console.warn(`[backups] Chunk GC failed after pruning ${serverId} (${location}):`, msg);
            });
        }

        publish({
            serverId,
            active: false,
            targetKeep: keep,
            total,
            completed,
            remaining: 0,
            removed,
            failed,
            currentFile: null,
            phase: 'done',
            errors: errors.slice(0, 10),
            startedAt,
            finishedAt: new Date().toISOString(),
        });

        return { removed, errors };
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        errors.push(msg);
        publish({
            serverId,
            active: false,
            targetKeep: keep,
            total: pruneJobs.get(serverId)?.total ?? 0,
            completed,
            remaining: Math.max(0, (pruneJobs.get(serverId)?.total ?? completed) - completed),
            removed,
            failed: Math.max(failed, 1),
            currentFile: null,
            phase: 'done',
            errors: errors.slice(0, 10),
            startedAt,
            finishedAt: new Date().toISOString(),
        });
        throw error;
    } finally {
        pruning.delete(serverId);
    }
}

/**
 * Starts (or reattaches to) a background backup prune job so HTTP responses return immediately
 * and clients can poll live progress across page refreshes.
 */
export async function startPruneBackupsJob(serverId: string, keep: number): Promise<PruneProgress> {
    await dbConnect();
    const existing = pruneJobs.get(serverId);
    if (existing?.active) {
        return cloneProgress(existing);
    }
    if (running.has(serverId)) {
        const now = new Date().toISOString();
        return {
            serverId,
            active: false,
            targetKeep: keep,
            total: 0,
            completed: 0,
            remaining: 0,
            removed: 0,
            failed: 0,
            currentFile: null,
            phase: 'done',
            errors: [],
            skippedRunning: true,
            startedAt: now,
            finishedAt: now,
        };
    }

    const allAuto = await Backup.find({ serverId, kind: 'auto' }, '_id kind createdAt fileName').sort({ createdAt: -1, _id: -1 });
    const surplus = selectSurplusAutoBackups(allAuto, keep);
    const now = new Date().toISOString();
    if (surplus.length === 0) {
        const done: PruneProgress = {
            serverId,
            active: false,
            targetKeep: keep,
            total: 0,
            completed: 0,
            remaining: 0,
            removed: 0,
            failed: 0,
            currentFile: null,
            phase: 'done',
            errors: [],
            startedAt: now,
            finishedAt: now,
        };
        pruneJobs.set(serverId, done);
        return cloneProgress(done);
    }

    // Re-check after awaiting Backup.find in case another request won the race
    const afterQuery = pruneJobs.get(serverId);
    if (afterQuery?.active) {
        return cloneProgress(afterQuery);
    }

    const initial: PruneProgress = {
        serverId,
        active: true,
        targetKeep: keep,
        total: surplus.length,
        completed: 0,
        remaining: surplus.length,
        removed: 0,
        failed: 0,
        currentFile: surplus[0].fileName || String(surplus[0]._id),
        phase: 'deleting',
        errors: [],
        startedAt: now,
        finishedAt: null,
    };
    pruneJobs.set(serverId, initial);

    void pruneBackupsDetailed(serverId, keep, undefined, surplus.length).catch(error => {
        console.error(`[backups] Background prune crashed for ${serverId}:`, error);
    });

    return cloneProgress(initial);
}

/** Deletes the oldest automatic backups beyond the number to keep, rolling base snapshots forward safely. Manual backups are never pruned. */
export async function pruneBackups(serverId: string, keep: number): Promise<number> {
    const result = await pruneBackupsDetailed(serverId, keep);
    return result.removed;
}

/** Servers whose automatic backup is due, snapped to wall-clock interval/schedule boundaries */
export async function findDueServers(now = Date.now()): Promise<IServer[]> {
    const defaults = await getBackupDefaults();
    const servers = await Server.find({ kind: { $ne: 'proxy' }, lastDeploymentStatus: { $ne: 'running' } });
    const latestAutoByServer = new Map<string, number>();
    if (servers.length > 0) {
        const autoRows = await Backup.aggregate<{ _id: string; startedAt?: Date; createdAt?: Date }>([
            { $match: { kind: 'auto', serverId: { $in: servers.map(s => s.uniqueId) } } },
            { $sort: { startedAt: -1, createdAt: -1 } },
            { $group: { _id: '$serverId', startedAt: { $first: '$startedAt' }, createdAt: { $first: '$createdAt' } } },
        ]);
        for (const row of autoRows) {
            const ts = row.startedAt ?? row.createdAt;
            if (ts) latestAutoByServer.set(row._id, new Date(ts).getTime());
        }
    }

    return servers
        .map(server => {
            const policy = effectivePolicy(server, defaults);
            if (!policy.enabled) return { server, due: false, overdue: 0 };

            const failed = Boolean(server.lastBackupError);
            const lastSuccess = latestAutoByServer.get(server.uniqueId) ?? server.lastBackupAt?.getTime() ?? 0;
            const lastAttempt = server.lastBackupAttemptAt?.getTime() ?? 0;

            if (policy.scheduleMode === 'schedules' && policy.schedules.length > 0) {
                const latest = getLatestScheduledOccurrence(policy.schedules, new Date(now));
                if (!latest) return { server, due: false, overdue: 0 };
                const latestMs = latest.getTime();
                const due = failed
                    ? latestMs > lastSuccess && now - lastAttempt >= RETRY_HOURS * 3_600_000
                    : latestMs > lastSuccess;
                return { server, due, overdue: due ? now - latestMs : 0 };
            }

            if (policy.scheduleMode === 'schedules') {
                return { server, due: false, overdue: 0 };
            }

            // Wall-clock slot alignment so 30-min backups fire at :00:00 and :30:00 regardless of duration
            const latestSlotMs = getLatestIntervalSlot(policy.intervalHours, new Date(now)).getTime();
            const retryWaitMs = Math.min(policy.intervalHours, RETRY_HOURS) * 3_600_000;
            const due = failed
                ? latestSlotMs > lastSuccess && now - lastAttempt >= retryWaitMs
                : latestSlotMs > lastSuccess;
            return { server, due, overdue: due ? now - latestSlotMs : 0 };
        })
        .filter(item => item.due)
        .sort((a, b) => b.overdue - a.overdue)
        .map(item => item.server);
}

/** The background job: makes the backups that are due and removes the ones beyond the number to keep */
export async function runScheduledBackups(): Promise<string[]> {
    await dbConnect();
    await recoverInterruptedPrunes().catch(error => {
        console.warn('[backups] Pre-schedule prune recovery warning:', error instanceof Error ? error.message : error);
    });
    const defaults = await getBackupDefaults();
    const notes: string[] = [];
    const backedUpIds = new Set<string>();
    for (const server of (await findDueServers()).slice(0, PER_RUN)) {
        try {
            await createServerBackup(server, 'auto');
            backedUpIds.add(server.uniqueId);
            const prune = await pruneBackupsDetailed(server.uniqueId, effectivePolicy(server, defaults).keep);
            notes.push(
                `${server.serverName}: backed up${prune.removed ? `, ${prune.removed} old removed` : ''}${prune.errors.length ? ` (${prune.errors.length} prune error${prune.errors.length === 1 ? '' : 's'})` : ''}`,
            );
        } catch (error) {
            notes.push(`${server.serverName}: ${error instanceof Error ? error.message : 'failed'}`);
        }
    }
    // Servers whose policy now keeps fewer copies are trimmed too, even when nothing is due
    for (const server of await Server.find({ kind: { $ne: 'proxy' } }, 'uniqueId serverName backupPolicy')) {
        if (backedUpIds.has(server.uniqueId)) continue;
        try {
            const prune = await pruneBackupsDetailed(server.uniqueId, effectivePolicy(server, defaults).keep);
            if (prune.removed > 0 || prune.errors.length > 0) {
                notes.push(
                    `${server.serverName}: trimmed ${prune.removed} old backup${prune.removed === 1 ? '' : 's'}${prune.errors.length ? ` (${prune.errors.length} error${prune.errors.length === 1 ? '' : 's'})` : ''}`,
                );
            }
        } catch (error) {
            notes.push(`${server.serverName}: prune failed (${error instanceof Error ? error.message : 'unknown error'})`);
        }
    }
    return notes;
}
