import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/db/dbConnect';
import verificationService from '@/lib/server/verify';
import BodyParser from '@/lib/db/bodyParser';
import portainer from '@/lib/server/portainer';
import Server from '@/lib/objects/Server';
import { findServerForUser } from '@/lib/server/access';
import { createMinecraftServerFromRecord } from '@/lib/server/minecraft';
import { getContainerName } from '@/lib/server/containerNames';
import { computeMemoryMb, getPlatformSettings } from '@/lib/server/memory';
import { applyServerRuntimeConfig } from '@/lib/server/serverRuntime';
import { applyMergedComposeToServer, syncServerFromCompose } from '@/lib/server/composeSync';
import { getServerType } from '@/lib/data/itzg';
import dockerImageUpdater from '@/lib/server/docker-image-updater';

const VERSION_PATTERN = /^(LATEST|SNAPSHOT|\d{1,2}\.\d{1,2}(\.\d{1,2})?(-(pre|rc)\d+)?|\d{2}w\d{2}[a-z])$/i;

/**
 * GET /api/server/update?uniqueId=<id>&refresh=1
 * Checks the server's container image against local tags and the remote registry (admin only).
 */
export async function GET(request: NextRequest) {
    await dbConnect();
    try {
        const user = await verificationService.getUserFromToken(request);
        if (!user || !user.isActive) return NextResponse.json({ message: 'User not found or inactive.' }, { status: 403 });
        if (!user.isAdmin) return NextResponse.json({ message: 'Only administrators can check container image updates.' }, { status: 403 });

        const url = new URL(request.url);
        const uniqueId = url.searchParams.get('uniqueId');
        const refresh = url.searchParams.get('refresh') === '1';
        const server = uniqueId ? await findServerForUser(user, uniqueId) : null;
        if (!server || server.kind === 'proxy') return NextResponse.json({ message: 'Server not found.' }, { status: 404 });

        const image = await dockerImageUpdater.checkServerUpdate(server.uniqueId, { refresh });
        return NextResponse.json({ success: true, image });
    } catch (error) {
        console.error('Server image check failed:', error);
        return NextResponse.json({ message: error instanceof Error ? error.message : 'Failed to check container image.' }, { status: 500 });
    }
}

/**
 * POST /api/server/update   { uniqueId, action: 'check-image' }           checks for a newer container image
 *                           { uniqueId, action: 'image' }                 pulls the newest image and recreates the container
 *                           { uniqueId, action: 'version', version }      moves the server to another Minecraft version
 *                           { uniqueId, action: 'type', serverType }      switches the server software type (e.g. Purpur -> Paper / Forge)
 *                           { uniqueId, action: 'memory', memoryMb }      sets or resets heap sizing
 */
export async function POST(request: NextRequest) {
    await dbConnect();
    try {
        const user = await verificationService.getUserFromToken(request);
        if (!user || !user.isActive) return NextResponse.json({ message: 'User not found or inactive.' }, { status: 403 });

        const body = await BodyParser.parseAuto(request);
        if (
            body.action !== 'check-image' &&
            body.action !== 'image' &&
            body.action !== 'version' &&
            body.action !== 'type' &&
            body.action !== 'memory'
        ) {
            return NextResponse.json({ message: 'Unknown action.' }, { status: 400 });
        }

        // Owners can switch their own server's Minecraft version or type; image pulls and memory caps stay admin-only
        if (body.action !== 'version' && body.action !== 'type' && !user.isAdmin) {
            return NextResponse.json({ message: 'Only administrators can update images and memory limits.' }, { status: 403 });
        }

        const server = body.uniqueId ? await findServerForUser(user, String(body.uniqueId)) : null;
        if (!server || server.kind === 'proxy') return NextResponse.json({ message: 'Server not found.' }, { status: 404 });

        if (body.action === 'check-image') {
            const image = await dockerImageUpdater.checkServerUpdate(server.uniqueId, { refresh: true });
            return NextResponse.json({
                success: true,
                image,
                message: !image.found
                    ? image.reason ?? 'Container was not found.'
                    : image.updateAvailable
                        ? `Update available for ${image.targetImage ?? 'this container'}.`
                        : `${image.currentImage ?? 'Container image'} is up to date.`,
            });
        }

        if (body.action === 'version') {
            const version = String(body.version ?? '').trim();
            if (!VERSION_PATTERN.test(version)) return NextResponse.json({ message: 'That is not a valid Minecraft version.' }, { status: 400 });
            const { details } = await applyServerRuntimeConfig(server, { version }, { restartIfRunning: true });
            return NextResponse.json({
                success: true,
                version,
                message: `The server is moving to ${version} and restarting.`,
                details,
            });
        }

        if (body.action === 'type') {
            const rawType = String(body.serverType ?? '').trim();
            const typeDef = getServerType(rawType);
            if (!typeDef) {
                return NextResponse.json({ message: `Unknown server type "${rawType}".` }, { status: 400 });
            }
            const { details } = await applyServerRuntimeConfig(server, { serverType: typeDef.id }, { restartIfRunning: true });
            return NextResponse.json({
                success: true,
                serverType: typeDef.id,
                serverTypeName: typeDef.name,
                message: `The server is switching to ${typeDef.name} and restarting.`,
                details,
            });
        }

        if (body.action === 'memory') {
            if (server.imported) {
                return NextResponse.json({ message: 'This server was imported with an external container definition, so memory limits stay managed there.' }, { status: 409 });
            }
            const config = (server.serverConfig ?? {}) as unknown as Record<string, unknown>;
            let mb: number;
            let mode: 'auto' | 'manual';
            if (body.memoryMb === 'auto') {
                mb = computeMemoryMb({
                    serverType: String(config.serverType ?? ''),
                    plugins: Array.isArray(config.plugins) ? config.plugins.length : 0,
                    mods: Array.isArray(config.mods) ? config.mods.length : 0,
                    players: Number(config.maxPlayers) || 20,
                }, await getPlatformSettings());
                mode = 'auto';
            } else {
                mb = Math.round(Number(body.memoryMb));
                if (!Number.isFinite(mb) || mb < 512 || mb > 1024 * 1024) return NextResponse.json({ message: 'Memory has to be at least 512 MB.' }, { status: 400 });
                mode = 'manual';
            }
            await Server.updateOne({ _id: server._id }, { $set: { 'serverConfig.serverMemory': mb, 'serverConfig.memoryMode': mode } });
            return NextResponse.json({ success: true, message: `Memory is ${mb} MB (${mode}). It applies the next time the container is recreated.`, memory: { mb, mode } });
        }

        const environments = await portainer.getEnvironments();
        if (environments.length === 0) return NextResponse.json({ message: 'No container environment is available.' }, { status: 503 });
        const environmentId = server.environmentId && environments.some(env => env.Id === server.environmentId)
            ? server.environmentId
            : environments[0].Id;
        portainer.DefaultEnvironmentId = environmentId;

        if (server.imported) {
            const check = await dockerImageUpdater.checkServerUpdate(server.uniqueId, { refresh: false });
            const stack = check.stackName ? await portainer.getStackByName(check.stackName).catch(() => null) : null;
            if (!stack) {
                return NextResponse.json({
                    message: check.reason ?? 'No Portainer stack found for this imported container; update it where its container is defined.',
                }, { status: 409 });
            }
            const composeContent = await portainer.getStackFileContent(stack.Id);
            await portainer.updateStack(stack.Id, composeContent, environmentId, true);
            await Server.updateOne({ _id: server._id }, { $unset: { startGuard: '' } });
            return NextResponse.json({
                success: true,
                message: 'The image was pulled and the imported server stack is recreating.',
                details: [`Stack: ${stack.Name}`],
            });
        }

        const { syncServerNetwork } = await import('@/lib/server/network/service');
        await syncServerFromCompose(server, { environmentId, force: true }).catch(() => null);
        const synced = await syncServerNetwork(server, { environmentId });
        const fresh = (await Server.findOne({ _id: server._id })) ?? server;

        const applied = await applyMergedComposeToServer(fresh, environmentId, {
            mode: 'recreate-missing',
            pullImage: true,
            fallbackGenerateYaml: async () => createMinecraftServerFromRecord(fresh, environmentId, fresh.email).generateDockerComposeYaml(),
        });
        if (!applied.applied) return NextResponse.json({ message: `The container stack of ${getContainerName(fresh)} was not found. Redeploy the server first.` }, { status: 404 });
        await Server.updateOne({ _id: server._id }, { $unset: { startGuard: '' } });

        return NextResponse.json({
            success: true,
            message: 'The image was pulled and the server is restarting.',
            details: synced.details,
        });
    } catch (error) {
        console.error('Server update failed:', error);
        return NextResponse.json({ message: error instanceof Error ? error.message : 'Update failed.' }, { status: 500 });
    }
}
