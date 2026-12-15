import path from 'node:path';
import dbConnect from '@/lib/db/dbConnect';
import PlatformSettings from '@/lib/objects/PlatformSettings';
import Server, { type IServer } from '@/lib/objects/Server';
import User, { type IUser } from '@/lib/objects/User';
import { deleteServer } from '@/lib/server/deleteServer';
import { getServerBasePath, getServerFolderPath } from '@/lib/server/serverPaths';
import serverStorage from '@/lib/server/storage';

export type ShareSourceOfTruth = 'share' | 'manager';

export interface ShareSyncSettings {
    shareSweepEnabled: boolean;
    shareSourceOfTruth: ShareSourceOfTruth;
}

export interface ShareSweepResult {
    ran: boolean;
    sourceOfTruth: ShareSourceOfTruth;
    checked: number;
    removedServers: Array<{ uniqueId: string; serverName: string; folderPath: string }>;
    restoredFolders: Array<{ uniqueId: string; serverName: string; folderPath: string }>;
    skippedReason?: string;
    errors: string[];
}

export const DEFAULT_SHARE_SETTINGS: ShareSyncSettings = {
    shareSweepEnabled: true,
    shareSourceOfTruth: 'share',
};

/** Reads the network-share sweep configuration (defaults: enabled, share is source of truth). */
export async function getShareSyncSettings(): Promise<ShareSyncSettings> {
    try {
        await dbConnect();
        const stored = await PlatformSettings.findOne({ key: 'platform' }).lean<Partial<ShareSyncSettings> | null>();
        return {
            shareSweepEnabled: typeof stored?.shareSweepEnabled === 'boolean' ? stored.shareSweepEnabled : true,
            shareSourceOfTruth: stored?.shareSourceOfTruth === 'manager' ? 'manager' : 'share',
        };
    } catch {
        return { ...DEFAULT_SHARE_SETTINGS };
    }
}

/** Saves the network-share sweep toggle and source-of-truth setting. */
export async function saveShareSyncSettings(update: Partial<ShareSyncSettings>): Promise<ShareSyncSettings> {
    await dbConnect();
    const clean: Partial<ShareSyncSettings> = {};
    if (typeof update.shareSweepEnabled === 'boolean') {
        clean.shareSweepEnabled = update.shareSweepEnabled;
    }
    if (update.shareSourceOfTruth === 'share' || update.shareSourceOfTruth === 'manager') {
        clean.shareSourceOfTruth = update.shareSourceOfTruth;
    }
    if (Object.keys(clean).length > 0) {
        await PlatformSettings.updateOne({ key: 'platform' }, { $set: clean }, { upsert: true });
    }
    return getShareSyncSettings();
}

/**
 * Pure guard deciding whether a server's missing folder should be treated as an admin deletion on the share.
 * Prevents mass accidental deletion when a share root isn't mounted/reachable or when the server was just created.
 */
export function evaluateShareMissingDecision(params: {
    baseReachable: boolean;
    parentReachable: boolean;
    folderExists: boolean;
    anySiblingPresent: boolean;
    totalCandidates: number;
    createdAt?: Date | string | null;
    nowMs?: number;
}): { shouldAct: boolean; reason?: string } {
    if (!params.baseReachable) return { shouldAct: false, reason: 'Share base directory is unreachable.' };
    if (params.folderExists) return { shouldAct: false };
    if (!params.parentReachable) return { shouldAct: false, reason: 'Parent directory is not present on the share.' };
    // Refuse to wipe everything at once if multiple servers exist and not a single one can be seen on the share
    if (params.totalCandidates >= 2 && !params.anySiblingPresent) {
        return { shouldAct: false, reason: 'No managed folders matched on the share (possible unmounted volume).' };
    }
    if (params.createdAt) {
        const createdMs = typeof params.createdAt === 'string' ? Date.parse(params.createdAt) : params.createdAt.getTime();
        const now = params.nowMs ?? Date.now();
        if (Number.isFinite(createdMs) && now - createdMs < 10 * 60 * 1000) {
            return { shouldAct: false, reason: 'Server was created less than 10 minutes ago.' };
        }
    }
    return { shouldAct: true };
}

let sweepInFlight: Promise<ShareSweepResult> | null = null;

/**
 * Checks managed server folders against the configured network share.
 * - When `sourceOfTruth === 'share'` (default): servers whose share folder was deleted are removed from the manager + container runtime.
 * - When `sourceOfTruth === 'manager'`: missing share folders are recreated so the manager retains authority.
 */
export async function sweepDeletedShareFolders(options: { force?: boolean } = {}): Promise<ShareSweepResult> {
    if (sweepInFlight) return sweepInFlight;

    sweepInFlight = (async (): Promise<ShareSweepResult> => {
        const settings = await getShareSyncSettings();
        if (!settings.shareSweepEnabled && !options.force) {
            return {
                ran: false,
                sourceOfTruth: settings.shareSourceOfTruth,
                checked: 0,
                removedServers: [],
                restoredFolders: [],
                skippedReason: 'Share sweep is disabled.',
                errors: [],
            };
        }

        await dbConnect();
        const basePath = getServerBasePath();
        let baseReachable = false;
        try {
            baseReachable = await serverStorage.exists(basePath);
            if (baseReachable) {
                await serverStorage.getDirectoryContents(basePath);
            }
        } catch {
            baseReachable = false;
        }

        if (!baseReachable) {
            return {
                ran: false,
                sourceOfTruth: settings.shareSourceOfTruth,
                checked: 0,
                removedServers: [],
                restoredFolders: [],
                skippedReason: `Share root "${basePath}" is currently unreachable or unmounted.`,
                errors: [],
            };
        }

        const servers = await Server.find({});
        const checks = await Promise.all(servers.map(async server => {
            const folderPath = getServerFolderPath(server, server.email ?? '');
            const parentPath = path.posix.dirname(folderPath);
            // Ignore servers whose folder points outside the shared root (e.g., host-local custom mount without share mapping)
            const normalizedFolder = path.posix.normalize(folderPath);
            const normalizedBase = path.posix.normalize(basePath);
            const underBase = normalizedFolder === normalizedBase || normalizedFolder.startsWith(`${normalizedBase}/`);
            if (!underBase) {
                return { server, folderPath, underBase: false, parentReachable: false, folderExists: true };
            }

            let folderExists = false;
            let parentReachable = false;
            try {
                folderExists = await serverStorage.exists(folderPath);
                parentReachable = folderExists ? true : await serverStorage.exists(parentPath);
                if (parentReachable && !folderExists) {
                    // Verify parent directory can actually be listed cleanly (not a transient permission/IO blip)
                    await serverStorage.getDirectoryContents(parentPath);
                }
            } catch {
                // On any transient storage error assume folder may exist so we never falsely purge
                return { server, folderPath, underBase: true, parentReachable: false, folderExists: true };
            }
            return { server, folderPath, underBase: true, parentReachable, folderExists };
        }));

        const scoped = checks.filter(c => c.underBase);
        const anySiblingPresent = scoped.some(c => c.folderExists);
        const removedServers: Array<{ uniqueId: string; serverName: string; folderPath: string }> = [];
        const restoredFolders: Array<{ uniqueId: string; serverName: string; folderPath: string }> = [];
        const errors: string[] = [];

        for (const item of scoped) {
            const decision = evaluateShareMissingDecision({
                baseReachable,
                parentReachable: item.parentReachable,
                folderExists: item.folderExists,
                anySiblingPresent,
                totalCandidates: scoped.length,
                createdAt: (item.server as IServer & { createdAt?: Date }).createdAt,
            });
            if (!decision.shouldAct) continue;

            if (settings.shareSourceOfTruth === 'share') {
                try {
                    const owner = await User.findOne({ email: item.server.email });
                    const del = await deleteServer(
                        item.server.uniqueId,
                        item.server.toObject(),
                        (owner ?? { email: item.server.email }) as IUser,
                        'share-sweep'
                    );
                    if (del.success) {
                        removedServers.push({
                            uniqueId: item.server.uniqueId,
                            serverName: item.server.serverName,
                            folderPath: item.folderPath,
                        });
                    } else {
                        errors.push(`${item.server.serverName}: ${del.error || 'Cleanup failed.'}`);
                    }
                } catch (err) {
                    errors.push(`${item.server.serverName}: ${err instanceof Error ? err.message : String(err)}`);
                }
            } else {
                // Source of truth is 'manager': restore missing share folder so manager state stays intact
                try {
                    await serverStorage.createDirectory(item.folderPath);
                    restoredFolders.push({
                        uniqueId: item.server.uniqueId,
                        serverName: item.server.serverName,
                        folderPath: item.folderPath,
                    });
                } catch (err) {
                    errors.push(`${item.server.serverName}: Failed to recreate folder (${err instanceof Error ? err.message : String(err)})`);
                }
            }
        }

        return {
            ran: true,
            sourceOfTruth: settings.shareSourceOfTruth,
            checked: scoped.length,
            removedServers,
            restoredFolders,
            errors,
        };
    })().finally(() => {
        sweepInFlight = null;
    });

    return sweepInFlight;
}
