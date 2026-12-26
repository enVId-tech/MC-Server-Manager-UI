import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/db/dbConnect';
import Backup from '@/lib/objects/Backup';
import Server from '@/lib/objects/Server';
import { requireAdmin } from '@/lib/server/auth';
import { effectivePolicy, getBackupDefaults, setBackupDefaults } from '@/lib/server/backups/settings';
import { getBackupStorageInfo } from '@/lib/server/backups/paths';
import { getAllPruneProgress, getPruneProgress, isBackupRunning, startPruneBackupsJob } from '@/lib/server/backups/service';

/**
 * GET /api/admin/backups  the default backup rule and, for every server, the rule it follows and its backups
 * PUT /api/admin/backups  { enabled, intervalHours, keep, incremental, engine, scheduleMode, schedules }  changes the default rule
 *
 * The rules of single servers are changed through POST /api/server/backups, which is administrators only too.
 */
export async function GET(request: NextRequest) {
    const auth = await requireAdmin(request);
    if (auth.response) return auth.response;
    await dbConnect();

    const [defaults, servers, totals] = await Promise.all([
        getBackupDefaults(),
        Server.find({ kind: { $ne: 'proxy' } }, 'uniqueId serverName email backupPolicy lastBackupAt lastBackupError').sort({ serverName: 1 }).lean(),
        Backup.aggregate<{ _id: string; count: number; bytes: number }>([{ $group: { _id: '$serverId', count: { $sum: 1 }, bytes: { $sum: '$sizeBytes' } } }]),
    ]);
    const byServer = new Map(totals.map(item => [item._id, item]));

    return NextResponse.json({
        success: true,
        defaults,
        storage: getBackupStorageInfo(),
        pruneProgressByServer: getAllPruneProgress(),
        servers: servers.map(server => ({
            uniqueId: server.uniqueId,
            serverName: server.serverName,
            owner: server.email,
            policy: effectivePolicy(server, defaults),
            rawPolicy: {
                mode: server.backupPolicy?.mode ?? 'default',
                ...(server.backupPolicy?.intervalHours !== undefined ? { intervalHours: server.backupPolicy.intervalHours } : {}),
                ...(server.backupPolicy?.keep !== undefined ? { keep: server.backupPolicy.keep } : {}),
                scope: server.backupPolicy?.scope === 'full' ? 'full' : 'worlds',
                engine: server.backupPolicy?.engine ?? 'default',
                scheduleMode: server.backupPolicy?.scheduleMode === 'schedules' ? 'schedules' : 'interval',
                schedules: server.backupPolicy?.schedules ?? [],
            },
            lastBackupAt: server.lastBackupAt ?? null,
            lastBackupError: server.lastBackupError ?? null,
            running: isBackupRunning(server.uniqueId),
            pruneProgress: getPruneProgress(server.uniqueId),
            count: byServer.get(server.uniqueId)?.count ?? 0,
            bytes: byServer.get(server.uniqueId)?.bytes ?? 0,
        })),
    });
}

export async function PUT(request: NextRequest) {
    const auth = await requireAdmin(request);
    if (auth.response) return auth.response;
    const body = await request.json().catch(() => ({}));
    try {
        await setBackupDefaults({
            enabled: body?.enabled,
            intervalHours: body?.intervalHours,
            keep: body?.keep,
            incremental: body?.incremental,
            engine: body?.engine,
            scheduleMode: body?.scheduleMode,
            schedules: body?.schedules,
        });
    } catch (error) {
        return NextResponse.json({ message: error instanceof Error ? error.message : 'Invalid backup defaults.' }, { status: 400 });
    }
    const defaults = await getBackupDefaults();
    let started = 0;
    let totalRemaining = 0;
    if (defaults.enabled) {
        const servers = await Server.find({ kind: { $ne: 'proxy' } }, 'uniqueId serverName backupPolicy').lean();
        for (const server of servers) {
            const policy = effectivePolicy(server, defaults);
            if (!policy.enabled) continue;
            const job = await startPruneBackupsJob(server.uniqueId, policy.keep);
            if (job.active) {
                started += 1;
                totalRemaining += job.remaining;
            }
        }
    }
    return NextResponse.json({
        success: true,
        defaults,
        started,
        totalRemaining,
        pruneProgressByServer: getAllPruneProgress(),
    });
}

export async function POST(request: NextRequest) {
    const auth = await requireAdmin(request);
    if (auth.response) return auth.response;
    const body = await request.json().catch(() => ({}));
    if (body?.action !== 'prune-all') {
        return NextResponse.json({ message: 'Unknown action.' }, { status: 400 });
    }

    await dbConnect();
    const defaults = await getBackupDefaults();
    const servers = await Server.find({ kind: { $ne: 'proxy' } }, 'uniqueId serverName backupPolicy').lean();
    let started = 0;
    let skipped = 0;
    let totalRemaining = 0;

    for (const server of servers) {
        const policy = effectivePolicy(server, defaults);
        const job = await startPruneBackupsJob(server.uniqueId, policy.keep);
        if (job.skippedRunning) {
            skipped += 1;
        } else if (job.active) {
            started += 1;
            totalRemaining += job.remaining;
        }
    }

    return NextResponse.json(
        {
            success: true,
            started,
            skipped,
            totalRemaining,
            pruneProgressByServer: getAllPruneProgress(),
        },
        { status: started > 0 ? 202 : 200 },
    );
}
