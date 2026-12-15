import Server, { type IServer } from '@/lib/objects/Server';
import portainer from '@/lib/server/portainer';
import { getContainerName } from '@/lib/server/containerNames';
import { createMinecraftServerFromRecord } from '@/lib/server/minecraft';
import { getServerFolderPath } from '@/lib/server/serverPaths';
import serverStorage from '@/lib/server/storage';
import { syncServerNetwork } from '@/lib/server/network/service';
import { applyMergedComposeToServer, syncServerFromCompose } from '@/lib/server/composeSync';
import { getServerType, getImageTag } from '@/lib/data/itzg';

export interface RuntimeConfigChange {
    serverType?: string;
    version?: string;
    port?: number;
}

function upsertEnvList(env: string[], key: string, value: string): string[] {
    const prefix = `${key}=`;
    const filtered = env.filter(entry => !entry.startsWith(prefix));
    filtered.push(`${key}=${value}`);
    return filtered;
}

/** Updates `server-port=<port>` in `server.properties` on storage or inside container `/data`. */
export async function updateServerPropertiesPort(
    server: IServer,
    port: number,
    containerId: string | null,
    environmentId: number
): Promise<void> {
    const folder = getServerFolderPath(server, server.email ?? '');
    const propPath = `${folder}/server.properties`;
    const updateLines = (raw: string) => {
        const lines = raw.split(/\r?\n/);
        let found = false;
        const next = lines.map(line => {
            if (/^\s*server-port\s*=/.test(line)) {
                found = true;
                return `server-port=${port}`;
            }
            return line;
        });
        if (!found) next.push(`server-port=${port}`);
        return next.join('\n');
    };

    let updatedStorage = false;
    try {
        if (await serverStorage.exists(propPath)) {
            const raw = (await serverStorage.getFileContents(propPath)).toString('utf8');
            await serverStorage.uploadFile(propPath, Buffer.from(updateLines(raw), 'utf8'), true);
            updatedStorage = true;
        }
    } catch {
        // fallback to container
    }

    if (!updatedStorage && containerId) {
        const cmd = `if [ -f /data/server.properties ]; then sed -i 's/^[[:space:]]*server-port[[:space:]]*=.*/server-port=${port}/' /data/server.properties; grep -q '^server-port=' /data/server.properties || echo 'server-port=${port}' >> /data/server.properties; fi`;
        await portainer.executeCommand(containerId, cmd, environmentId).catch(() => undefined);
    }
}

async function recreateStandaloneContainer(
    containerId: string,
    containerName: string,
    environmentId: number,
    changes: { type?: string; version?: string; port?: number; oldPort?: number; isBedrock?: boolean }
): Promise<boolean> {
    const details = await portainer.getContainerDetails(containerId, environmentId);
    const wasRunning = details.State && typeof (details.State as unknown as { Running?: boolean }).Running === 'boolean'
        ? Boolean((details.State as unknown as { Running?: boolean }).Running)
        : true;

    const config = { ...(details.Config ?? {}) } as Record<string, unknown>;
    const hostConfig = { ...(details.HostConfig ?? {}) } as Record<string, unknown>;
    const env = Array.isArray(config.Env) ? [...(config.Env as string[])] : [];

    let nextEnv = env;
    if (changes.type) nextEnv = upsertEnvList(nextEnv, 'TYPE', changes.type.toUpperCase());
    if (changes.version) nextEnv = upsertEnvList(nextEnv, 'VERSION', changes.version);
    if (changes.port !== undefined) nextEnv = upsertEnvList(nextEnv, 'SERVER_PORT', String(changes.port));
    config.Env = nextEnv;

    if (changes.port !== undefined) {
        const proto = changes.isBedrock ? 'udp' : 'tcp';
        const oldPortKey = `${changes.oldPort ?? 25565}/${proto}`;
        const newPortKey = `${changes.port}/${proto}`;

        const exposed = { ...((config.ExposedPorts as Record<string, unknown>) ?? {}) };
        delete exposed[oldPortKey];
        exposed[newPortKey] = {};
        config.ExposedPorts = exposed;

        const bindings = { ...((hostConfig.PortBindings as Record<string, Array<{ HostIp?: string; HostPort?: string }>>) ?? {}) };
        if (bindings[oldPortKey] || bindings['25565/tcp'] || bindings['19132/udp']) {
            delete bindings[oldPortKey];
            bindings[newPortKey] = [{ HostIp: '', HostPort: String(changes.port) }];
            hostConfig.PortBindings = bindings;
        }
    }

    const networks = Object.keys((details.NetworkSettings?.Networks as Record<string, unknown>) ?? {});

    if (wasRunning) {
        await portainer.stopContainer(containerId, environmentId, 20).catch(() => undefined);
    }
    await portainer.removeContainer(containerId, environmentId, true);

    const createPayload = {
        ...config,
        HostConfig: hostConfig,
    };
    const createRes = await portainer.axiosInstance.post(
        `/api/endpoints/${environmentId}/docker/containers/create?name=${encodeURIComponent(containerName)}`,
        createPayload
    );
    const newId = (createRes.data as { Id: string }).Id;

    for (const netName of networks) {
        if (netName && netName !== 'bridge' && netName !== 'host' && netName !== 'none') {
            await portainer.connectContainerToNetwork(newId, netName, environmentId).catch(() => undefined);
        }
    }

    if (wasRunning) {
        await portainer.startContainer(newId, environmentId);
    }
    return true;
}

/**
 * Updates DB config + Portainer stack/container + server.properties + Velocity proxy network when
 * an admin/owner changes server type, version, or port. Restarts running containers cleanly when changed.
 */
export async function applyServerRuntimeConfig(
    server: IServer,
    changes: RuntimeConfigChange,
    options: { environmentId?: number; restartIfRunning?: boolean } = {}
): Promise<{ details: string[]; restarted: boolean }> {
    const environmentId = options.environmentId ?? await portainer.getValidEnvironmentId(server.environmentId ?? null);
    await syncServerFromCompose(server, { environmentId, force: true }).catch(() => null);
    const currentServer = (await Server.findOne({ _id: server._id })) ?? server;

    const details: string[] = [];
    const oldPort = Number(currentServer.port) || 25565;

    const currentConfig = ((currentServer.serverConfig ?? {}) as unknown as Record<string, unknown>);
    const nextType = changes.serverType ? (getServerType(changes.serverType)?.id ?? changes.serverType.toLowerCase()) : String(currentConfig.serverType ?? 'vanilla');
    const nextVersion = changes.version?.trim() || String(currentConfig.version ?? 'LATEST');
    const nextPort = changes.port ?? oldPort;

    const portChanged = changes.port !== undefined && nextPort !== oldPort;
    const typeChanged = changes.serverType !== undefined && nextType !== String(currentConfig.serverType ?? '').toLowerCase();
    const versionChanged = changes.version !== undefined && nextVersion !== String(currentConfig.version ?? '');
    const runtimeChanged = portChanged || versionChanged || typeChanged;

    const setUpdates: Record<string, unknown> = {};
    if (changes.serverType !== undefined) setUpdates['serverConfig.serverType'] = nextType;
    if (changes.version !== undefined) setUpdates['serverConfig.version'] = nextVersion;
    if (changes.port !== undefined) {
        setUpdates.port = nextPort;
        setUpdates['serverConfig.port'] = nextPort;
        setUpdates['serverConfig.serverProperties.server-port'] = String(nextPort);
    }

    if (Object.keys(setUpdates).length > 0) {
        await Server.updateOne({ _id: currentServer._id }, { $set: setUpdates, $unset: { startGuard: '' } });
    }

    const refreshed = (await Server.findOne({ _id: currentServer._id })) ?? currentServer;
    const containerName = getContainerName(refreshed);
    const existingContainer = await portainer.getContainerByIdentifier(containerName, environmentId).catch(() => null);
    const wasRunning = existingContainer?.State === 'running' || existingContainer?.State === 'restarting';

    if (portChanged) {
        await updateServerPropertiesPort(refreshed, nextPort, existingContainer?.Id ?? null, environmentId);
        details.push(`Updated server-port in server.properties to ${nextPort}.`);
    }

    // Re-sync proxy network FIRST when port or version changed so Velocity gets the new port/forwarding & reloads!
    const networkSync = await syncServerNetwork(refreshed, { environmentId, reload: true });
    details.push(...networkSync.details);
    const syncedRecord = (await Server.findOne({ _id: refreshed._id })) ?? refreshed;

    const explicitEnvKeys = new Set<string>();
    if (typeChanged) explicitEnvKeys.add('TYPE');
    if (versionChanged) explicitEnvKeys.add('VERSION');

    const typeDef = getServerType(nextType);
    const nextImage = typeDef?.id === 'bedrock'
        ? 'itzg/minecraft-bedrock-server:latest'
        : `itzg/minecraft-server:${typeDef?.versionFromPack ? 'latest' : getImageTag(nextVersion)}`;

    const isBedrock = /bedrock/i.test(nextType);
    let restarted = false;

    const composeResult = await applyMergedComposeToServer(syncedRecord, environmentId, {
        mode: 'apply-explicit',
        explicitEnvKeys,
        ...(portChanged ? { explicitPort: { oldPort, newPort: nextPort, isBedrock } } : {}),
        ...(versionChanged || typeChanged ? { explicitImage: nextImage } : {}),
        pullImage: Boolean(versionChanged || typeChanged),
        fallbackGenerateYaml: !syncedRecord.imported
            ? async () => createMinecraftServerFromRecord(syncedRecord, environmentId, syncedRecord.email).generateDockerComposeYaml()
            : undefined,
    });

    if (composeResult.applied) {
        restarted = true;
        details.push(`Updated Docker Compose (${composeResult.sourceKind}) while preserving custom Compose settings.`);
    } else if (existingContainer && runtimeChanged) {
        await recreateStandaloneContainer(existingContainer.Id, containerName, environmentId, {
            type: changes.serverType ? nextType : undefined,
            version: changes.version ? nextVersion : undefined,
            port: portChanged ? nextPort : undefined,
            oldPort,
            isBedrock,
        });
        restarted = wasRunning;
        details.push('Recreated container with updated runtime settings.');
    } else if (!existingContainer && !syncedRecord.imported) {
        details.push('Saved configuration (no container stack deployed yet).');
    }

    if (!restarted && wasRunning && options.restartIfRunning && runtimeChanged) {
        const latestContainer = await portainer.getContainerByIdentifier(containerName, environmentId).catch(() => null);
        if (latestContainer) {
            await portainer.restartContainer(latestContainer.Id, environmentId, 20);
            restarted = true;
            details.push('Restarted running container to apply changes.');
        }
    }

    return { details, restarted };
}
