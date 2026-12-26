import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/db/dbConnect';
import Backup from '@/lib/objects/Backup';
import Server from '@/lib/objects/Server';
import { findServerForUser } from '@/lib/server/access';
import verificationService from '@/lib/server/verify';
import { findSnapshotsAfter } from '@/lib/server/backups/restore';
import { getNextIntervalSlot, getNextScheduledOccurrence } from '@/lib/server/backups/schedule';
import { cleanPolicy, effectivePolicy, getBackupDefaults, normalizeEngine, normalizeScope } from '@/lib/server/backups/settings';
import { createServerBackup, deleteBackup, getPruneProgress, isBackupRunning, startPruneBackupsJob, toSnapshotChainRecords, type BackupRunMode } from '@/lib/server/backups/service';
import type { IUser } from '@/lib/objects/User';

async function resolve(request: NextRequest, identifier: string | null | undefined) {
    await dbConnect();
    const user: IUser | null = await verificationService.getUserFromToken(request);
    if (!user || !user.isActive) return { response: NextResponse.json({ message: 'User not found or inactive.' }, { status: 403 }) };
    if (!identifier) return { response: NextResponse.json({ message: 'A server identifier is required.' }, { status: 400 }) };
    const server = await findServerForUser(user, identifier);
    if (!server) return { response: NextResponse.json({ message: 'Server not found.' }, { status: 404 }) };
    return { user, server };
}

function adminOnly(user: IUser) {
    return user.isAdmin ? null : NextResponse.json({ message: 'Administrative privileges required.' }, { status: 403 });
}

/**
 * GET /api/server/backups?uniqueId=<id>  the backups of a server and the rule they follow. Owners and administrators
 * may list and download them; only administrators change the rule, make backups by hand and delete them.
 */
export async function GET(request: NextRequest) {
    try {
        const found = await resolve(request, new URL(request.url).searchParams.get('uniqueId'));
        if ('response' in found) return found.response;
        const { user, server } = found;

        const [defaults, backups] = await Promise.all([getBackupDefaults(), Backup.find({ serverId: server.uniqueId }).sort({ createdAt: -1 })]);
        const chainRecords = toSnapshotChainRecords(backups);
        const policy = effectivePolicy(server, defaults);
        const nextBackupAt = !policy.enabled
            ? null
            : policy.scheduleMode === 'schedules'
                ? getNextScheduledOccurrence(policy.schedules, new Date())?.toISOString() ?? null
                : getNextIntervalSlot(policy.intervalHours, new Date()).toISOString();
        return NextResponse.json({
            success: true,
            isAdmin: user.isAdmin,
            running: isBackupRunning(server.uniqueId),
            pruneProgress: getPruneProgress(server.uniqueId),
            policy,
            nextBackupAt,
            lastBackupAt: server.lastBackupAt ?? null,
            // Why a backup failed can mention paths and hosts, so only administrators read it
            lastBackupError: user.isAdmin ? server.lastBackupError ?? null : null,
            ...(user.isAdmin ? {
                rawPolicy: {
                    mode: server.backupPolicy?.mode ?? 'default',
                    intervalHours: server.backupPolicy?.intervalHours,
                    keep: server.backupPolicy?.keep,
                    scope: server.backupPolicy?.scope === 'full' ? 'full' : 'worlds',
                    engine: server.backupPolicy?.engine ?? 'default',
                    scheduleMode: server.backupPolicy?.scheduleMode === 'schedules' ? 'schedules' : 'interval',
                    schedules: server.backupPolicy?.schedules ?? [],
                },
                defaults,
            } : {}),
            backups: backups.map(item => ({
                id: String(item._id),
                kind: item.kind,
                scope: item.scope === 'worlds' ? 'worlds' : 'full',
                snapshotType: (item.snapshotType ?? 'full') as 'base' | 'delta' | 'full',
                engine: (item.engine ?? 'file-zip') as 'binary-diff' | 'chunk-dedup' | 'file-zip',
                fileName: item.fileName,
                sizeBytes: item.sizeBytes,
                totalSizeBytes: item.totalSizeBytes ?? null,
                fileCount: item.fileCount ?? null,
                changedFiles: item.changedFiles ?? null,
                deletedFiles: item.deletedFiles ?? null,
                newerCount: findSnapshotsAfter(chainRecords, String(item._id)).length,
                startedAt: item.startedAt ?? null,
                finishedAt: item.finishedAt ?? item.createdAt,
                createdAt: item.createdAt,
            })),
        });
    } catch (error) {
        console.error('Backups list error:', error);
        return NextResponse.json({ message: 'Failed to read the backups.' }, { status: 500 });
    }
}

function normalizeRunMode(value: unknown): BackupRunMode | null {
    if (value === 'incremental' || value === 'base' || value === 'full') return value;
    return null;
}

/**
 * POST /api/server/backups  administrators only
 *   { uniqueId, action: 'create', scope?, snapshotMode? }                   make a backup now (regardless of schedule)
 *   { uniqueId, action: 'policy', mode?, intervalHours?, keep?, scope? }    mode is default, custom or off; scope is worlds or full
 */
export async function POST(request: NextRequest) {
    try {
        const body = await request.json().catch(() => ({}));
        const found = await resolve(request, body?.uniqueId);
        if ('response' in found) return found.response;
        const { user, server } = found;
        const denied = adminOnly(user);
        if (denied) return denied;

        if (body.action === 'policy') {
            const policy = cleanPolicy(body, server.backupPolicy);
            if (!policy) return NextResponse.json({ message: 'Invalid backup policy. Mode must be default, custom or off, scope must be worlds or full, and any schedules must be valid.' }, { status: 400 });
            await Server.updateOne({ _id: server._id }, { $set: { backupPolicy: policy } });
            const defaults = await getBackupDefaults();
            const applied = effectivePolicy({ backupPolicy: policy }, defaults);
            const pruneProgress = applied.enabled
                ? await startPruneBackupsJob(server.uniqueId, applied.keep)
                : null;
            return NextResponse.json({
                success: true,
                policy: applied,
                rawPolicy: policy,
                pruneProgress,
                pruned: pruneProgress?.removed ?? 0,
                pruneErrors: pruneProgress?.errors ?? [],
            });
        }

        if (body.action === 'prune') {
            const defaults = await getBackupDefaults();
            const applied = effectivePolicy(server, defaults);
            const pruneProgress = await startPruneBackupsJob(server.uniqueId, applied.keep);
            return NextResponse.json(
                {
                    success: true,
                    started: pruneProgress.active,
                    skippedRunning: Boolean(pruneProgress.skippedRunning),
                    keep: applied.keep,
                    pruneProgress,
                },
                { status: pruneProgress.active ? 202 : 200 },
            );
        }

        if (body.action === 'create') {
            const hasScope = body.scope !== undefined && body.scope !== null && body.scope !== '';
            const scopeOverride = hasScope ? normalizeScope(body.scope) : undefined;
            if (hasScope && !scopeOverride) {
                return NextResponse.json({ message: 'Scope must be worlds or full.' }, { status: 400 });
            }
            const hasRunMode = body.snapshotMode !== undefined && body.snapshotMode !== null && body.snapshotMode !== '';
            const snapshotModeOverride = hasRunMode ? normalizeRunMode(body.snapshotMode) : undefined;
            if (hasRunMode && !snapshotModeOverride) {
                return NextResponse.json({ message: 'Backup type must be incremental, base, or full.' }, { status: 400 });
            }
            const hasEngine = body.engine !== undefined && body.engine !== null && body.engine !== '' && body.engine !== 'default';
            const engineOverride = hasEngine ? normalizeEngine(body.engine) : undefined;
            if (hasEngine && !engineOverride) {
                return NextResponse.json({ message: 'Backup engine must be binary-diff, chunk-dedup, or file-zip.' }, { status: 400 });
            }
            const backup = await createServerBackup(
                server,
                'manual',
                scopeOverride ?? undefined,
                snapshotModeOverride ?? undefined,
                engineOverride ?? undefined,
            );
            return NextResponse.json({
                success: true,
                backup: {
                    id: String(backup._id),
                    kind: backup.kind,
                    scope: backup.scope === 'worlds' ? 'worlds' : 'full',
                    snapshotType: (backup.snapshotType ?? 'full') as 'base' | 'delta' | 'full',
                    engine: (backup.engine ?? 'file-zip') as 'binary-diff' | 'chunk-dedup' | 'file-zip',
                    fileName: backup.fileName,
                    sizeBytes: backup.sizeBytes,
                    totalSizeBytes: backup.totalSizeBytes ?? null,
                    fileCount: backup.fileCount ?? null,
                    changedFiles: backup.changedFiles ?? null,
                    deletedFiles: backup.deletedFiles ?? null,
                    startedAt: backup.startedAt ?? null,
                    finishedAt: backup.finishedAt ?? backup.createdAt,
                    createdAt: backup.createdAt,
                },
            });
        }

        return NextResponse.json({ message: 'Unknown action.' }, { status: 400 });
    } catch (error) {
        console.error('Backups action error:', error);
        return NextResponse.json({ message: error instanceof Error ? error.message : 'The backup failed.' }, { status: 500 });
    }
}

/** DELETE /api/server/backups?uniqueId=<id>&id=<backup>  administrators only */
export async function DELETE(request: NextRequest) {
    try {
        const url = new URL(request.url);
        const found = await resolve(request, url.searchParams.get('uniqueId'));
        if ('response' in found) return found.response;
        const denied = adminOnly(found.user);
        if (denied) return denied;

        const id = url.searchParams.get('id') ?? '';
        const backup = /^[a-f0-9]{24}$/i.test(id) ? await Backup.findOne({ _id: id, serverId: found.server.uniqueId }) : null;
        if (!backup) return NextResponse.json({ message: 'Backup not found.' }, { status: 404 });
        if (backup.snapshotType === 'delta' && backup.kind === 'auto') {
            return NextResponse.json(
                { message: 'Automatic incremental snapshots cannot be deleted manually. Only base snapshots, manual increments, and standalone full backups can be deleted.' },
                { status: 400 },
            );
        }
        await deleteBackup(backup, { foldIntoParent: backup.snapshotType === 'delta' && backup.kind === 'manual' });
        return NextResponse.json({ success: true });
    } catch (error) {
        console.error('Backup delete error:', error);
        return NextResponse.json(
            { message: error instanceof Error ? error.message : 'Failed to delete the backup.' },
            { status: 500 },
        );
    }
}
