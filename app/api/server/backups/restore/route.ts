import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/db/dbConnect';
import Backup from '@/lib/objects/Backup';
import { findServerForUser } from '@/lib/server/access';
import { rollbackServerToBackup } from '@/lib/server/backups/service';
import verificationService from '@/lib/server/verify';

/**
 * POST /api/server/backups/restore  { uniqueId, id }
 * Stops the server, differentially restores ONLY files that differ from the chosen backup point,
 * deletes all newer incremental snapshots after that point, and starts the server again.
 * Accessible to the server's owner and administrators.
 */
export async function POST(request: NextRequest) {
    try {
        await dbConnect();
        const user = await verificationService.getUserFromToken(request);
        if (!user || !user.isActive) {
            return NextResponse.json({ message: 'User not found or inactive.' }, { status: 403 });
        }

        const body = await request.json().catch(() => ({}));
        const uniqueId = typeof body?.uniqueId === 'string' ? body.uniqueId : null;
        const id = typeof body?.id === 'string' ? body.id : '';
        if (!uniqueId || !/^[a-f0-9]{24}$/i.test(id)) {
            return NextResponse.json({ message: 'A valid server and backup id are required.' }, { status: 400 });
        }

        const server = await findServerForUser(user, uniqueId);
        if (!server) {
            return NextResponse.json({ message: 'Server not found.' }, { status: 404 });
        }
        const backup = await Backup.findOne({ _id: id, serverId: server.uniqueId });
        if (!backup) {
            return NextResponse.json({ message: 'Backup not found.' }, { status: 404 });
        }

        const result = await rollbackServerToBackup(server, backup);
        const { stats, snapshotsDeleted, restarted } = result;
        const parts = [
            `Restored ${stats.filesRestored} changed file(s)`,
            stats.filesRemoved > 0 ? `removed ${stats.filesRemoved} newer file(s)` : null,
            stats.filesSkipped > 0 ? `kept ${stats.filesSkipped} unchanged file(s)` : null,
            snapshotsDeleted > 0 ? `deleted ${snapshotsDeleted} newer snapshot(s)` : null,
            restarted ? 'and started the server again' : null,
        ].filter(Boolean);

        return NextResponse.json({
            success: true,
            message: `${parts.join(', ')}.`,
            ...result,
        });
    } catch (error) {
        console.error('Backup rollback error:', error);
        return NextResponse.json(
            { message: error instanceof Error ? error.message : 'Failed to roll back the server.' },
            { status: 500 },
        );
    }
}
