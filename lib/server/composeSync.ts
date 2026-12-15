import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import dbConnect from '@/lib/db/dbConnect';
import Server, { type IServer, type ProxySettings } from '@/lib/objects/Server';
import portainer from '@/lib/server/portainer';
import { getContainerName } from '@/lib/server/containerNames';
import { getServerFolderPath } from '@/lib/server/serverPaths';
import { hostPathToAppPath } from '@/lib/server/importPaths';
import serverStorage from '@/lib/server/storage';
import { parseMemoryMB } from '@/lib/server/resourceMonitor';
import { getImageTag, getServerType, OPTIONS, resolveUserEnvironment } from '@/lib/data/itzg';
import type { OptionDefinition, OptionValue, OptionValues } from '@/lib/data/itzg/types';

export interface ComposeSnapshot {
    serviceKey: string;
    image?: string;
    containerName?: string;
    environment: Record<string, string>;
    envStyle: 'array' | 'map';
    ports: Array<{ hostPort: number; containerPort: number; protocol: 'tcp' | 'udp' }>;
    hostPort?: number;
    rconPort?: number;
    memoryMB?: number;
    memoryRaw?: string;
    cpus?: number;
    cpuset?: string;
    customProperties: Record<string, string>;
    labels: Record<string, string>;
}

export interface LocatedComposeSource {
    kind: 'portainer' | 'storage' | 'fs';
    stackId?: number;
    stackName?: string;
    filePath?: string;
    yaml: string;
    environmentId: number;
}

export interface ComposeSyncOutcome {
    found: boolean;
    sourceKind?: 'portainer' | 'storage' | 'fs';
    updatedFields: string[];
    missingInCompose: string[];
    recreatedInCompose: boolean;
}

const COMPOSE_FILE_CANDIDATES = [
    'docker-compose.yml',
    'docker-compose.yaml',
    'compose.yml',
    'compose.yaml',
];

const syncCache = new Map<string, { at: number; outcome: ComposeSyncOutcome }>();

export function invalidateComposeSyncCache(uniqueId?: string): void {
    if (uniqueId) syncCache.delete(uniqueId);
    else syncCache.clear();
}

function parsePropertiesLines(text: string): Record<string, string> {
    const props: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq > 0) props[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
    return props;
}

function parseEnvironmentBlock(rawEnv: unknown): { env: Record<string, string>; style: 'array' | 'map' } {
    const env: Record<string, string> = {};
    if (Array.isArray(rawEnv)) {
        for (const item of rawEnv) {
            if (typeof item !== 'string') continue;
            const eq = item.indexOf('=');
            if (eq > 0) {
                env[item.slice(0, eq).trim()] = item.slice(eq + 1);
            }
        }
        return { env, style: 'array' };
    }
    if (rawEnv && typeof rawEnv === 'object') {
        for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
            if (v === null || v === undefined) continue;
            env[k.trim()] = typeof v === 'string' ? v : String(v);
        }
        return { env, style: 'map' };
    }
    return { env, style: 'array' };
}

function parsePortEntries(rawPorts: unknown): Array<{ hostPort: number; containerPort: number; protocol: 'tcp' | 'udp' }> {
    const parsed: Array<{ hostPort: number; containerPort: number; protocol: 'tcp' | 'udp' }> = [];
    if (!Array.isArray(rawPorts)) return parsed;
    for (const entry of rawPorts) {
        if (typeof entry === 'string') {
            const match = /^(?:(?:\d+\.\d+\.\d+\.\d+|\[[^\]]+\]):)?(\d+):(\d+)(?:\/(tcp|udp))?$/i.exec(entry.trim());
            if (!match) continue;
            const hostPort = Number(match[1]);
            const containerPort = Number(match[2]);
            const protocol = match[3]?.toLowerCase() === 'udp' ? 'udp' : 'tcp';
            if (Number.isInteger(hostPort) && Number.isInteger(containerPort)) {
                parsed.push({ hostPort, containerPort, protocol });
            }
        } else if (entry && typeof entry === 'object') {
            const obj = entry as { published?: number | string; target?: number | string; protocol?: string };
            const hostPort = Number(obj.published);
            const containerPort = Number(obj.target);
            if (Number.isInteger(hostPort) && Number.isInteger(containerPort) && hostPort > 0) {
                const protocol = String(obj.protocol ?? '').toLowerCase() === 'udp' ? 'udp' : 'tcp';
                parsed.push({ hostPort, containerPort, protocol });
            }
        }
    }
    return parsed;
}

function pickComposeServiceKey(
    services: Record<string, Record<string, unknown>>,
    hints?: { containerName?: string; serviceName?: string; folderPath?: string }
): string | null {
    const keys = Object.keys(services);
    if (keys.length === 0) return null;
    if (hints?.containerName) {
        for (const key of keys) {
            if (services[key]?.container_name === hints.containerName) return key;
        }
    }
    if (hints?.serviceName && services[hints.serviceName]) return hints.serviceName;
    if (services.minecraft) return 'minecraft';
    if (keys.length === 1) return keys[0];
    if (hints?.containerName) {
        const lower = hints.containerName.toLowerCase();
        const byKey = keys.find(k => k.toLowerCase() === lower);
        if (byKey) return byKey;
    }
    return keys[0];
}

/**
 * Parses the relevant service from a Docker Compose YAML document into a structured snapshot.
 */
export function parseComposeServiceSnapshot(
    composeYaml: string,
    hints?: { containerName?: string; serviceName?: string; isBedrock?: boolean }
): ComposeSnapshot | null {
    if (!composeYaml || !composeYaml.trim()) return null;
    let doc: { services?: Record<string, Record<string, unknown>> } | null = null;
    try {
        doc = YAML.parse(composeYaml) as { services?: Record<string, Record<string, unknown>> } | null;
    } catch {
        return null;
    }
    if (!doc?.services || typeof doc.services !== 'object') return null;

    const serviceKey = pickComposeServiceKey(doc.services, hints);
    if (!serviceKey) return null;
    const svc = doc.services[serviceKey];
    if (!svc || typeof svc !== 'object') return null;

    const { env, style } = parseEnvironmentBlock(svc.environment);
    const ports = parsePortEntries(svc.ports);

    const internalGamePort = Number(env.SERVER_PORT) || (hints?.isBedrock ? 19132 : 25565);
    const rconInternalPort = Number(env.RCON_PORT) || 25575;
    const gameMapping = ports.find(p => p.containerPort === internalGamePort)
        ?? ports.find(p => p.containerPort === 25565 || p.containerPort === 19132)
        ?? ports.find(p => p.containerPort !== rconInternalPort);
    const rconMapping = ports.find(p => p.containerPort === rconInternalPort);

    const envPort = Number(env.SERVER_PORT);
    const hostPort = gameMapping?.hostPort
        ?? (Number.isInteger(envPort) && envPort >= 1024 && envPort <= 65535 ? envPort : undefined);
    const envRcon = Number(env.RCON_PORT);
    const rconPort = rconMapping?.hostPort
        ?? (Number.isInteger(envRcon) && envRcon >= 1024 && envRcon <= 65535 ? envRcon : undefined);

    const deployLimits = (svc.deploy as { resources?: { limits?: { memory?: unknown; cpus?: unknown } } } | undefined)?.resources?.limits;
    const memoryCandidates = [
        env.MEMORY,
        env.MAX_MEMORY,
        env.INIT_MEMORY,
        env.VELOCITY_MEMORY,
        svc.mem_limit,
        deployLimits?.memory,
    ];
    let memoryMB: number | undefined;
    let memoryRaw: string | undefined;
    for (const candidate of memoryCandidates) {
        if (candidate === undefined || candidate === null || candidate === '') continue;
        const parsed = parseMemoryMB(candidate);
        if (parsed > 0) {
            memoryMB = parsed;
            memoryRaw = String(candidate);
            break;
        }
    }

    const cpusRaw = deployLimits?.cpus ?? svc.cpus;
    const cpus = cpusRaw !== undefined && Number.isFinite(Number(cpusRaw)) ? Number(cpusRaw) : undefined;
    const cpuset = typeof svc.cpuset === 'string' && svc.cpuset.trim() ? svc.cpuset.trim() : undefined;

    const labels: Record<string, string> = {};
    if (svc.labels && typeof svc.labels === 'object' && !Array.isArray(svc.labels)) {
        for (const [k, v] of Object.entries(svc.labels as Record<string, unknown>)) {
            if (v !== undefined && v !== null) labels[k] = String(v);
        }
    } else if (Array.isArray(svc.labels)) {
        for (const entry of svc.labels) {
            if (typeof entry !== 'string') continue;
            const eq = entry.indexOf('=');
            if (eq > 0) labels[entry.slice(0, eq)] = entry.slice(eq + 1);
        }
    }

    const customProperties = env.CUSTOM_SERVER_PROPERTIES
        ? parsePropertiesLines(env.CUSTOM_SERVER_PROPERTIES)
        : {};

    return {
        serviceKey,
        image: typeof svc.image === 'string' ? svc.image : undefined,
        containerName: typeof svc.container_name === 'string' ? svc.container_name : undefined,
        environment: env,
        envStyle: style,
        ports,
        hostPort,
        rconPort,
        memoryMB,
        memoryRaw,
        cpus,
        cpuset,
        customProperties,
        labels,
    };
}

function coerceOptionFromString(option: OptionDefinition, raw: string): OptionValue {
    if (option.kind === 'boolean') return raw.trim().toLowerCase() === 'true';
    if (option.kind === 'number') {
        const num = Number(raw);
        return Number.isFinite(num) ? num : raw;
    }
    return raw;
}

/**
 * Pure computation: builds Mongo `$set` updates so website state matches everything defined in the
 * Docker Compose snapshot, while preserving website values for any properties missing from Compose
 * and reporting those missing keys so callers can recreate them in Compose.
 */
export function computeWebsiteUpdatesFromCompose(
    server: Pick<IServer, 'uniqueId' | 'port' | 'rconPort' | 'serverName' | 'kind' | 'proxy' | 'serverConfig'>,
    snapshot: ComposeSnapshot
): {
    serverSet: Record<string, unknown>;
    nextServerConfig: Record<string, unknown>;
    updatedFields: string[];
    missingInCompose: string[];
    newPort?: number;
} {
    const updatedFields: string[] = [];
    const missingInCompose: string[] = [];
    const env = snapshot.environment;

    if (server.kind === 'proxy') {
        const currentProxy = { ...((server.proxy ?? {}) as ProxySettings) };
        const serverSet: Record<string, unknown> = {};
        if (snapshot.image && snapshot.image !== currentProxy.image) {
            currentProxy.image = snapshot.image;
            serverSet['proxy.image'] = snapshot.image;
            updatedFields.push('proxy.image');
        }
        if (snapshot.memoryRaw && snapshot.memoryRaw !== currentProxy.memory) {
            currentProxy.memory = snapshot.memoryRaw;
            serverSet['proxy.memory'] = snapshot.memoryRaw;
            updatedFields.push('proxy.memory');
        } else if (!snapshot.memoryRaw && currentProxy.memory) {
            missingInCompose.push('MEMORY');
        }
        let newPort: number | undefined;
        if (snapshot.hostPort && snapshot.hostPort !== server.port && snapshot.hostPort >= 1024 && snapshot.hostPort <= 65535) {
            newPort = snapshot.hostPort;
            updatedFields.push('port');
        }
        return {
            serverSet,
            nextServerConfig: { ...((server.serverConfig ?? {}) as Record<string, unknown>) },
            updatedFields,
            missingInCompose,
            newPort,
        };
    }

    const nextConfig: Record<string, unknown> = { ...((server.serverConfig ?? {}) as Record<string, unknown>) };
    const nextItzgEnv: OptionValues = { ...((nextConfig.itzgEnv as OptionValues) ?? {}) };
    const nextProps: Record<string, string> = {};
    for (const [k, v] of Object.entries((nextConfig.serverProperties as Record<string, unknown>) ?? {})) {
        if (v !== undefined && v !== null) nextProps[k] = String(v);
    }

    const serverSet: Record<string, unknown> = {};

    // TYPE -> serverType
    if (env.TYPE !== undefined && env.TYPE.trim() !== '') {
        const normalizedType = getServerType(env.TYPE)?.id ?? env.TYPE.trim().toLowerCase();
        if (normalizedType !== String(nextConfig.serverType ?? '').toLowerCase()) {
            nextConfig.serverType = normalizedType;
            updatedFields.push('serverType');
        }
    } else if (nextConfig.serverType) {
        missingInCompose.push('TYPE');
    }

    // VERSION -> version
    const serverTypeDef = getServerType(String(nextConfig.serverType ?? 'vanilla'));
    if (!serverTypeDef?.versionFromPack) {
        if (env.VERSION !== undefined && env.VERSION.trim() !== '') {
            const v = env.VERSION.trim();
            if (v !== String(nextConfig.version ?? '')) {
                nextConfig.version = v;
                updatedFields.push('version');
            }
        } else if (nextConfig.version) {
            missingInCompose.push('VERSION');
        }
    }

    // Memory -> serverMemory
    if (snapshot.memoryMB && snapshot.memoryMB > 0) {
        if (snapshot.memoryMB !== Number(nextConfig.serverMemory) || nextConfig.memoryMode !== 'manual') {
            nextConfig.serverMemory = snapshot.memoryMB;
            nextConfig.memoryMode = 'manual';
            updatedFields.push('serverMemory');
        }
    } else if (Number(nextConfig.serverMemory) > 0) {
        missingInCompose.push('MEMORY');
    }

    // Port -> server.port & serverConfig.port
    let newPort: number | undefined;
    if (snapshot.hostPort !== undefined) {
        if (snapshot.hostPort !== server.port) {
            newPort = snapshot.hostPort;
            nextConfig.port = snapshot.hostPort;
            nextProps['server-port'] = String(snapshot.hostPort);
            updatedFields.push('port');
        }
    } else if (server.port) {
        missingInCompose.push('ports');
    }

    // RCON settings
    if (env.ENABLE_RCON !== undefined) {
        const enabled = env.ENABLE_RCON.trim().toLowerCase() === 'true';
        if (enabled !== Boolean(nextConfig.rconEnabled)) {
            nextConfig.rconEnabled = enabled;
            updatedFields.push('rconEnabled');
        }
    } else if (nextConfig.rconEnabled !== undefined) {
        missingInCompose.push('ENABLE_RCON');
    }

    if (snapshot.rconPort !== undefined && snapshot.rconPort !== server.rconPort) {
        serverSet.rconPort = snapshot.rconPort;
        updatedFields.push('rconPort');
    }

    if (env.RCON_PASSWORD !== undefined && env.RCON_PASSWORD !== String(nextConfig.rconPassword ?? '')) {
        nextConfig.rconPassword = env.RCON_PASSWORD;
        updatedFields.push('rconPassword');
    }

    // Sync all known itzg options: Compose wins if present; otherwise website retains its setting & queues recreation
    for (const option of OPTIONS) {
        if (option.env in env) {
            const coerced = coerceOptionFromString(option, env[option.env]);
            if (option.formField) {
                const storedVal = typeof coerced === 'string' && option.formLowercase ? coerced.toLowerCase() : coerced;
                if (nextConfig[option.formField] !== storedVal) {
                    nextConfig[option.formField] = storedVal;
                    updatedFields.push(option.env);
                }
                if (option.env in nextItzgEnv && nextItzgEnv[option.env] !== coerced) {
                    nextItzgEnv[option.env] = coerced;
                }
            } else if (nextItzgEnv[option.env] !== coerced) {
                nextItzgEnv[option.env] = coerced;
                updatedFields.push(option.env);
            }
            if (option.property && option.property in nextProps && nextProps[option.property] !== String(coerced)) {
                nextProps[option.property] = String(coerced);
            }
        } else {
            // Check if the website has an explicit non-undefined configured setting for this option
            const hasOverride = option.env in nextItzgEnv && nextItzgEnv[option.env] !== undefined && nextItzgEnv[option.env] !== '';
            const hasFormValue = option.formField
                ? nextConfig[option.formField] !== undefined && nextConfig[option.formField] !== ''
                : false;
            const hasPropValue = option.property
                ? nextProps[option.property] !== undefined && nextProps[option.property] !== ''
                : false;
            if (hasOverride || hasFormValue || hasPropValue) {
                missingInCompose.push(option.env);
            }
        }
    }

    // Sync CUSTOM_SERVER_PROPERTIES keys that exist in Compose
    for (const [propKey, propVal] of Object.entries(snapshot.customProperties)) {
        if (nextProps[propKey] !== propVal) {
            nextProps[propKey] = propVal;
            updatedFields.push(`serverProperties.${propKey}`);
        }
    }

    // Website serverProperties entries that have no env mapping in Compose and weren't in CUSTOM_SERVER_PROPERTIES
    for (const [propKey, propVal] of Object.entries(nextProps)) {
        if (propVal === '' || ['server-port', 'server-ip', 'enable-rcon', 'rcon.port', 'rcon.password', 'query.port'].includes(propKey)) continue;
        const opt = OPTIONS.find(o => o.property === propKey);
        if (opt) continue; // Already accounted for in OPTIONS loop above
        if (!(propKey in snapshot.customProperties) && !missingInCompose.includes('CUSTOM_SERVER_PROPERTIES')) {
            missingInCompose.push('CUSTOM_SERVER_PROPERTIES');
        }
    }

    nextConfig.itzgEnv = nextItzgEnv;
    nextConfig.serverProperties = nextProps;

    return {
        serverSet,
        nextServerConfig: nextConfig,
        updatedFields,
        missingInCompose: [...new Set(missingInCompose)],
        newPort,
    };
}

/**
 * Produces updated Docker Compose YAML starting from `existingYaml`, preserving comments, structure,
 * volumes, CPU/resource settings, custom env vars, and existing values where Compose is source of truth.
 *
 * - `mode: 'recreate-missing'`: NEVER overwrites properties already set in `existingYaml`; ONLY adds
 *   missing properties from `websiteEnv` / `websitePort` (and optional `image`).
 * - `mode: 'apply-explicit'`: Preserves untouched Compose sections & custom env vars while applying keys
 *   in `explicitEnvKeys` (and `explicitPort` / `explicitImage`), plus recreating any missing website settings.
 */
export function mergeWebsiteIntoComposeYaml(
    existingYaml: string,
    options: {
        containerName?: string;
        serviceName?: string;
        websiteEnv: Record<string, string>;
        websitePort?: number;
        websiteImage?: string;
        mode: 'recreate-missing' | 'apply-explicit';
        explicitEnvKeys?: Set<string>;
        removedEnvKeys?: Set<string>;
        explicitPort?: { oldPort?: number; newPort: number; isBedrock?: boolean };
        explicitImage?: string;
    }
): { yaml: string; changed: boolean } {
    const doc = YAML.parseDocument(existingYaml);
    const servicesNode = doc.get('services', true);
    if (!YAML.isMap(servicesNode) || servicesNode.items.length === 0) {
        throw new Error('Docker Compose file does not contain any services.');
    }

    const serviceNames = servicesNode.items.map(pair => String((pair.key as { value?: unknown })?.value ?? pair.key));
    let targetName = serviceNames[0];
    for (const name of serviceNames) {
        const candidate = servicesNode.get(name, true);
        if (YAML.isMap(candidate) && options.containerName && candidate.get('container_name') === options.containerName) {
            targetName = name;
            break;
        }
        if (options.serviceName && name === options.serviceName) {
            targetName = name;
            break;
        }
        if (name === 'minecraft') {
            targetName = name;
        }
    }

    const svc = servicesNode.get(targetName, true);
    if (!YAML.isMap(svc)) {
        throw new Error(`Service "${targetName}" in Compose file is not a YAML mapping.`);
    }

    let changed = false;

    // Image update (only when missing in Compose or explicitly requested)
    const curImg = svc.get('image');
    const desiredImage = options.explicitImage ?? (!curImg ? options.websiteImage : undefined);
    if (desiredImage && curImg !== desiredImage) {
        svc.set('image', desiredImage);
        changed = true;
    }

    // Ports: only recreate if missing, or rewrite matching game port if explicitly changed
    const existingPorts = svc.get('ports', true);
    if (!existingPorts && options.websitePort) {
        const containerPort = options.explicitPort?.isBedrock ? 19132 : 25565;
        svc.set('ports', [`${options.websitePort}:${containerPort}`]);
        changed = true;
    } else if (options.explicitPort && YAML.isSeq(existingPorts)) {
        const { oldPort, newPort, isBedrock } = options.explicitPort;
        const oldStr = oldPort ? String(oldPort) : '';
        const defaultTarget = isBedrock ? '19132' : '25565';
        const items = existingPorts.toJSON() as unknown[];
        let updatedPortSeq = false;
        const nextItems = items.map(entry => {
            if (typeof entry === 'string') {
                const match = /^(?:(\d+\.\d+\.\d+\.\d+):)?(\d+):(\d+)(\/\w+)?$/.exec(entry.trim());
                if (match && ((!oldStr && match[3] === defaultTarget) || match[2] === oldStr || match[3] === defaultTarget)) {
                    const hostPrefix = match[1] ? `${match[1]}:` : '';
                    const proto = match[4] ?? '';
                    const nextEntry = `${hostPrefix}${newPort}:${defaultTarget}${proto}`;
                    if (nextEntry !== entry) updatedPortSeq = true;
                    return nextEntry;
                }
                return entry;
            }
            if (entry && typeof entry === 'object') {
                const obj = entry as { published?: number | string; target?: number | string };
                if (String(obj.published) === oldStr || String(obj.target) === defaultTarget) {
                    if (Number(obj.published) !== newPort) updatedPortSeq = true;
                    return { ...obj, published: newPort };
                }
            }
            return entry;
        });
        if (updatedPortSeq) {
            svc.set('ports', nextItems);
            changed = true;
        }
    }

    // Environment merge
    const rawEnvNode = svc.get('environment', true);
    const { env: currentEnv, style } = parseEnvironmentBlock(rawEnvNode ? rawEnvNode.toJSON() : undefined);
    const nextEnv: Record<string, string> = { ...currentEnv };

    const hasComposeMemory = 'MEMORY' in currentEnv || 'MAX_MEMORY' in currentEnv || 'INIT_MEMORY' in currentEnv
        || Boolean(svc.get('mem_limit', true))
        || Boolean(svc.getIn(['deploy', 'resources', 'limits', 'memory'], true));

    for (const [k, v] of Object.entries(options.websiteEnv)) {
        const existsInCompose = k in currentEnv || (k === 'MEMORY' && hasComposeMemory);
        if (k === 'CUSTOM_SERVER_PROPERTIES') {
            const composeProps = currentEnv.CUSTOM_SERVER_PROPERTIES
                ? parsePropertiesLines(currentEnv.CUSTOM_SERVER_PROPERTIES)
                : {};
            const siteProps = parsePropertiesLines(v);
            const mergedProps = { ...siteProps, ...composeProps };
            if (options.mode === 'apply-explicit' && options.explicitEnvKeys?.has('CUSTOM_SERVER_PROPERTIES')) {
                Object.assign(mergedProps, siteProps);
            }
            const nextPropText = Object.entries(mergedProps).map(([pk, pv]) => `${pk}=${pv}`).join('\n');
            if (nextPropText && nextPropText !== (currentEnv.CUSTOM_SERVER_PROPERTIES ?? '')) {
                nextEnv.CUSTOM_SERVER_PROPERTIES = nextPropText;
                changed = true;
            }
            continue;
        }

        if (!existsInCompose) {
            // Property missing in Compose -> Website is source of truth and recreates it
            nextEnv[k] = v;
            changed = true;
        } else if (options.mode === 'apply-explicit' && options.explicitEnvKeys?.has(k) && currentEnv[k] !== v) {
            // Explicit user update on website updates that setting
            nextEnv[k] = v;
            changed = true;
        }
    }

    if (options.mode === 'apply-explicit' && options.removedEnvKeys) {
        for (const rem of options.removedEnvKeys) {
            if (rem in nextEnv && options.explicitEnvKeys?.has(rem)) {
                delete nextEnv[rem];
                changed = true;
            }
        }
    }

    if (changed) {
        if (style === 'map' || (rawEnvNode && YAML.isMap(rawEnvNode))) {
            svc.set('environment', nextEnv);
        } else {
            svc.set('environment', Object.entries(nextEnv).map(([k, v]) => `${k}=${v}`));
        }
    }

    return {
        yaml: doc.toString({ lineWidth: 0 }),
        changed,
    };
}

async function readStorageOrFsFile(filePath: string): Promise<{ kind: 'storage' | 'fs'; yaml: string } | null> {
    try {
        if (await serverStorage.exists(filePath)) {
            return { kind: 'storage', yaml: (await serverStorage.getFileContents(filePath)).toString('utf8') };
        }
    } catch {
        // try fs directly
    }
    try {
        const content = await fs.readFile(filePath, 'utf8');
        return { kind: 'fs', yaml: content };
    } catch {
        return null;
    }
}

async function writeStorageOrFsFile(kind: 'storage' | 'fs', filePath: string, content: string): Promise<void> {
    if (kind === 'storage') {
        await serverStorage.uploadFile(filePath, Buffer.from(content, 'utf8'), true);
    } else {
        await fs.writeFile(filePath, content, 'utf8');
    }
}

/**
 * Finds the Docker Compose source backing `server` (Portainer stack or on-disk/storage compose file).
 */
export async function locateServerCompose(
    server: IServer,
    environmentIdOverride?: number
): Promise<LocatedComposeSource | null> {
    const environmentId = environmentIdOverride ?? await portainer.getValidEnvironmentId(server.environmentId ?? null).catch(() => null);
    if (environmentId === null) return null;

    const containerName = getContainerName(server);
    const container = await portainer.getContainerByIdentifier(containerName, environmentId).catch(() => null);
    const composeProjectLabel = container?.Labels?.['com.docker.compose.project'];
    const configFilesLabel = container?.Labels?.['com.docker.compose.project.config_files'];

    // 1. If the running container points to an external compose file outside Portainer's /data/compose store
    if (configFilesLabel && !configFilesLabel.startsWith('/data/compose/')) {
        for (const rawHostFile of configFilesLabel.split(/[,:](?=\/)/)) {
            const candidateAppPath = hostPathToAppPath(rawHostFile.trim()) ?? rawHostFile.trim();
            const loaded = await readStorageOrFsFile(candidateAppPath);
            if (loaded) {
                return { kind: loaded.kind, filePath: candidateAppPath, yaml: loaded.yaml, environmentId };
            }
        }
    }

    // 2. Portainer Stack (canonical compose file managed by Portainer)
    const stackNames = [
        composeProjectLabel,
        server.kind === 'proxy' ? (server.proxy as ProxySettings | undefined)?.stackName : undefined,
        `minecraft-${server.uniqueId}`,
        containerName,
        server.serverName,
    ].filter((v): v is string => Boolean(v && v.trim()));

    for (const candidateName of [...new Set(stackNames)]) {
        const stack = await portainer.getStackByName(candidateName).catch(() => null);
        if (stack) {
            const yaml = await portainer.getStackFileContent(stack.Id).catch(() => '');
            if (yaml && yaml.trim()) {
                return { kind: 'portainer', stackId: stack.Id, stackName: stack.Name, yaml, environmentId };
            }
        }
    }

    // 3. Storage compose file inside server's share directory
    const folder = server.kind === 'proxy'
        ? (server.proxy?.configPath ? path.posix.dirname(server.proxy.configPath) : '')
        : getServerFolderPath(server, server.email ?? '');
    if (folder) {
        const candidates = [
            ...COMPOSE_FILE_CANDIDATES,
            `docker-compose-${server.uniqueId}.yml`,
            `docker-compose-${server.uniqueId}.yaml`,
        ];
        for (const filename of candidates) {
            const fullPath = path.posix.join(folder, filename);
            const loaded = await readStorageOrFsFile(fullPath);
            if (loaded) {
                return { kind: loaded.kind, filePath: fullPath, yaml: loaded.yaml, environmentId };
            }
        }
    }

    return null;
}

/**
 * Syncs website database state FROM the server's Docker Compose file so Docker Compose is always
 * the source of truth for every property it defines. Properties missing from Compose remain intact on
 * the website, and if the compose source is a local/storage file (or `recreateMissing` is passed), missing
 * settings are recreated cleanly in Compose without altering existing Compose properties.
 */
export async function syncServerFromCompose(
    server: IServer,
    options: { environmentId?: number; force?: boolean; recreateMissing?: boolean } = {}
): Promise<ComposeSyncOutcome> {
    const cacheKey = server.uniqueId;
    if (!options.force && !options.recreateMissing) {
        const hit = syncCache.get(cacheKey);
        if (hit && Date.now() - hit.at < 10_000) {
            return hit.outcome;
        }
    }

    await dbConnect();
    const located = await locateServerCompose(server, options.environmentId);
    if (!located) {
        const outcome: ComposeSyncOutcome = {
            found: false,
            updatedFields: [],
            missingInCompose: [],
            recreatedInCompose: false,
        };
        syncCache.set(cacheKey, { at: Date.now(), outcome });
        return outcome;
    }

    const snapshot = parseComposeServiceSnapshot(located.yaml, {
        containerName: getContainerName(server),
        isBedrock: /bedrock/i.test(String(server.serverConfig?.serverType ?? '')),
    });
    if (!snapshot) {
        const outcome: ComposeSyncOutcome = {
            found: true,
            sourceKind: located.kind,
            updatedFields: [],
            missingInCompose: [],
            recreatedInCompose: false,
        };
        syncCache.set(cacheKey, { at: Date.now(), outcome });
        return outcome;
    }

    const diff = computeWebsiteUpdatesFromCompose(server, snapshot);
    const $set: Record<string, unknown> = { ...diff.serverSet };

    if (server.kind !== 'proxy' && diff.updatedFields.length > 0) {
        $set.serverConfig = diff.nextServerConfig;
    }

    if (diff.newPort !== undefined) {
        const conflict = await Server.findOne({ uniqueId: { $ne: server.uniqueId }, port: diff.newPort }).lean();
        if (!conflict) {
            $set.port = diff.newPort;
            if (server.kind !== 'proxy') {
                (diff.nextServerConfig as Record<string, unknown>).port = diff.newPort;
                $set.serverConfig = diff.nextServerConfig;
            }
        }
    }

    if (Object.keys($set).length > 0) {
        await Server.updateOne({ _id: server._id }, { $set });
    }

    let recreatedInCompose = false;
    const latestRecord = (await Server.findOne({ _id: server._id })) ?? server;

    // Recreate missing website properties back into Compose when requested or when backed by a storage file
    // (storage file writes don't bounce running containers; Portainer updateStack only runs when explicitly requested).
    if (
        diff.missingInCompose.length > 0
        && latestRecord.kind !== 'proxy'
        && (options.recreateMissing || (located.kind !== 'portainer' && Boolean(located.filePath)))
    ) {
        const websiteEnv = await buildDesiredWebsiteEnv(latestRecord, located.environmentId);
        const merged = mergeWebsiteIntoComposeYaml(located.yaml, {
            containerName: getContainerName(latestRecord),
            serviceName: snapshot.serviceKey,
            websiteEnv,
            websitePort: latestRecord.port,
            mode: 'recreate-missing',
        });
        if (merged.changed) {
            if (located.kind === 'portainer' && located.stackId) {
                await portainer.updateStack(located.stackId, merged.yaml, located.environmentId, false);
                recreatedInCompose = true;
            } else if (located.filePath && (located.kind === 'storage' || located.kind === 'fs')) {
                await writeStorageOrFsFile(located.kind, located.filePath, merged.yaml);
                recreatedInCompose = true;
            }
        }
    }

    const outcome: ComposeSyncOutcome = {
        found: true,
        sourceKind: located.kind,
        updatedFields: diff.updatedFields,
        missingInCompose: recreatedInCompose ? [] : diff.missingInCompose,
        recreatedInCompose,
    };
    syncCache.set(cacheKey, { at: Date.now(), outcome });
    return outcome;
}

/**
 * Builds the full desired Docker Compose environment map from the website Server record without
 * mutating any external state.
 */
export async function buildDesiredWebsiteEnv(
    server: IServer,
    environmentId: number
): Promise<Record<string, string>> {
    const config = (server.serverConfig ?? {}) as unknown as Record<string, unknown>;
    const type = String(config.serverType ?? 'vanilla');
    const def = getServerType(type);
    const version = String(config.version ?? 'LATEST');
    const memoryMb = Number(config.serverMemory);
    const memory = memoryMb > 0 ? `${memoryMb}M` : '2G';

    const env: Record<string, string> = {
        EULA: 'TRUE',
        TYPE: (def?.type ?? type.toUpperCase()),
        MEMORY: memory,
        ENABLE_RCON: config.rconEnabled === false ? 'false' : 'true',
        RCON_PORT: String(server.rconPort || 25575),
        ...resolveUserEnvironment({
            type: def?.id ?? type,
            version,
            overrides: (config.itzgEnv as OptionValues) ?? {},
            serverProperties: (config.serverProperties as Record<string, OptionValue>) ?? {},
        }),
    };

    if (!def?.versionFromPack) {
        env.VERSION = version;
    }
    if (typeof config.rconPassword === 'string' && config.rconPassword) {
        env.RCON_PASSWORD = config.rconPassword;
    }
    if (server.network?.forwarding && server.network.forwarding !== 'none') {
        env.ONLINE_MODE = 'FALSE';
        env.PREVENT_PROXY_CONNECTIONS = 'FALSE';
        env.ENFORCE_SECURE_PROFILE = 'FALSE';
    }

    // Preserve dynamic container name / environment signature
    void environmentId;
    return env;
}

/**
 * Updates a server's Portainer stack (or storage compose file) by merging into its existing
 * Docker Compose YAML instead of regenerating from scratch, preserving manual edits while recreating
 * any missing website settings.
 */
export async function applyMergedComposeToServer(
    server: IServer,
    environmentId: number,
    options: {
        mode: 'recreate-missing' | 'apply-explicit';
        explicitEnvKeys?: Set<string>;
        removedEnvKeys?: Set<string>;
        explicitPort?: { oldPort?: number; newPort: number; isBedrock?: boolean };
        explicitImage?: string;
        pullImage?: boolean;
        fallbackGenerateYaml?: () => Promise<string>;
    }
): Promise<{ applied: boolean; sourceKind?: 'portainer' | 'storage' | 'fs' }> {
    const located = await locateServerCompose(server, environmentId);
    const containerName = getContainerName(server);
    const config = (server.serverConfig ?? {}) as unknown as Record<string, unknown>;
    const def = getServerType(String(config.serverType ?? 'vanilla'));
    const version = String(config.version ?? 'LATEST');
    const defaultImage = def?.id === 'bedrock'
        ? 'itzg/minecraft-bedrock-server:latest'
        : `itzg/minecraft-server:${def?.versionFromPack ? 'latest' : getImageTag(version)}`;

    if (!located) {
        if (!options.fallbackGenerateYaml) return { applied: false };
        const stack = await portainer.getStackByName(`minecraft-${server.uniqueId}`).catch(() => null);
        if (!stack) return { applied: false };
        const generated = await options.fallbackGenerateYaml();
        await portainer.updateStack(stack.Id, generated, environmentId, Boolean(options.pullImage));
        invalidateComposeSyncCache(server.uniqueId);
        return { applied: true, sourceKind: 'portainer' };
    }

    const websiteEnv = await buildDesiredWebsiteEnv(server, environmentId);
    const merged = mergeWebsiteIntoComposeYaml(located.yaml, {
        containerName,
        websiteEnv,
        websitePort: server.port,
        websiteImage: defaultImage,
        mode: options.mode,
        explicitEnvKeys: options.explicitEnvKeys,
        removedEnvKeys: options.removedEnvKeys,
        explicitPort: options.explicitPort,
        explicitImage: options.explicitImage,
    });

    if (located.kind === 'portainer' && located.stackId) {
        if (merged.changed || options.pullImage) {
            await portainer.updateStack(located.stackId, merged.yaml, environmentId, Boolean(options.pullImage));
        }
        invalidateComposeSyncCache(server.uniqueId);
        return { applied: true, sourceKind: 'portainer' };
    }

    if (located.filePath && (located.kind === 'storage' || located.kind === 'fs')) {
        if (merged.changed) {
            await writeStorageOrFsFile(located.kind, located.filePath, merged.yaml);
        }
        invalidateComposeSyncCache(server.uniqueId);
        return { applied: true, sourceKind: located.kind };
    }

    return { applied: false };
}
