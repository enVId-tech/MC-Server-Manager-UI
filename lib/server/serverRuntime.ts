import YAML from 'yaml';
import Server, { type IServer } from '@/lib/objects/Server';
import portainer from '@/lib/server/portainer';
import { getContainerName } from '@/lib/server/containerNames';
import { createMinecraftServerFromRecord } from '@/lib/server/minecraft';
import { getServerFolderPath } from '@/lib/server/serverPaths';
import serverStorage from '@/lib/server/storage';
import { syncServerNetwork } from '@/lib/server/network/service';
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

function updateComposeService(
    composeRaw: string,
    changes: { type?: string; version?: string; port?: number; oldPort?: number; image?: string }
): string {
    const doc = YAML.parse(composeRaw) as { services?: Record<string, Record<string, unknown>> } | null;
    if (!doc?.services || typeof doc.services !== 'object') {
        throw new Error('Could not parse container compose configuration.');
    }

    const serviceNames = Object.keys(doc.services);
    if (serviceNames.length === 0) throw new Error('Compose file has no services.');
    const service = doc.services[serviceNames[0]];

    const setEnvKey = (k: string, val: string) => {
        const rawEnv = service.environment;
        if (Array.isArray(rawEnv)) {
            service.environment = upsertEnvList(rawEnv.map(String), k, val);
        } else if (rawEnv && typeof rawEnv === 'object') {
            (rawEnv as Record<string, unknown>)[k] = val;
        } else {
            service.environment = { [k]: val };
        }
    };

    if (changes.type) setEnvKey('TYPE', changes.type.toUpperCase());
    if (changes.version) setEnvKey('VERSION', changes.version);
    if (changes.image && typeof service.image === 'string' && service.image.includes('itzg/minecraft-server')) {
        service.image = changes.image;
    }

    if (changes.port !== undefined) {
        setEnvKey('SERVER_PORT', String(changes.port));
        if (Array.isArray(service.ports)) {
            const oldP = changes.oldPort ? String(changes.oldPort) : '';
            const replaced = (service.ports as unknown[]).map(entry => {
                if (typeof entry === 'string') {
                    const match = /^(?:(\d+\.\d+\.\d+\.\d+):)?(\d+):(\d+)(\/\w+)?$/.exec(entry.trim());
                    if (match && (!oldP || match[2] === oldP || match[3] === oldP || match[3] === '25565' || match[3] === '19132')) {
                        const proto = match[4] ?? '';
                        const hostPrefix = match[1] ? `${match[1]}:` : '';
                        return `${hostPrefix}${changes.port}:${changes.port}${proto}`;
                    }
                    return entry;
                }
                if (entry && typeof entry === 'object') {
                    const obj = entry as { published?: number | string; target?: number | string };
                    if (!oldP || String(obj.published) === oldP || String(obj.target) === oldP || String(obj.target) === '25565') {
                        return { ...obj, published: changes.port, target: changes.port };
                    }
                }
                return entry;
            });
            service.ports = replaced;
        }
    }

    return YAML.stringify(doc);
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
    const details: string[] = [];
    const oldPort = Number(server.port) || 25565;

    const currentConfig = ((server.serverConfig ?? {}) as unknown as Record<string, unknown>);
    const nextType = changes.serverType ? (getServerType(changes.serverType)?.id ?? changes.serverType.toLowerCase()) : String(currentConfig.serverType ?? 'vanilla');
    const nextVersion = changes.version?.trim() || String(currentConfig.version ?? 'LATEST');
    const nextPort = changes.port ?? oldPort;

    const portChanged = changes.port !== undefined && nextPort !== oldPort;
    const runtimeChanged = portChanged
        || (changes.version !== undefined && nextVersion !== currentConfig.version)
        || (changes.serverType !== undefined && nextType !== currentConfig.serverType);

    const setUpdates: Record<string, unknown> = {};
    if (changes.serverType !== undefined) setUpdates['serverConfig.serverType'] = nextType;
    if (changes.version !== undefined) setUpdates['serverConfig.version'] = nextVersion;
    if (changes.port !== undefined) {
        setUpdates.port = nextPort;
        setUpdates['serverConfig.port'] = nextPort;
        setUpdates['serverConfig.serverProperties.server-port'] = String(nextPort);
    }

    if (Object.keys(setUpdates).length > 0) {
        await Server.updateOne({ _id: server._id }, { $set: setUpdates, $unset: { startGuard: '' } });
    }

    const refreshed = (await Server.findOne({ _id: server._id })) ?? server;
    const environmentId = options.environmentId ?? await portainer.getValidEnvironmentId(refreshed.environmentId ?? null);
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

    // Locate Portainer stack (`minecraft-<uniqueId>`, `<containerName>`, or `<serverName>`)
    const stack = (await portainer.getStackByName(`minecraft-${syncedRecord.uniqueId}`).catch(() => null))
        ?? (await portainer.getStackByName(containerName).catch(() => null))
        ?? (await portainer.getStackByName(syncedRecord.serverName).catch(() => null));

    let restarted = false;

    if (stack && !syncedRecord.imported) {
        const compose = createMinecraftServerFromRecord(syncedRecord, environmentId, syncedRecord.email).generateDockerComposeYaml();
        await portainer.updateStack(stack.Id, compose, environmentId, true);
        restarted = true;
        details.push('Updated server stack configuration.');
    } else if (stack) {
        const existingYaml = await portainer.getStackFileContent(stack.Id);
        const typeDef = getServerType(nextType);
        const nextImage = typeDef?.id === 'bedrock'
            ? 'itzg/minecraft-bedrock-server:latest'
            : `itzg/minecraft-server:${getImageTag(nextVersion)}`;
        const patchedYaml = updateComposeService(existingYaml, {
            type: changes.serverType ? nextType : undefined,
            version: changes.version ? nextVersion : undefined,
            port: portChanged ? nextPort : undefined,
            oldPort,
            image: changes.version ? nextImage : undefined,
        });
        await portainer.updateStack(stack.Id, patchedYaml, environmentId, Boolean(changes.version));
        restarted = true;
        details.push(`Updated Portainer stack "${stack.Name}".`);
    } else if (existingContainer && runtimeChanged) {
        const isBedrock = /bedrock/i.test(nextType);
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
