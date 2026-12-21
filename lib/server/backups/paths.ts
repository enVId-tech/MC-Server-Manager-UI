import fs from 'node:fs/promises';
import path from 'node:path';
import { getServerBasePath } from '@/lib/server/serverPaths';

export type BackupLocation = 'storage' | 'custom';

export interface BackupTarget {
    /** Whether the file lives in a custom BACKUP_PATH root or the default server storage backend */
    location: BackupLocation;
    /** Normalized POSIX path relative to its root (always starts with '/') */
    path: string;
    /** Folder containing this backup file, relative to its root */
    folder: string;
    /** Absolute path on this machine when using a custom BACKUP_PATH, otherwise null */
    absolutePath: string | null;
}

export interface BackupStorageInfo {
    customPath: boolean;
    preserveStructure: boolean;
    path: string;
}

function isWithin(root: string, candidate: string): boolean {
    const resolvedRoot = path.resolve(root);
    const resolvedCandidate = path.resolve(candidate);
    if (resolvedCandidate === resolvedRoot) return true;
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    return resolvedCandidate.startsWith(prefix);
}

function isStrictlyWithin(root: string, candidate: string): boolean {
    const resolvedRoot = path.resolve(root);
    const resolvedCandidate = path.resolve(candidate);
    return resolvedCandidate !== resolvedRoot && isWithin(resolvedRoot, resolvedCandidate);
}

function safeSegment(value: string): string {
    const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+$/, '');
    return cleaned || 'server';
}

/** Normalizes a POSIX virtual/relative backup path and rejects traversal or NUL bytes. */
export function normalizeBackupRelativePath(value: string): string {
    if (typeof value !== 'string' || value.includes('\0')) {
        throw new Error('Invalid backup path.');
    }
    const segments = value
        .replace(/\\/g, '/')
        .split('/')
        .filter(segment => segment !== '' && segment !== '.');
    if (segments.includes('..')) {
        throw new Error('Backup path traversal is not allowed.');
    }
    return '/' + segments.join('/');
}

/**
 * Custom backup root directory from BACKUP_PATH (for example a Docker volume mount pointing at
 * another TrueNAS dataset). Returns null when unset so backups stay in the default server storage.
 */
export function getBackupRoot(): string | null {
    const raw = process.env.BACKUP_PATH?.trim();
    if (!raw) return null;
    if (!path.isAbsolute(raw)) {
        throw new Error(`BACKUP_PATH must be an absolute path, got "${raw}".`);
    }
    const resolved = path.resolve(raw);
    if (resolved === path.parse(resolved).root) {
        throw new Error('BACKUP_PATH must not be the filesystem root.');
    }
    return resolved;
}

/**
 * Whether backups keep the original `<base path>/.backups/<serverId>/` directory structure.
 * Enabled by default; set BACKUP_PRESERVE_STRUCTURE=false to store all backups in a single flat folder.
 */
export function isBackupStructurePreserved(): boolean {
    const raw = process.env.BACKUP_PRESERVE_STRUCTURE?.trim().toLowerCase();
    if (!raw) return true;
    return !['false', '0', 'no', 'off'].includes(raw);
}

/** The normalized base backups directory relative to storage root, e.g. `/minecraft-servers/.backups`. */
export function getBackupsBaseFolder(basePath?: string): string {
    const base = normalizeBackupRelativePath(basePath ?? getServerBasePath());
    return base === '/' ? '/.backups' : `${base}/.backups`;
}

/** The per-server backup folder used when directory structure preservation is enabled. */
export function getStructuredServerBackupFolder(serverId: string, basePath?: string): string {
    return `${getBackupsBaseFolder(basePath)}/${safeSegment(serverId)}`;
}

/** Builds the target path and location for a new backup archive. */
export function buildBackupTarget(
    serverId: string,
    stamp: string,
    kind: 'auto' | 'manual',
    options?: { basePath?: string; backupRoot?: string | null; preserveStructure?: boolean },
): BackupTarget {
    const backupRoot = options && 'backupRoot' in options ? options.backupRoot ?? null : getBackupRoot();
    const preserveStructure = options?.preserveStructure ?? isBackupStructurePreserved();
    const safeId = safeSegment(serverId);
    const location: BackupLocation = backupRoot ? 'custom' : 'storage';

    let folder: string;
    let relativePath: string;
    if (preserveStructure) {
        folder = getStructuredServerBackupFolder(safeId, options?.basePath);
        relativePath = `${folder}/${stamp}-${kind}.zip`;
    } else if (backupRoot) {
        folder = '/';
        relativePath = `/${safeId}-${stamp}-${kind}.zip`;
    } else {
        folder = getBackupsBaseFolder(options?.basePath);
        relativePath = `${folder}/${safeId}-${stamp}-${kind}.zip`;
    }

    const absolutePath = backupRoot
        ? resolveAbsoluteWithin(backupRoot, relativePath)
        : null;

    return { location, path: relativePath, folder, absolutePath };
}

function resolveAbsoluteWithin(root: string, relativePath: string): string {
    const normalized = normalizeBackupRelativePath(relativePath);
    const absolute = path.resolve(root, '.' + normalized);
    if (!isStrictlyWithin(root, absolute)) {
        throw new Error('Backup path resolves outside the configured backup folder.');
    }
    return absolute;
}

/**
 * Resolves a stored backup record to an absolute local filesystem path, strictly confined to its
 * configured root (BACKUP_PATH for `location: 'custom'`, LOCAL_STORAGE_PATH for `'storage'`).
 * Returns null when the file should be accessed through WebDAV or when BACKUP_PATH is unset.
 */
export function resolveLocalBackupPath(
    backup: { path: string; location?: BackupLocation },
    options?: { backupRoot?: string | null; localStorageRoot?: string | null },
): string | null {
    const location = backup.location ?? 'storage';
    if (location === 'custom') {
        const backupRoot = options && 'backupRoot' in options ? options.backupRoot ?? null : getBackupRoot();
        if (!backupRoot) return null;
        return resolveAbsoluteWithin(backupRoot, backup.path);
    }

    const localRoot = options?.localStorageRoot ?? null;
    if (!localRoot) return null;
    try {
        return resolveAbsoluteWithin(localRoot, backup.path);
    } catch {
        return null;
    }
}

/**
 * Ensures `target` (or its closest existing parent when writing a new path) really resides inside
 * `root` after resolving symbolic links.
 */
export async function assertBackupPathWithinRoot(root: string, target: string, followFinal = true): Promise<string> {
    const resolvedRoot = path.resolve(root);
    const resolvedTarget = path.resolve(target);
    if (!isWithin(resolvedRoot, resolvedTarget)) {
        throw new Error('Backup path resolves outside the configured backup folder.');
    }

    const realRoot = await fs.realpath(resolvedRoot);
    let probe = followFinal ? resolvedTarget : path.dirname(resolvedTarget);
    for (;;) {
        try {
            const real = await fs.realpath(probe);
            if (!isWithin(realRoot, real)) {
                throw new Error('Backup path resolves outside the configured backup folder.');
            }
            return resolvedTarget;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') {
                throw error;
            }
            const parent = path.dirname(probe);
            if (parent === probe || !isWithin(resolvedRoot, parent)) {
                return resolvedTarget;
            }
            probe = parent;
        }
    }
}

/** Summary of where new backups are written, for the admin panel. */
export function getBackupStorageInfo(): BackupStorageInfo {
    const backupRoot = getBackupRoot();
    const preserveStructure = isBackupStructurePreserved();
    const backupsBase = getBackupsBaseFolder();

    if (backupRoot) {
        return {
            customPath: true,
            preserveStructure,
            path: preserveStructure ? `${backupRoot}${backupsBase}/<server-id>` : backupRoot,
        };
    }

    return {
        customPath: false,
        preserveStructure,
        path: preserveStructure ? `${backupsBase}/<server-id>` : backupsBase,
    };
}
