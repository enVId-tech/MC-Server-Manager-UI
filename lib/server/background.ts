import { checkStartFailures } from './startGuard';
import { runAutoUpdate } from './autoUpdate';
import { adoptForSoleAdmin } from './existingServers';
import { runAddonUpdates } from './addons/manager';
import { finishPendingNetworkSetups } from './network/finishSetup';
import { recoverInterruptedPrunes, requestPruneAbort, runScheduledBackups, waitForActivePrunesToStop } from './backups/service';
import { sweepDeletedShareFolders } from './shareSweep';
import { syncServerFromCompose } from './composeSync';
import Server from '@/lib/objects/Server';
import dbConnect from '@/lib/db/dbConnect';

const globalState = globalThis as unknown as { __mcsmJobs?: boolean; __mcsmSignals?: boolean };

/**
 * Jobs that run inside the server process: stopping servers that keep failing to start, and keeping images up to
 * date. Started once from instrumentation.ts. Set BACKGROUND_JOBS=false to run none of them.
 */
export function startBackgroundJobs(): void {
    if (globalState.__mcsmJobs || process.env.BACKGROUND_JOBS?.trim().toLowerCase() === 'false') return;
    globalState.__mcsmJobs = true;

    // Reverse any backup prunes left unfinished by a prior crash or forced shutdown immediately on startup
    setTimeout(() => {
        void recoverInterruptedPrunes()
            .then(res => {
                if (res.reversed > 0 || res.finalized > 0 || res.errors.length > 0) {
                    console.log(`[backups] Crash recovery: ${res.reversed} reversed, ${res.finalized} finalized, ${res.errors.length} error(s)`);
                }
            })
            .catch(error => console.warn('[backups] Startup prune recovery failed:', error instanceof Error ? error.message : error));
    }, 2000).unref();

    // On graceful shutdown (SIGTERM/SIGINT), signal any active prune to stop and reverse its current merge
    if (!globalState.__mcsmSignals) {
        globalState.__mcsmSignals = true;
        const onShutdown = (signal: NodeJS.Signals) => {
            requestPruneAbort();
            void waitForActivePrunesToStop(5000).finally(() => {
                if (process.listenerCount(signal) === 0) {
                    process.kill(process.pid, signal);
                }
            });
        };
        process.once('SIGTERM', () => onShutdown('SIGTERM'));
        process.once('SIGINT', () => onShutdown('SIGINT'));
    }

    const guard = () => void checkStartFailures().catch(error => console.warn('[start-guard]', error instanceof Error ? error.message : error));
    const update = () => void runAutoUpdate().catch(error => console.warn('[auto-update]', error instanceof Error ? error.message : error));

    const network = () => void finishPendingNetworkSetups().catch(error => console.warn('[network-setup]', error instanceof Error ? error.message : error));
    const backups = () => void runScheduledBackups().then(notes => notes.length && console.log('[backups]', notes.join('; '))).catch(error => console.warn('[backups]', error instanceof Error ? error.message : error));
    const adopt = () => void adoptForSoleAdmin();
    const addons = () => void runAddonUpdates().catch(error => console.warn('[addons]', error instanceof Error ? error.message : error));
    const shareSweep = () => void sweepDeletedShareFolders().then(res => {
        if (res.removedServers.length > 0) {
            console.log('[share-sweep] Removed deleted share servers:', res.removedServers.map(s => s.serverName).join(', '));
        }
    }).catch(error => console.warn('[share-sweep]', error instanceof Error ? error.message : error));
    const composeSync = () => void (async () => {
        await dbConnect();
        const allServers = await Server.find({});
        for (const s of allServers) {
            await syncServerFromCompose(s).catch(() => undefined);
        }
    })().catch(error => console.warn('[compose-sync]', error instanceof Error ? error.message : error));

    setInterval(guard, 60 * 1000).unref();
    setInterval(network, 60 * 1000).unref();
    setInterval(shareSweep, 5 * 60 * 1000).unref();
    setInterval(composeSync, 5 * 60 * 1000).unref();
    // Align automatic backup checks to the top of every minute (:00.050) so interval slots start on time
    const scheduleAlignedBackups = () => {
        const now = Date.now();
        const delay = 60_000 - (now % 60_000) + 50;
        setTimeout(() => {
            backups();
            scheduleAlignedBackups();
        }, delay).unref();
    };
    scheduleAlignedBackups();
    setInterval(adopt, 10 * 60 * 1000).unref();
    setInterval(update, 60 * 60 * 1000).unref();
    setInterval(addons, 6 * 60 * 60 * 1000).unref();
    // Soon after the start, once everything else is up
    setTimeout(guard, 20 * 1000).unref();
    setTimeout(network, 30 * 1000).unref();
    setTimeout(shareSweep, 90 * 1000).unref();
    setTimeout(composeSync, 60 * 1000).unref();
    setTimeout(update, 2 * 60 * 1000).unref();
    setTimeout(adopt, 45 * 1000).unref();
    setTimeout(addons, 5 * 60 * 1000).unref();
    console.log('Background jobs started: start failure guard (every minute), unfinished proxy setups (every minute), share folder sweep (every 5 minutes), image updates (every hour), existing server detection (every 10 minutes), plugin and mod updates (every 6 hours), automatic backups (checked every minute)');
}
