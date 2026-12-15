import axios from 'axios';
import type { IServer } from '@/lib/objects/Server';
import { getServerType, isFloatingVersion } from '@/lib/data/itzg';
import { getServerFolderPath } from '@/lib/server/serverPaths';
import serverStorage from '@/lib/server/storage';
import { getVersionsForType } from '@/lib/server/versionProviders';

export interface ResolvedServerVersion {
    /** Concrete display version (e.g. "26.3", "1.21.11"), falling back to configuredVersion only if unknown. */
    version: string;
    /** Stored configuration value (e.g. "LATEST", "SNAPSHOT", or a pinned version). */
    configuredVersion: string;
    resolvedFrom: 'fixed' | 'ping' | 'files' | 'platform' | 'configured';
}

const CONCRETE_VERSION_PATTERN = /\b(\d{1,2}\.\d{1,2}(?:\.\d{1,2})?(?:-(?:pre|rc)\d+)?|\d{2}w\d{2}[a-z])\b/i;

const versionCache = new Map<string, { at: number; result: ResolvedServerVersion }>();
const SNAPSHOT_TTL_MS = 60 * 60 * 1000;
let snapshotCache: { at: number; version: string | null } | null = null;

/** Extracts a concrete Minecraft release or snapshot version from a log line, filename, or ping string. */
export function extractMcVersionFromText(text: string | null | undefined): string | null {
    if (!text) return null;
    const trimmed = text.trim();
    if (!trimmed) return null;

    // Explicit "(MC: 26.3)" or "Minecraft 1.21.4" / "version 1.21.4" patterns win over loader build numbers
    const explicit = /(?:\(MC:\s*|Starting minecraft server version\s+|Loading Minecraft\s+|Minecraft\s+|version[=:\s]+)(\d{1,2}\.\d{1,2}(?:\.\d{1,2})?(?:-(?:pre|rc)\d+)?|\d{2}w\d{2}[a-z])/i.exec(trimmed);
    if (explicit) return explicit[1];

    const match = CONCRETE_VERSION_PATTERN.exec(trimmed);
    return match ? match[1] : null;
}

/**
 * Extracts the installed Minecraft version from a server's local files when offline/stopped.
 */
export function extractInstalledVersionFromArtifacts(artifacts: {
    versionHistoryJson?: string | null;
    latestLog?: string | null;
    versionDirNames?: string[];
    cacheFileNames?: string[];
    rootFileNames?: string[];
}): string | null {
    // 1. Paper / Purpur / Folia / Pufferfish version_history.json
    if (artifacts.versionHistoryJson) {
        try {
            const parsed = JSON.parse(artifacts.versionHistoryJson) as { currentVersion?: string };
            const fromHistory = extractMcVersionFromText(parsed?.currentVersion);
            if (fromHistory) return fromHistory;
        } catch {
            const fallback = extractMcVersionFromText(artifacts.versionHistoryJson);
            if (fallback) return fallback;
        }
    }

    // 2. logs/latest.log startup lines
    if (artifacts.latestLog) {
        for (const line of artifacts.latestLog.split(/\r?\n/).slice(0, 80)) {
            if (/Starting minecraft server version|This server is running .* \(MC:|Loading Minecraft/i.test(line)) {
                const found = extractMcVersionFromText(line);
                if (found) return found;
            }
        }
    }

    // 3. versions/<version> folder entries (Vanilla / Paper bundler)
    for (const dir of artifacts.versionDirNames ?? []) {
        const clean = dir.trim();
        if (/^(?:\d{1,2}\.\d{1,2}(?:\.\d{1,2})?(?:-(?:pre|rc)\d+)?|\d{2}w\d{2}[a-z])$/i.test(clean)) {
            return clean;
        }
    }

    // 4. cache/mojang_<version>.jar or patched_<version>.jar
    for (const name of artifacts.cacheFileNames ?? []) {
        const cacheMatch = /^(?:mojang|patched)_(\d{1,2}\.\d{1,2}(?:\.\d{1,2})?(?:-(?:pre|rc)\d+)?|\d{2}w\d{2}[a-z])\.jar$/i.exec(name.trim());
        if (cacheMatch) return cacheMatch[1];
    }

    // 5. Server jars in root directory (avoid matching arbitrary non-version digits)
    for (const name of artifacts.rootFileNames ?? []) {
        if (!/\.jar$/i.test(name)) continue;
        if (!/^(?:purpur|paper|folia|spigot|pufferfish|vanilla|minecraft_server|server|fabric-server|neoforge|forge)/i.test(name)) continue;
        const fromJar = extractMcVersionFromText(name);
        if (fromJar) return fromJar;
    }

    return null;
}

async function getLatestSnapshotVersion(): Promise<string | null> {
    if (snapshotCache && Date.now() - snapshotCache.at < SNAPSHOT_TTL_MS) {
        return snapshotCache.version;
    }
    try {
        const res = await axios.get<{ latest?: { snapshot?: string } }>(
            'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json',
            { timeout: 4000 }
        );
        const snap = res.data?.latest?.snapshot || null;
        snapshotCache = { at: Date.now(), version: snap };
        return snap;
    } catch {
        return snapshotCache?.version ?? null;
    }
}

async function readServerInstalledVersion(server: Pick<IServer, 'uniqueId' | 'email' | 'folderPath'>): Promise<string | null> {
    const folder = getServerFolderPath(server, server.email ?? '');
    if (!folder) return null;

    let versionHistoryJson: string | null = null;
    try {
        const vhPath = `${folder}/version_history.json`;
        if (await serverStorage.exists(vhPath)) {
            versionHistoryJson = (await serverStorage.getFileContents(vhPath)).toString('utf8');
        }
    } catch { /* try next source */ }

    const quick = extractInstalledVersionFromArtifacts({ versionHistoryJson });
    if (quick) return quick;

    let versionDirNames: string[] = [];
    let cacheFileNames: string[] = [];
    let rootFileNames: string[] = [];
    try {
        const rootEntries = await serverStorage.getDirectoryContents(folder);
        rootFileNames = rootEntries.map(e => e.basename);
        if (rootEntries.some(e => e.type === 'directory' && e.basename === 'versions')) {
            versionDirNames = (await serverStorage.getDirectoryContents(`${folder}/versions`)).map(e => e.basename);
        }
        if (rootEntries.some(e => e.type === 'directory' && e.basename === 'cache')) {
            cacheFileNames = (await serverStorage.getDirectoryContents(`${folder}/cache`)).map(e => e.basename);
        }
    } catch { /* ignore storage listing errors */ }

    const fromDirs = extractInstalledVersionFromArtifacts({ versionDirNames, cacheFileNames, rootFileNames });
    if (fromDirs) return fromDirs;

    let latestLog: string | null = null;
    try {
        const logPath = `${folder}/logs/latest.log`;
        if (await serverStorage.exists(logPath)) {
            latestLog = (await serverStorage.getFileContents(logPath)).toString('utf8').slice(0, 16384);
        }
    } catch { /* ignore */ }

    return extractInstalledVersionFromArtifacts({ latestLog });
}

/**
 * Resolves the real Minecraft version for display on dashboards when the server configuration uses
 * a floating value such as `LATEST` or `SNAPSHOT`, leaving the underlying config value untouched.
 */
export async function resolveServerDisplayVersion(
    server: Pick<IServer, 'uniqueId' | 'email' | 'folderPath' | 'serverConfig'>,
    options: { liveVersion?: string | null; forceRefresh?: boolean } = {}
): Promise<ResolvedServerVersion> {
    const config = (server.serverConfig ?? {}) as unknown as Record<string, unknown>;
    const serverType = String(config.serverType ?? 'vanilla');
    const configuredVersion = String(config.version ?? 'LATEST').trim() || 'LATEST';
    const typeDef = getServerType(serverType);

    if (!isFloatingVersion(configuredVersion) && !typeDef?.versionFromPack) {
        return {
            version: configuredVersion,
            configuredVersion,
            resolvedFrom: 'fixed',
        };
    }

    const pingExtracted = extractMcVersionFromText(options.liveVersion);
    if (pingExtracted) {
        const res: ResolvedServerVersion = {
            version: pingExtracted,
            configuredVersion,
            resolvedFrom: 'ping',
        };
        versionCache.set(server.uniqueId, { at: Date.now(), result: res });
        return res;
    }

    if (!options.forceRefresh) {
        const hit = versionCache.get(server.uniqueId);
        if (hit && Date.now() - hit.at < 60_000) {
            return hit.result;
        }
    }

    // Check installed server files (works even when the server is offline)
    const installed = await readServerInstalledVersion(server).catch(() => null);
    if (installed) {
        const res: ResolvedServerVersion = {
            version: installed,
            configuredVersion,
            resolvedFrom: 'files',
        };
        versionCache.set(server.uniqueId, { at: Date.now(), result: res });
        return res;
    }

    // Fall back to the platform / Mojang current latest version
    if (configuredVersion.toUpperCase() === 'SNAPSHOT') {
        const snap = await getLatestSnapshotVersion();
        if (snap) {
            const res: ResolvedServerVersion = { version: snap, configuredVersion, resolvedFrom: 'platform' };
            versionCache.set(server.uniqueId, { at: Date.now(), result: res });
            return res;
        }
    } else if (!typeDef?.versionFromPack) {
        try {
            const list = await getVersionsForType(serverType);
            if (list.versions.length > 0) {
                const res: ResolvedServerVersion = {
                    version: list.versions[0],
                    configuredVersion,
                    resolvedFrom: 'platform',
                };
                versionCache.set(server.uniqueId, { at: Date.now(), result: res });
                return res;
            }
        } catch { /* fall through */ }
    }

    return {
        version: configuredVersion,
        configuredVersion,
        resolvedFrom: 'configured',
    };
}
