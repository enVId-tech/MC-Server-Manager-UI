import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { stripConsoleColors } from '@/lib/console/colors';
import { isSingleLineCommand, shellQuote } from '@/lib/server/shell';
import { consoleInputScript, getBlockServerSwitching } from '@/lib/server/consoleCommands';
import { getContainerName } from '@/lib/server/containerNames';
import portainer from '@/lib/server/portainer';
import { getServerFolderPath } from '@/lib/server/serverPaths';
import serverStorage from '@/lib/server/storage';
import { cleanExecOutput, forgetLiveStats, getPlayers } from '@/lib/server/liveStats';
import Server, { type IServer } from '@/lib/objects/Server';
import type { IUser } from '@/lib/objects/User';
import velocityService from '@/lib/server/velocity';

const gunzip = promisify(zlib.gunzip);

export interface ManagedPlayer {
    name: string;
    uuid?: string;
    online: boolean;
    op: boolean;
    opLevel?: number;
    whitelisted: boolean;
    banned: boolean;
    banReason?: string;
    bannedBy?: string;
    bannedExpires?: string;
    /** Most recent activity timestamp (prefers server login, falls back to Minecraft cache). */
    lastSeen?: string;
    /** When the player last logged onto this Minecraft server (logs / playerdata mtime). */
    lastServerLogin?: string;
    /** When the player last logged onto Minecraft (derived from usercache expiry - 30d). */
    lastMinecraftLogin?: string;
    currentServer?: string;
    bedrock?: boolean;
}

export type PlayerActionType =
    | 'kick'
    | 'ban'
    | 'unban'
    | 'message'
    | 'op'
    | 'deop'
    | 'whitelist-add'
    | 'whitelist-remove'
    | 'gamemode'
    | 'teleport'
    | 'send';

export interface PlayerActionRequest {
    action: PlayerActionType;
    player: string;
    reason?: string;
    message?: string;
    gamemode?: 'survival' | 'creative' | 'adventure' | 'spectator';
    target?: string;
    serverName?: string;
}

export interface PlayerServerProperties {
    whiteList: boolean;
    enforceWhitelist: boolean;
    opPermissionLevel: number;
    functionPermissionLevel: number;
    maxPlayers: number;
    allowFlight: boolean;
    spawnProtection: number;
    enforceSecureProfile: boolean;
    hideOnlinePlayers: boolean;
    broadcastConsoleToOps: boolean;
    broadcastRconToOps: boolean;
}

export interface PlayersOverview {
    online: number;
    max: number | null;
    names: string[];
    players: ManagedPlayer[];
    isProxy: boolean;
    running: boolean;
    proxyServers: string[];
    actionTargetsRunning: number;
    playerProperties?: PlayerServerProperties;
}

export interface PlayerPurgeOutcome {
    success: boolean;
    message: string;
    removedFiles: number;
    clearedRecords: number;
    details: string[];
}

export interface PlayerActionOutcome {
    success: boolean;
    message: string;
    command: string;
    outputs?: Array<{ server: string; output: string; ok: boolean }>;
}

interface RawUserCacheEntry {
    uuid?: unknown;
    name?: unknown;
    expiresOn?: unknown;
}

interface RawOpEntry {
    uuid?: unknown;
    name?: unknown;
    level?: unknown;
}

interface RawBanEntry {
    uuid?: unknown;
    name?: unknown;
    created?: unknown;
    source?: unknown;
    expires?: unknown;
    reason?: unknown;
}

interface ParsedLogPlayers {
    onlineNames: Set<string>;
    uuidByName: Map<string, { name: string; uuid: string }>;
    lastSeenByName: Map<string, string>;
    currentServerByName: Map<string, string>;
    allNames: Map<string, string>;
}

const VALID_GAMEMODES = new Set(['survival', 'creative', 'adventure', 'spectator']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidPlayerToken(raw: string): boolean {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 36) return false;
    if (/[\r\n\0]/.test(trimmed)) return false;
    return /^[.*A-Za-z0-9_ -]+$/.test(trimmed);
}

export function formatPlayerArg(player: string): string {
    const trimmed = player.trim();
    return /\s/.test(trimmed) ? `"${trimmed}"` : trimmed;
}

/** Normalizes 32-hex UUIDs into canonical hyphenated lowercase form. */
export function normalizeUuid(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const stripped = raw.trim().replace(/-/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(stripped)) return undefined;
    return `${stripped.slice(0, 8)}-${stripped.slice(8, 12)}-${stripped.slice(12, 16)}-${stripped.slice(16, 20)}-${stripped.slice(20)}`;
}

export function isBedrockUuid(uuid: string | undefined): boolean {
    return Boolean(uuid && /^0{6,}/.test(uuid.replace(/-/g, '')));
}

/** Mojang's usercache expires entries 30 days after last login; converts `expiresOn` back to last-seen ISO time. */
export function usercacheLastSeen(expiresOn: unknown): string | undefined {
    if (typeof expiresOn !== 'string' || !expiresOn.trim()) return undefined;
    const parsed = Date.parse(expiresOn.replace(' +0000', 'Z').replace(' ', 'T'));
    if (!Number.isFinite(parsed)) return undefined;
    const approxSeen = new Date(parsed - 30 * 24 * 60 * 60 * 1000);
    return Number.isNaN(approxSeen.getTime()) ? undefined : approxSeen.toISOString();
}

export function parseJsonArray<T>(raw: string | undefined | null): T[] {
    if (!raw || !raw.trim()) return [];
    try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
        return [];
    }
}

/**
 * Extracts online status, UUIDs, last-seen timestamps, and proxy backend targets from server or proxy logs.
 */
export function parseLogPlayers(rawLog: string): ParsedLogPlayers {
    const onlineNames = new Set<string>();
    const uuidByName = new Map<string, { name: string; uuid: string }>();
    const lastSeenByName = new Map<string, string>();
    const currentServerByName = new Map<string, string>();
    const allNames = new Map<string, string>();

    const recordName = (name: string) => {
        const key = name.toLowerCase();
        if (!allNames.has(key)) allNames.set(key, name);
    };

    const extractTimestamp = (line: string): string | undefined => {
        const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/.exec(line);
        if (iso) return `${iso[1]}Z`;
        const hms = /\[(\d{2}:\d{2}:\d{2})/.exec(line);
        if (hms) return hms[1];
        return undefined;
    };

    for (const rawLine of rawLog.split('\n')) {
        const line = stripConsoleColors(rawLine).trim();
        if (!line) continue;

        if (/Starting minecraft server version|Starting Velocity|Listening on \/|\[Server thread\/INFO\]: Starting Minecraft server on/i.test(line)) {
            onlineNames.clear();
            currentServerByName.clear();
        }

        const ts = extractTimestamp(line);

        const uuidMatch = /UUID of player ([.*A-Za-z0-9_]{1,17}) is ([0-9a-f-]{32,36})/i.exec(line);
        if (uuidMatch) {
            const name = uuidMatch[1];
            const uuid = normalizeUuid(uuidMatch[2]);
            recordName(name);
            if (uuid) uuidByName.set(name.toLowerCase(), { name, uuid });
            if (ts) lastSeenByName.set(name.toLowerCase(), ts);
            continue;
        }

        const joined = /(?:\]: |^|\s)([.*A-Za-z0-9_]{1,17}) joined the game/.exec(line)
            ?? /\[connected player\] ([.*A-Za-z0-9_]{1,17}) \(\/[^)]*\) has connected/.exec(line)
            ?? /([.*A-Za-z0-9_]{1,17}) \(\/[^)]*\) has connected/.exec(line)
            ?? /\[([.*A-Za-z0-9_]{1,17})\] <-> InitialHandler has connected/.exec(line);
        if (joined) {
            const name = joined[1];
            recordName(name);
            onlineNames.add(name);
            if (ts) lastSeenByName.set(name.toLowerCase(), ts);
            continue;
        }

        const serverMove = /\[server connection\] ([.*A-Za-z0-9_]{1,17}) -> ([A-Za-z0-9_.-]+) has connected/.exec(line);
        if (serverMove) {
            const [, name, targetServer] = serverMove;
            recordName(name);
            onlineNames.add(name);
            currentServerByName.set(name.toLowerCase(), targetServer);
            if (ts) lastSeenByName.set(name.toLowerCase(), ts);
            continue;
        }

        const left = /(?:\]: |^|\s)([.*A-Za-z0-9_]{1,17}) (?:left the game|lost connection:)/.exec(line)
            ?? /\[connected player\] ([.*A-Za-z0-9_]{1,17}) \(\/[^)]*\) has disconnected/.exec(line)
            ?? /([.*A-Za-z0-9_]{1,17}) \(\/[^)]*\) has disconnected/.exec(line)
            ?? /\[([.*A-Za-z0-9_]{1,17})\] <-> InitialHandler has disconnected/.exec(line);
        if (left) {
            const name = left[1];
            recordName(name);
            for (const existing of onlineNames) {
                if (existing.toLowerCase() === name.toLowerCase()) onlineNames.delete(existing);
            }
            currentServerByName.delete(name.toLowerCase());
            if (ts) lastSeenByName.set(name.toLowerCase(), ts);
        }
    }

    return { onlineNames, uuidByName, lastSeenByName, currentServerByName, allNames };
}

/** Validates and constructs the exact server/proxy console command for an administrative player action. */
export function buildPlayerCommand(req: PlayerActionRequest): string {
    if (!isValidPlayerToken(req.player)) {
        throw new Error('Invalid player name or UUID.');
    }
    const playerArg = formatPlayerArg(req.player);
    const reason = (req.reason ?? '').replace(/[\r\n\0]/g, ' ').trim();
    const message = (req.message ?? '').replace(/[\r\n\0]/g, ' ').trim();

    let cmd = '';
    switch (req.action) {
        case 'kick':
            cmd = reason ? `kick ${playerArg} ${reason}` : `kick ${playerArg}`;
            break;
        case 'ban':
            cmd = reason ? `ban ${playerArg} ${reason}` : `ban ${playerArg}`;
            break;
        case 'unban':
            cmd = `pardon ${playerArg}`;
            break;
        case 'message':
            if (!message) throw new Error('Message text is required.');
            cmd = `tell ${playerArg} ${message}`;
            break;
        case 'op':
            cmd = `op ${playerArg}`;
            break;
        case 'deop':
            cmd = `deop ${playerArg}`;
            break;
        case 'whitelist-add':
            cmd = `whitelist add ${playerArg}`;
            break;
        case 'whitelist-remove':
            cmd = `whitelist remove ${playerArg}`;
            break;
        case 'gamemode': {
            const mode = (req.gamemode ?? '').toLowerCase();
            if (!VALID_GAMEMODES.has(mode)) throw new Error('Invalid gamemode.');
            cmd = `gamemode ${mode} ${playerArg}`;
            break;
        }
        case 'teleport': {
            const target = (req.target ?? '').trim();
            if (!target || !isSingleLineCommand(target) || !/^[.*A-Za-z0-9_. ~^+-]+$/.test(target)) {
                throw new Error('A valid target player or coordinates are required.');
            }
            cmd = `tp ${playerArg} ${target}`;
            break;
        }
        case 'send': {
            const dest = (req.serverName ?? '').trim();
            if (!dest || !/^[A-Za-z0-9_.-]+$/.test(dest)) {
                throw new Error('A valid target server name is required.');
            }
            cmd = `send ${playerArg} ${dest}`;
            break;
        }
        default:
            throw new Error('Unsupported player action.');
    }

    if (!isSingleLineCommand(cmd)) throw new Error('Command must be single-line.');
    return cmd;
}

const mojangNameCache = new Map<string, { at: number; uuid?: string }>();
const mojangUuidCache = new Map<string, { at: number; name?: string }>();
const MOJANG_TTL_MS = 15 * 60 * 1000;

async function lookupMojangProfile(name: string): Promise<string | undefined> {
    const key = name.toLowerCase();
    const hit = mojangNameCache.get(key);
    if (hit && Date.now() - hit.at < MOJANG_TTL_MS) return hit.uuid;
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return undefined;
    try {
        const res = await fetch(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`, {
            signal: AbortSignal.timeout(1500),
        });
        if (!res.ok) {
            mojangNameCache.set(key, { at: Date.now(), uuid: undefined });
            return undefined;
        }
        const data = (await res.json()) as { id?: string };
        const uuid = normalizeUuid(data.id);
        mojangNameCache.set(key, { at: Date.now(), uuid });
        return uuid;
    } catch {
        mojangNameCache.set(key, { at: Date.now(), uuid: undefined });
        return undefined;
    }
}

async function lookupMojangNameByUuid(uuid: string): Promise<string | undefined> {
    const clean = uuid.replace(/-/g, '').toLowerCase();
    const hit = mojangUuidCache.get(clean);
    if (hit && Date.now() - hit.at < MOJANG_TTL_MS) return hit.name;
    try {
        const res = await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${clean}`, {
            signal: AbortSignal.timeout(1500),
        });
        if (!res.ok) {
            mojangUuidCache.set(clean, { at: Date.now(), name: undefined });
            return undefined;
        }
        const data = (await res.json()) as { name?: string };
        mojangUuidCache.set(clean, { at: Date.now(), name: data.name });
        return data.name;
    } catch {
        mojangUuidCache.set(clean, { at: Date.now(), name: undefined });
        return undefined;
    }
}

interface ServerFilesBundle {
    usercache?: string;
    ops?: string;
    whitelist?: string;
    bannedPlayers?: string;
    playerdataUuids: string[];
    playerdataMtimes: Map<string, string>;
    extraLogText: string;
}

const MARKER_UC = '__MCSM_UC__';
const MARKER_OPS = '__MCSM_OPS__';
const MARKER_WL = '__MCSM_WL__';
const MARKER_BAN = '__MCSM_BAN__';
const MARKER_PD = '__MCSM_PD__';
const MARKER_LOG = '__MCSM_LOG__';

/** Returns whichever ISO timestamp is newer (`HH:MM:SS` log-only times yield to full ISO timestamps). */
export function pickNewerTimestamp(a?: string, b?: string): string | undefined {
    if (!a) return b;
    if (!b) return a;
    const msA = Date.parse(a);
    const msB = Date.parse(b);
    if (Number.isFinite(msA) && Number.isFinite(msB)) return msA >= msB ? a : b;
    if (Number.isFinite(msA)) return a;
    if (Number.isFinite(msB)) return b;
    return a.localeCompare(b) >= 0 ? a : b;
}

function extractSection(text: string, marker: string, nextMarkers: string[]): string {
    const startIdx = text.indexOf(marker);
    if (startIdx === -1) return '';
    const contentStart = startIdx + marker.length;
    let endIdx = text.length;
    for (const next of nextMarkers) {
        const idx = text.indexOf(next, contentStart);
        if (idx !== -1 && idx < endIdx) endIdx = idx;
    }
    return text.slice(contentStart, endIdx).trim();
}

async function readStorageFileText(path: string): Promise<string | undefined> {
    try {
        const buf = await serverStorage.getFileContents(path);
        return buf.toString('utf8');
    } catch {
        return undefined;
    }
}

async function readPlayerFilesFromServer(
    server: IServer,
    containerId: string | null,
    environmentId: number | null,
    running: boolean
): Promise<ServerFilesBundle> {
    const folder = getServerFolderPath(server, server.email ?? '');
    const isProxy = server.kind === 'proxy';

    const bundle: ServerFilesBundle = { playerdataUuids: [], playerdataMtimes: new Map(), extraLogText: '' };

    if (!isProxy) {
        const [usercache, ops, whitelist, bannedPlayers] = await Promise.all([
            readStorageFileText(`${folder}/usercache.json`),
            readStorageFileText(`${folder}/ops.json`),
            readStorageFileText(`${folder}/whitelist.json`),
            readStorageFileText(`${folder}/banned-players.json`),
        ]);
        bundle.usercache = usercache;
        bundle.ops = ops;
        bundle.whitelist = whitelist;
        bundle.bannedPlayers = bannedPlayers;

        try {
            const pd = await serverStorage.getDirectoryContents(`${folder}/world/playerdata`);
            for (const entry of pd) {
                const stem = entry.basename.replace(/\.dat$/i, '');
                if (!/\.dat$/i.test(entry.basename) || !UUID_REGEX.test(stem)) continue;
                const uuid = stem.toLowerCase();
                bundle.playerdataUuids.push(uuid);
                const parsedMod = entry.lastmod ? Date.parse(entry.lastmod) : NaN;
                if (Number.isFinite(parsedMod)) {
                    bundle.playerdataMtimes.set(uuid, new Date(parsedMod).toISOString());
                }
            }
        } catch {
            // world folder may differ or storage backend may point elsewhere
        }
    }

    // Read recent server/proxy rotated logs from storage when usercache isn't populated or proxy
    if (isProxy || (!bundle.usercache && !running)) {
        try {
            const logEntries = await serverStorage.getDirectoryContents(`${folder}/logs`);
            const chosen = logEntries
                .filter(e => e.type === 'file' && (/\.log\.gz$/i.test(e.basename) || e.basename === 'latest.log'))
                .sort((a, b) => a.basename.localeCompare(b.basename))
                .slice(-10);
            const parts: string[] = [];
            for (const item of chosen) {
                if (item.size && item.size > 10 * 1024 * 1024) continue;
                try {
                    const buf = await serverStorage.getFileContents(`${folder}/logs/${item.basename}`);
                    const content = item.basename.endsWith('.gz') ? (await gunzip(buf)).toString('utf8') : buf.toString('utf8');
                    parts.push(content);
                } catch {
                    // skip unreadable log file
                }
            }
            bundle.extraLogText = parts.join('\n');
        } catch {
            // logs directory missing on storage
        }
    }

    // Fallback via Portainer exec when container is running and storage returned no files (e.g. external mount layout)
    const missingBackendData = !isProxy && !bundle.usercache && !bundle.ops && !bundle.bannedPlayers;
    if (running && containerId && environmentId !== null && (isProxy || missingBackendData)) {
        try {
            const script = isProxy
                ? `echo "${MARKER_LOG}"; (zgrep -h -E "connected player|server connection|UUID of player|InitialHandler" /server/logs/*.log.gz /server/logs/latest.log 2>/dev/null || cat /server/logs/latest.log 2>/dev/null) | tail -n 600`
                : [
                    `echo "${MARKER_UC}"; cat /data/usercache.json 2>/dev/null`,
                    `echo "${MARKER_OPS}"; cat /data/ops.json 2>/dev/null`,
                    `echo "${MARKER_WL}"; cat /data/whitelist.json 2>/dev/null`,
                    `echo "${MARKER_BAN}"; cat /data/banned-players.json 2>/dev/null`,
                    `echo "${MARKER_PD}"; stat -c '%n %Y' /data/world/playerdata/*.dat 2>/dev/null | head -n 200 || ls /data/world/playerdata 2>/dev/null | head -n 200`,
                    `echo "${MARKER_LOG}"; (zgrep -h -E "UUID of player|joined the game|left the game|lost connection" /data/logs/*.log.gz /data/logs/latest.log 2>/dev/null || true) | tail -n 400`,
                ].join('; ');

            const execRes = await portainer.executeCommand(containerId, script, environmentId);
            const rawOut = cleanExecOutput(String(execRes.output ?? ''));

            if (isProxy) {
                const logPart = extractSection(rawOut, MARKER_LOG, []);
                if (logPart) bundle.extraLogText = [bundle.extraLogText, logPart].filter(Boolean).join('\n');
            } else {
                const allMarkers = [MARKER_UC, MARKER_OPS, MARKER_WL, MARKER_BAN, MARKER_PD, MARKER_LOG];
                bundle.usercache ||= extractSection(rawOut, MARKER_UC, allMarkers);
                bundle.ops ||= extractSection(rawOut, MARKER_OPS, allMarkers);
                bundle.whitelist ||= extractSection(rawOut, MARKER_WL, allMarkers);
                bundle.bannedPlayers ||= extractSection(rawOut, MARKER_BAN, allMarkers);

                const pdText = extractSection(rawOut, MARKER_PD, allMarkers);
                for (const line of pdText.split(/\r?\n/)) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    const statMatch = /^(.+?\.dat)\s+(\d{9,})$/i.exec(trimmed);
                    const fileToken = statMatch ? statMatch[1] : trimmed;
                    const base = fileToken.split('/').pop() ?? '';
                    const stem = base.replace(/\.dat$/i, '');
                    if (UUID_REGEX.test(stem)) {
                        const uuid = stem.toLowerCase();
                        if (!bundle.playerdataUuids.includes(uuid)) bundle.playerdataUuids.push(uuid);
                        if (statMatch) {
                            const mtimeIso = new Date(Number(statMatch[2]) * 1000).toISOString();
                            bundle.playerdataMtimes.set(uuid, pickNewerTimestamp(bundle.playerdataMtimes.get(uuid), mtimeIso) ?? mtimeIso);
                        }
                    }
                }
                const logPart = extractSection(rawOut, MARKER_LOG, allMarkers);
                if (logPart) bundle.extraLogText = [bundle.extraLogText, logPart].filter(Boolean).join('\n');
            }
        } catch {
            // non-fatal
        }
    }

    return bundle;
}

class PlayerMapBuilder {
    private byUuid = new Map<string, ManagedPlayer>();
    private byName = new Map<string, ManagedPlayer>();

    ensure(name: string, uuid?: string): ManagedPlayer {
        const normUuid = normalizeUuid(uuid);
        const nameKey = name.trim().toLowerCase();

        let existing: ManagedPlayer | undefined;
        if (normUuid) existing = this.byUuid.get(normUuid);
        if (!existing && nameKey) existing = this.byName.get(nameKey);

        if (!existing) {
            existing = {
                name: name.trim(),
                uuid: normUuid,
                online: false,
                op: false,
                whitelisted: false,
                banned: false,
                bedrock: isBedrockUuid(normUuid),
            };
        } else {
            if (!existing.uuid && normUuid) {
                existing.uuid = normUuid;
                existing.bedrock = isBedrockUuid(normUuid);
            }
            if (name.trim() && (!existing.name || existing.name === existing.uuid)) {
                existing.name = name.trim();
            }
        }

        if (existing.uuid) this.byUuid.set(existing.uuid, existing);
        if (existing.name) this.byName.set(existing.name.toLowerCase(), existing);
        return existing;
    }

    ingestBundle(bundle: ServerFilesBundle, parsedLogs: ParsedLogPlayers, liveOnline: Set<string>, options: { markServerName?: string } = {}): void {
        for (const entry of parseJsonArray<RawUserCacheEntry>(bundle.usercache)) {
            const name = typeof entry.name === 'string' ? entry.name.trim() : '';
            if (!name) continue;
            const player = this.ensure(name, typeof entry.uuid === 'string' ? entry.uuid : undefined);
            const mcSeen = usercacheLastSeen(entry.expiresOn);
            if (mcSeen) {
                player.lastMinecraftLogin = pickNewerTimestamp(player.lastMinecraftLogin, mcSeen);
                player.lastSeen = pickNewerTimestamp(player.lastSeen, mcSeen);
            }
        }

        for (const entry of parseJsonArray<RawOpEntry>(bundle.ops)) {
            const name = typeof entry.name === 'string' ? entry.name.trim() : '';
            if (!name) continue;
            const player = this.ensure(name, typeof entry.uuid === 'string' ? entry.uuid : undefined);
            player.op = true;
            if (typeof entry.level === 'number') player.opLevel = entry.level;
        }

        for (const entry of parseJsonArray<RawUserCacheEntry>(bundle.whitelist)) {
            const name = typeof entry.name === 'string' ? entry.name.trim() : '';
            if (!name) continue;
            const player = this.ensure(name, typeof entry.uuid === 'string' ? entry.uuid : undefined);
            player.whitelisted = true;
        }

        for (const entry of parseJsonArray<RawBanEntry>(bundle.bannedPlayers)) {
            const name = typeof entry.name === 'string' ? entry.name.trim() : '';
            if (!name) continue;
            const player = this.ensure(name, typeof entry.uuid === 'string' ? entry.uuid : undefined);
            player.banned = true;
            if (typeof entry.reason === 'string' && entry.reason.trim()) player.banReason = entry.reason.trim();
            if (typeof entry.source === 'string' && entry.source.trim()) player.bannedBy = entry.source.trim();
            if (typeof entry.expires === 'string' && entry.expires.trim() && entry.expires !== 'forever') {
                player.bannedExpires = entry.expires.trim();
            }
        }

        for (const [lower, info] of parsedLogs.uuidByName) {
            const player = this.ensure(info.name, info.uuid);
            const seen = parsedLogs.lastSeenByName.get(lower);
            if (seen) {
                player.lastServerLogin = pickNewerTimestamp(player.lastServerLogin, seen);
                player.lastSeen = pickNewerTimestamp(player.lastSeen, seen);
            }
        }

        for (const [, name] of parsedLogs.allNames) {
            const player = this.ensure(name);
            const seen = parsedLogs.lastSeenByName.get(name.toLowerCase());
            if (seen) {
                player.lastServerLogin = pickNewerTimestamp(player.lastServerLogin, seen);
                player.lastSeen = pickNewerTimestamp(player.lastSeen, seen);
            }
            const srv = parsedLogs.currentServerByName.get(name.toLowerCase());
            if (srv) player.currentServer = srv;
        }

        for (const name of liveOnline) {
            const player = this.ensure(name);
            player.online = true;
            if (options.markServerName && !player.currentServer) {
                player.currentServer = options.markServerName;
            }
        }

        for (const uuid of bundle.playerdataUuids) {
            const norm = normalizeUuid(uuid);
            if (!norm) continue;
            const mtime = bundle.playerdataMtimes.get(norm);
            const existing = this.byUuid.get(norm);
            if (existing) {
                if (mtime) {
                    existing.lastServerLogin = pickNewerTimestamp(existing.lastServerLogin, mtime);
                    existing.lastSeen = pickNewerTimestamp(existing.lastSeen, mtime);
                }
            } else {
                this.byUuid.set(norm, {
                    name: norm,
                    uuid: norm,
                    online: false,
                    op: false,
                    whitelisted: false,
                    banned: false,
                    lastServerLogin: mtime,
                    lastSeen: mtime,
                    bedrock: isBedrockUuid(norm),
                });
            }
        }
    }

    list(): ManagedPlayer[] {
        const unique = new Set<ManagedPlayer>([...this.byUuid.values(), ...this.byName.values()]);
        return [...unique].sort((a, b) => {
            if (a.online !== b.online) return a.online ? -1 : 1;
            if (a.banned !== b.banned) return a.banned ? 1 : -1;
            if (a.lastSeen && b.lastSeen && a.lastSeen !== b.lastSeen) return b.lastSeen.localeCompare(a.lastSeen);
            if (a.lastSeen && !b.lastSeen) return -1;
            if (!a.lastSeen && b.lastSeen) return 1;
            return a.name.localeCompare(b.name);
        });
    }
}

async function resolveContainerInfo(server: IServer) {
    const storedEnv = server.environmentId || (process.env.PORTAINER_ENV_ID ? parseInt(process.env.PORTAINER_ENV_ID, 10) : null);
    const environmentId = await portainer.getValidEnvironmentId(storedEnv).catch(() => null);
    if (environmentId === null) return { environmentId: null, container: null };
    const container = await portainer.getContainerByIdentifier(getContainerName(server), environmentId).catch(() => null);
    return { environmentId, container };
}

/**
 * Returns online players plus full historical players, UUIDs, ban/op/whitelist flags, and proxy backend targets.
 */
export async function getServerPlayersOverview(server: IServer): Promise<PlayersOverview> {
    const isProxy = server.kind === 'proxy';
    const { environmentId, container } = await resolveContainerInfo(server);
    const running = container?.State === 'running';

    const builder = new PlayerMapBuilder();
    let maxPlayers: number | null = null;
    const proxyServers: string[] = [];
    let actionTargetsRunning = running ? 1 : 0;

    // Fetch container logs (live/recent) + storage/container player files
    const [containerLogs, liveInfo, primaryBundle] = await Promise.all([
        container && environmentId !== null
            ? portainer.getContainerLogs(container.Id, environmentId, 2000, true).then(String).catch(() => '')
            : Promise.resolve(''),
        running && container && environmentId !== null && !isProxy
            ? getPlayers(container.Id, environmentId, { wantNames: true }).catch(() => null)
            : Promise.resolve(null),
        readPlayerFilesFromServer(server, container?.Id ?? null, environmentId, running),
    ]);

    const combinedPrimaryLogs = [primaryBundle.extraLogText, containerLogs].filter(Boolean).join('\n');
    const primaryParsedLogs = parseLogPlayers(combinedPrimaryLogs);
    const primaryOnline = new Set<string>(liveInfo?.names ?? [...primaryParsedLogs.onlineNames]);
    if (liveInfo?.max !== null && liveInfo?.max !== undefined) maxPlayers = liveInfo.max;

    builder.ingestBundle(primaryBundle, primaryParsedLogs, primaryOnline);

    // For proxies, aggregate linked backend servers' usercache/bans/ops/online players & destination names
    if (isProxy) {
        const linkedBackends = await Server.find({
            kind: { $ne: 'proxy' },
            'network.links.proxyId': server.uniqueId,
        });

        let runningBackends = 0;
        await Promise.all(linkedBackends.map(async backend => {
            const linkEntry = backend.network?.links?.find((l: { proxyId?: string; entryName?: string }) => l.proxyId === server.uniqueId);
            const entryName = linkEntry?.entryName || backend.serverName;
            if (entryName && !proxyServers.includes(entryName)) proxyServers.push(entryName);

            const backendEnv = await resolveContainerInfo(backend);
            const backendRunning = backendEnv.container?.State === 'running';
            if (backendRunning) runningBackends++;

            const [backendBundle, backendLive, backendLogs] = await Promise.all([
                readPlayerFilesFromServer(backend, backendEnv.container?.Id ?? null, backendEnv.environmentId, backendRunning),
                backendRunning && backendEnv.container && backendEnv.environmentId !== null
                    ? getPlayers(backendEnv.container.Id, backendEnv.environmentId, { wantNames: true }).catch(() => null)
                    : Promise.resolve(null),
                backendEnv.container && backendEnv.environmentId !== null
                    ? portainer.getContainerLogs(backendEnv.container.Id, backendEnv.environmentId, 600, true).then(String).catch(() => '')
                    : Promise.resolve(''),
            ]);

            const parsedBackendLogs = parseLogPlayers([backendBundle.extraLogText, backendLogs].filter(Boolean).join('\n'));
            const backendOnline = new Set<string>(backendLive?.names ?? [...parsedBackendLogs.onlineNames]);
            builder.ingestBundle(backendBundle, parsedBackendLogs, backendOnline, { markServerName: entryName });
        }));

        actionTargetsRunning = runningBackends;
        proxyServers.sort((a, b) => a.localeCompare(b));
    }

    const list = builder.list();

    // Resolve up to 5 missing UUIDs or unresolved playerdata UUID filenames quickly (strict 1.5s timeout)
    const missingUuidPlayers = list.filter(p => !p.uuid && /^[A-Za-z0-9_]{3,16}$/.test(p.name)).slice(0, 5);
    const unresolvedUuidOnly = list.filter(p => p.uuid && p.name === p.uuid && !p.bedrock).slice(0, 5);
    await Promise.all([
        ...missingUuidPlayers.map(async p => {
            const uuid = await lookupMojangProfile(p.name);
            if (uuid) p.uuid = uuid;
        }),
        ...unresolvedUuidOnly.map(async p => {
            if (!p.uuid) return;
            const resolvedName = await lookupMojangNameByUuid(p.uuid);
            if (resolvedName) p.name = resolvedName;
        }),
    ]);

    const onlineList = list.filter(p => p.online);
    const playerProperties = isProxy ? undefined : await getPlayerServerProperties(server).catch(() => undefined);

    return {
        online: onlineList.length,
        max: maxPlayers,
        names: onlineList.map(p => p.name),
        players: list,
        isProxy,
        running,
        proxyServers,
        actionTargetsRunning,
        playerProperties,
    };
}

async function sendBackendCommand(containerId: string, environmentId: number, command: string): Promise<{ ok: boolean; output: string }> {
    const rconCommand = `rcon-cli ${shellQuote(command)}`;
    const result = await portainer.executeCommand(containerId, rconCommand, environmentId);
    const output = cleanExecOutput(String(result.output ?? ''));

    if (result.exitCode !== 0 && /refused|failed to connect|connect:|no such file|not found/i.test(output)) {
        const typed = await portainer.executeCommand(containerId, consoleInputScript(command), environmentId);
        if (typed.exitCode === 0) {
            return { ok: true, output: 'Command sent to server console.' };
        }
        const attached = await portainer.sendContainerInput(containerId, command, environmentId);
        if (attached.sent) {
            return { ok: true, output: 'Command sent to server console.' };
        }
        return { ok: false, output: 'Neither RCON nor console input is reachable on this container.' };
    }

    const unknownOrErr = /^Unknown or incomplete command|^Unknown command/i.test(output);
    return { ok: result.exitCode === 0 && !unknownOrErr, output: output || 'Command executed.' };
}

/**
 * Executes an administrative player action on a server (or across linked servers / proxy console for proxies).
 */
export async function executePlayerAction(
    server: IServer,
    user: Pick<IUser, 'isAdmin'>,
    req: PlayerActionRequest
): Promise<PlayerActionOutcome> {
    if (req.action === 'send' && !user.isAdmin && await getBlockServerSwitching()) {
        throw new Error('Administrators have turned off server switching commands.');
    }

    const command = buildPlayerCommand(req);
    const isProxy = server.kind === 'proxy';

    if (!isProxy) {
        if (req.action === 'send') {
            throw new Error('Sending players to another server is only available on proxies.');
        }
        const { environmentId, container } = await resolveContainerInfo(server);
        if (!container || container.State !== 'running' || environmentId === null) {
            throw new Error('The server must be running to run player actions.');
        }
        const res = await sendBackendCommand(container.Id, environmentId, command);
        forgetLiveStats(container.Id);
        return {
            success: res.ok,
            message: res.output,
            command,
            outputs: [{ server: server.serverName, output: res.output, ok: res.ok }],
        };
    }

    // Proxy actions
    const { environmentId: proxyEnv, container: proxyContainer } = await resolveContainerInfo(server);
    if (req.action === 'send') {
        if (!proxyContainer || proxyContainer.State !== 'running' || proxyEnv === null) {
            throw new Error('The proxy must be running to send players between servers.');
        }
        const sent = await velocityService.sendConsoleCommand(proxyContainer.Id, command, proxyEnv);
        if (!sent.sent) throw new Error(sent.error ?? 'Could not send command to the proxy console.');
        forgetLiveStats(proxyContainer.Id);
        return {
            success: true,
            message: `Sent ${req.player.trim()} to ${req.serverName}.`,
            command,
            outputs: [{ server: server.serverName, output: 'Command sent to proxy console.', ok: true }],
        };
    }

    // Moderation commands (`kick`, `ban`, `unban`, `message`, `op`, `deop`, `whitelist-*`, `gamemode`, `teleport`)
    // target the linked running backend servers behind the proxy.
    const linkedBackends = await Server.find({
        kind: { $ne: 'proxy' },
        'network.links.proxyId': server.uniqueId,
    });

    const targets: Array<{ backend: IServer; entryName: string; containerId: string; environmentId: number }> = [];
    for (const backend of linkedBackends) {
        const link = backend.network?.links?.find((l: { proxyId?: string; entryName?: string }) => l.proxyId === server.uniqueId);
        const entryName = link?.entryName || backend.serverName;
        const info = await resolveContainerInfo(backend);
        if (info.container?.State === 'running' && info.environmentId !== null) {
            targets.push({ backend, entryName, containerId: info.container.Id, environmentId: info.environmentId });
        }
    }

    const specificServer = req.serverName?.trim();
    const scopedTargets = specificServer
        ? targets.filter(t => t.entryName.toLowerCase() === specificServer.toLowerCase() || t.backend.serverName.toLowerCase() === specificServer.toLowerCase())
        : targets;
    const effectiveTargets = scopedTargets.length > 0 ? scopedTargets : targets;

    if (effectiveTargets.length === 0) {
        throw new Error('No linked backend servers are currently running to apply this player action.');
    }

    const outputs = await Promise.all(effectiveTargets.map(async target => {
        const res = await sendBackendCommand(target.containerId, target.environmentId, command);
        forgetLiveStats(target.containerId);
        return { server: target.backend.serverName, output: res.output, ok: res.ok };
    }));
    if (proxyContainer) forgetLiveStats(proxyContainer.Id);

    const anyOk = outputs.some(o => o.ok);
    const summary = outputs.map(o => `${o.server}: ${o.output}`).join(' | ');
    return {
        success: anyOk,
        message: summary,
        command,
        outputs,
    };
}

/** Parses `server.properties` key-value lines into a string dictionary. */
export function parseServerPropertiesText(raw: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim();
        const val = line.slice(eq + 1).trim();
        if (key) out[key] = val;
    }
    return out;
}

/** Updates specified keys in `server.properties` while preserving unrelated keys and comments. */
export function applyServerPropertiesUpdates(raw: string, updates: Record<string, string>): string {
    const remaining = new Map(Object.entries(updates));
    const lines = raw ? raw.split(/\r?\n/) : ['# Minecraft server properties'];
    const next = lines.map(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return line;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) return line;
        const key = trimmed.slice(0, eq).trim();
        if (!remaining.has(key)) return line;
        const val = remaining.get(key) as string;
        remaining.delete(key);
        return `${key}=${val}`;
    });
    for (const [key, val] of remaining) {
        next.push(`${key}=${val}`);
    }
    return next.join('\n').replace(/\n*$/, '\n');
}

function parseBoolProp(val: unknown, fallback: boolean): boolean {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val !== 0;
    if (typeof val === 'string') {
        const trimmed = val.trim().toLowerCase();
        if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes') return true;
        if (trimmed === 'false' || trimmed === '0' || trimmed === 'no') return false;
    }
    return fallback;
}

function parseIntProp(val: unknown, fallback: number, min: number, max: number): number {
    const num = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(num)));
}

async function readServerPropertiesText(
    server: IServer,
    containerId: string | null,
    environmentId: number | null
): Promise<{ text: string; fromStorage: boolean; path: string }> {
    const folder = getServerFolderPath(server, server.email ?? '');
    const propPath = `${folder}/server.properties`;
    const storageText = await readStorageFileText(propPath);
    if (storageText !== undefined) {
        return { text: storageText, fromStorage: true, path: propPath };
    }
    if (containerId && environmentId !== null) {
        const res = await portainer.executeCommand(containerId, 'cat /data/server.properties 2>/dev/null || true', environmentId).catch(() => null);
        const text = res ? cleanExecOutput(String(res.output ?? '')) : '';
        if (text.trim()) {
            return { text, fromStorage: false, path: propPath };
        }
    }
    return { text: '', fromStorage: false, path: propPath };
}

/** Reads player-, OP-, and whitelist-related settings from `server.properties` and server DB defaults. */
export async function getPlayerServerProperties(server: IServer): Promise<PlayerServerProperties> {
    const { environmentId, container } = await resolveContainerInfo(server);
    const { text } = await readServerPropertiesText(server, container?.Id ?? null, environmentId);
    const props = parseServerPropertiesText(text);
    const cfg = (server.serverConfig ?? {}) as Record<string, unknown>;
    const cfgProps = (cfg.serverProperties ?? {}) as Record<string, unknown>;

    const pick = (key: string): unknown => props[key] ?? cfgProps[key];

    return {
        whiteList: parseBoolProp(pick('white-list'), Boolean(cfg.whitelistEnabled ?? false)),
        enforceWhitelist: parseBoolProp(pick('enforce-whitelist'), Boolean(cfg.enforceWhitelist ?? false)),
        opPermissionLevel: parseIntProp(pick('op-permission-level'), 4, 1, 4),
        functionPermissionLevel: parseIntProp(pick('function-permission-level'), 2, 1, 4),
        maxPlayers: parseIntProp(pick('max-players'), parseIntProp(cfg.maxPlayers, 20, 1, 10000), 1, 10000),
        allowFlight: parseBoolProp(pick('allow-flight'), Boolean(cfg.flightEnabled ?? false)),
        spawnProtection: parseIntProp(pick('spawn-protection'), parseIntProp(cfg.spawnProtection, 16, 0, 1000), 0, 1000),
        enforceSecureProfile: parseBoolProp(pick('enforce-secure-profile'), true),
        hideOnlinePlayers: parseBoolProp(pick('hide-online-players'), Boolean(cfg.hideOnlinePlayers ?? false)),
        broadcastConsoleToOps: parseBoolProp(pick('broadcast-console-to-ops'), cfg.broadcastConsoleToOps !== false),
        broadcastRconToOps: parseBoolProp(pick('broadcast-rcon-to-ops'), cfg.broadcastRconToOps !== false),
    };
}

/**
 * Updates OP, whitelist, and player access properties in DB + `server.properties`, and reloads whitelist live if running.
 */
export async function updatePlayerServerProperties(
    server: IServer,
    _user: Pick<IUser, 'isAdmin'>,
    incoming: Partial<PlayerServerProperties>
): Promise<{ properties: PlayerServerProperties; appliedLive: boolean; message: string }> {
    if (server.kind === 'proxy') {
        throw new Error('Proxies do not have a server.properties file; configure these settings on the backend server.');
    }

    const current = await getPlayerServerProperties(server);
    const next: PlayerServerProperties = {
        whiteList: typeof incoming.whiteList === 'boolean' ? incoming.whiteList : current.whiteList,
        enforceWhitelist: typeof incoming.enforceWhitelist === 'boolean' ? incoming.enforceWhitelist : current.enforceWhitelist,
        opPermissionLevel: incoming.opPermissionLevel !== undefined
            ? parseIntProp(incoming.opPermissionLevel, current.opPermissionLevel, 1, 4)
            : current.opPermissionLevel,
        functionPermissionLevel: incoming.functionPermissionLevel !== undefined
            ? parseIntProp(incoming.functionPermissionLevel, current.functionPermissionLevel, 1, 4)
            : current.functionPermissionLevel,
        maxPlayers: incoming.maxPlayers !== undefined
            ? parseIntProp(incoming.maxPlayers, current.maxPlayers, 1, 10000)
            : current.maxPlayers,
        allowFlight: typeof incoming.allowFlight === 'boolean' ? incoming.allowFlight : current.allowFlight,
        spawnProtection: incoming.spawnProtection !== undefined
            ? parseIntProp(incoming.spawnProtection, current.spawnProtection, 0, 1000)
            : current.spawnProtection,
        enforceSecureProfile: typeof incoming.enforceSecureProfile === 'boolean' ? incoming.enforceSecureProfile : current.enforceSecureProfile,
        hideOnlinePlayers: typeof incoming.hideOnlinePlayers === 'boolean' ? incoming.hideOnlinePlayers : current.hideOnlinePlayers,
        broadcastConsoleToOps: typeof incoming.broadcastConsoleToOps === 'boolean' ? incoming.broadcastConsoleToOps : current.broadcastConsoleToOps,
        broadcastRconToOps: typeof incoming.broadcastRconToOps === 'boolean' ? incoming.broadcastRconToOps : current.broadcastRconToOps,
    };

    const propMap: Record<string, string> = {
        'white-list': String(next.whiteList),
        'enforce-whitelist': String(next.enforceWhitelist),
        'op-permission-level': String(next.opPermissionLevel),
        'function-permission-level': String(next.functionPermissionLevel),
        'max-players': String(next.maxPlayers),
        'allow-flight': String(next.allowFlight),
        'spawn-protection': String(next.spawnProtection),
        'enforce-secure-profile': String(next.enforceSecureProfile),
        'hide-online-players': String(next.hideOnlinePlayers),
        'broadcast-console-to-ops': String(next.broadcastConsoleToOps),
        'broadcast-rcon-to-ops': String(next.broadcastRconToOps),
    };

    const { environmentId, container } = await resolveContainerInfo(server);
    const { text, fromStorage, path: propPath } = await readServerPropertiesText(server, container?.Id ?? null, environmentId);
    const updatedText = applyServerPropertiesUpdates(text, propMap);

    let savedStorage = false;
    if (fromStorage || (await serverStorage.exists(getServerFolderPath(server, server.email ?? '')))) {
        try {
            await serverStorage.uploadFile(propPath, updatedText, true);
            savedStorage = true;
        } catch {
            // Fall through to container write
        }
    }

    if (!savedStorage && container && environmentId !== null) {
        const b64 = Buffer.from(updatedText, 'utf8').toString('base64');
        await portainer.executeCommand(
            container.Id,
            `mkdir -p /data && printf '%s' ${shellQuote(b64)} | base64 -d > /data/server.properties`,
            environmentId
        ).catch(() => undefined);
    }

    // Mirror into DB serverConfig & itzgEnv so restarts/recreates preserve the choices
    const existingConfig = (server.serverConfig ?? {}) as Record<string, unknown>;
    const existingServerProps = ((existingConfig.serverProperties ?? {}) as Record<string, unknown>);
    const existingEnv = ((existingConfig.itzgEnv ?? {}) as Record<string, unknown>);
    await Server.updateOne(
        { _id: server._id },
        {
            $set: {
                serverConfig: {
                    ...existingConfig,
                    whitelistEnabled: next.whiteList,
                    enforceWhitelist: next.enforceWhitelist,
                    maxPlayers: next.maxPlayers,
                    flightEnabled: next.allowFlight,
                    spawnProtection: next.spawnProtection,
                    hideOnlinePlayers: next.hideOnlinePlayers,
                    broadcastConsoleToOps: next.broadcastConsoleToOps,
                    broadcastRconToOps: next.broadcastRconToOps,
                    serverProperties: {
                        ...existingServerProps,
                        ...propMap,
                    },
                    itzgEnv: {
                        ...existingEnv,
                        ENABLE_WHITELIST: String(next.whiteList),
                        ENFORCE_WHITELIST: String(next.enforceWhitelist),
                        MAX_PLAYERS: String(next.maxPlayers),
                    },
                },
            },
        }
    );

    let appliedLive = false;
    const whitelistChanged = next.whiteList !== current.whiteList || next.enforceWhitelist !== current.enforceWhitelist;
    const onlyWhitelistChanged = whitelistChanged
        && next.opPermissionLevel === current.opPermissionLevel
        && next.functionPermissionLevel === current.functionPermissionLevel
        && next.maxPlayers === current.maxPlayers
        && next.allowFlight === current.allowFlight
        && next.spawnProtection === current.spawnProtection
        && next.enforceSecureProfile === current.enforceSecureProfile
        && next.hideOnlinePlayers === current.hideOnlinePlayers
        && next.broadcastConsoleToOps === current.broadcastConsoleToOps
        && next.broadcastRconToOps === current.broadcastRconToOps;

    if (container?.State === 'running' && environmentId !== null && whitelistChanged) {
        const cmdRes = await sendBackendCommand(container.Id, environmentId, next.whiteList ? 'whitelist on' : 'whitelist off').catch(() => null);
        if (next.whiteList) {
            await sendBackendCommand(container.Id, environmentId, 'whitelist reload').catch(() => undefined);
        }
        appliedLive = Boolean(cmdRes?.ok);
        forgetLiveStats(container.Id);
    }

    const message = appliedLive && onlyWhitelistChanged
        ? 'Whitelist settings saved and applied live.'
        : appliedLive
            ? 'Player settings saved; whitelist toggled live (restart required for other server.properties changes).'
            : 'Player settings saved to server.properties (restart server to take effect if running).';

    return { properties: next, appliedLive, message };
}

const PLUGIN_PLAYER_SUBDIRS = new Set(['userdata', 'playerdata', 'players', 'users', 'profiles', 'accounts']);
const PURGE_EXTENSIONS = new Set(['.yml', '.yaml', '.json', '.dat', '.dat_old', '.nbt', '.toml', '.txt']);

/** Checks whether a filename inside a plugin per-player directory belongs to the targeted player/UUID. */
export function shouldDeletePluginPlayerFile(basename: string, playerName: string, uuid?: string): boolean {
    const clean = basename.trim();
    if (!clean) return false;
    const dot = clean.indexOf('.');
    const stem = (dot === -1 ? clean : clean.slice(0, dot)).toLowerCase();
    const ext = dot === -1 ? '' : clean.slice(dot).toLowerCase();
    if (ext && !PURGE_EXTENSIONS.has(ext) && !ext.endsWith('.dat_old')) return false;

    const nameKey = playerName.trim().toLowerCase();
    if (nameKey && stem === nameKey) return true;
    const normUuid = normalizeUuid(uuid);
    if (normUuid) {
        const compact = normUuid.replace(/-/g, '');
        if (stem === normUuid || stem === compact) return true;
    }
    return false;
}

/** Filters a JSON array file (`ops.json`, `whitelist.json`, `banned-players.json`, `usercache.json`) excluding the player. */
export function filterPlayerJsonEntries(raw: string | undefined, playerName: string, uuid?: string): { changed: boolean; removed: number; nextJson: string } {
    if (!raw || !raw.trim()) return { changed: false, removed: 0, nextJson: '[]\n' };
    const arr = parseJsonArray<Record<string, unknown>>(raw);
    if (arr.length === 0) return { changed: false, removed: 0, nextJson: raw };

    const nameKey = playerName.trim().toLowerCase();
    const normUuid = normalizeUuid(uuid);
    const compactUuid = normUuid?.replace(/-/g, '');

    const kept = arr.filter(entry => {
        const entryName = typeof entry.name === 'string' ? entry.name.trim().toLowerCase() : '';
        const entryUuid = typeof entry.uuid === 'string' ? normalizeUuid(entry.uuid) : undefined;
        if (nameKey && entryName === nameKey) return false;
        if (normUuid && entryUuid === normUuid) return false;
        if (compactUuid && typeof entry.uuid === 'string' && entry.uuid.replace(/-/g, '').toLowerCase() === compactUuid) return false;
        return true;
    });

    const removed = arr.length - kept.length;
    return {
        changed: removed > 0,
        removed,
        nextJson: `${JSON.stringify(kept, null, 2)}\n`,
    };
}

async function purgeSingleBackendPlayer(
    backend: IServer,
    playerName: string,
    explicitUuid?: string
): Promise<{ removedFiles: number; clearedRecords: number; detail: string }> {
    const folder = getServerFolderPath(backend, backend.email ?? '');
    const { environmentId, container } = await resolveContainerInfo(backend);
    const running = container?.State === 'running' && environmentId !== null;

    // Resolve UUID from server files before removing JSON entries so world/*.dat files are always found
    let resolvedUuid = normalizeUuid(explicitUuid);
    const jsonNames = ['usercache.json', 'ops.json', 'whitelist.json', 'banned-players.json'] as const;
    const jsonContents = new Map<string, string>();
    for (const file of jsonNames) {
        const content = await readStorageFileText(`${folder}/${file}`);
        if (content !== undefined) {
            jsonContents.set(file, content);
            if (!resolvedUuid) {
                for (const entry of parseJsonArray<Record<string, unknown>>(content)) {
                    if (typeof entry.name === 'string' && entry.name.trim().toLowerCase() === playerName.trim().toLowerCase()) {
                        resolvedUuid = normalizeUuid(entry.uuid);
                        if (resolvedUuid) break;
                    }
                }
            }
        }
    }
    if (!resolvedUuid && /^[A-Za-z0-9_]{3,16}$/.test(playerName.trim())) {
        resolvedUuid = await lookupMojangProfile(playerName.trim());
    }

    // Kick & strip in-memory privileges BEFORE deleting files so shutdown/kick saves don't recreate data
    if (running && container && environmentId !== null) {
        const arg = formatPlayerArg(playerName);
        await sendBackendCommand(container.Id, environmentId, `kick ${arg} Your player data has been deleted by an administrator.`).catch(() => undefined);
        await new Promise(resolve => setTimeout(resolve, 250));
        await Promise.all([
            sendBackendCommand(container.Id, environmentId, `deop ${arg}`).catch(() => undefined),
            sendBackendCommand(container.Id, environmentId, `pardon ${arg}`).catch(() => undefined),
            sendBackendCommand(container.Id, environmentId, `whitelist remove ${arg}`).catch(() => undefined),
        ]);
    }

    let clearedRecords = 0;
    let removedFiles = 0;

    // 1. Prune usercache / ops / whitelist / bans on storage
    for (const file of jsonNames) {
        const raw = jsonContents.get(file);
        if (!raw) continue;
        const filtered = filterPlayerJsonEntries(raw, playerName, resolvedUuid);
        if (filtered.changed) {
            await serverStorage.uploadFile(`${folder}/${file}`, filtered.nextJson, true).catch(() => undefined);
            clearedRecords += filtered.removed;
        }
    }

    // 2. Delete playerdata, stats, advancements across all world folders on storage
    const compactUuid = resolvedUuid?.replace(/-/g, '');
    if (resolvedUuid || compactUuid) {
        try {
            const rootEntries = await serverStorage.getDirectoryContents(folder);
            const worldDirs = rootEntries.filter(e => e.type === 'directory' && /^(world|dim|region|nether|end|lobby|survival|creative|skyblock|hub)/i.test(e.basename));
            for (const worldDir of worldDirs) {
                const candidatePaths: string[] = [];
                for (const idForm of [resolvedUuid, compactUuid].filter(Boolean) as string[]) {
                    candidatePaths.push(
                        `${worldDir.filename}/playerdata/${idForm}.dat`,
                        `${worldDir.filename}/playerdata/${idForm}.dat_old`,
                        `${worldDir.filename}/stats/${idForm}.json`,
                        `${worldDir.filename}/advancements/${idForm}.json`,
                    );
                }
                for (const p of candidatePaths) {
                    if (await serverStorage.exists(p).catch(() => false)) {
                        await serverStorage.deleteFile(p).catch(() => undefined);
                        removedFiles++;
                    }
                }
            }
        } catch {
            // Storage directory listing unavailable
        }
    }

    // 3. Delete per-player plugin data files inside `plugins/<Plugin>/<player-subdir>/`
    try {
        const pluginRoot = `${folder}/plugins`;
        if (await serverStorage.exists(pluginRoot).catch(() => false)) {
            const plugins = await serverStorage.getDirectoryContents(pluginRoot);
            for (const pluginDir of plugins) {
                if (pluginDir.type !== 'directory') continue;
                const children = await serverStorage.getDirectoryContents(pluginDir.filename).catch(() => []);
                for (const sub of children) {
                    if (sub.type === 'directory' && PLUGIN_PLAYER_SUBDIRS.has(sub.basename.toLowerCase())) {
                        const playerFiles = await serverStorage.getDirectoryContents(sub.filename).catch(() => []);
                        for (const pf of playerFiles) {
                            if (pf.type === 'file' && shouldDeletePluginPlayerFile(pf.basename, playerName, resolvedUuid)) {
                                await serverStorage.deleteFile(pf.filename).catch(() => undefined);
                                removedFiles++;
                            }
                        }
                    } else if (sub.type === 'directory' && sub.basename.toLowerCase() === 'data') {
                        const nested = await serverStorage.getDirectoryContents(sub.filename).catch(() => []);
                        for (const nestedSub of nested) {
                            if (nestedSub.type === 'directory' && PLUGIN_PLAYER_SUBDIRS.has(nestedSub.basename.toLowerCase())) {
                                const playerFiles = await serverStorage.getDirectoryContents(nestedSub.filename).catch(() => []);
                                for (const pf of playerFiles) {
                                    if (pf.type === 'file' && shouldDeletePluginPlayerFile(pf.basename, playerName, resolvedUuid)) {
                                        await serverStorage.deleteFile(pf.filename).catch(() => undefined);
                                        removedFiles++;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    } catch {
        // Non-fatal
    }

    // 4. Container-side cleanup fallback / double-check when container is accessible via Portainer
    if (container && environmentId !== null && running) {
        const rmTargets: string[] = [];
        if (resolvedUuid) {
            rmTargets.push(
                `/data/*/playerdata/${resolvedUuid}.dat*`,
                `/data/*/stats/${resolvedUuid}.json`,
                `/data/*/advancements/${resolvedUuid}.json`,
                `/data/plugins/*/userdata/${resolvedUuid}*`,
                `/data/plugins/*/playerdata/${resolvedUuid}*`,
                `/data/plugins/*/players/${resolvedUuid}*`,
                `/data/plugins/*/users/${resolvedUuid}*`,
            );
        }
        const safeName = playerName.trim();
        if (/^[.*A-Za-z0-9_-]{1,36}$/.test(safeName)) {
            rmTargets.push(
                `/data/plugins/*/userdata/${safeName}.*`,
                `/data/plugins/*/playerdata/${safeName}.*`,
                `/data/plugins/*/players/${safeName}.*`,
                `/data/plugins/*/users/${safeName}.*`,
            );
        }
        if (rmTargets.length > 0) {
            await portainer.executeCommand(container.Id, `rm -f ${rmTargets.join(' ')} 2>/dev/null || true`, environmentId).catch(() => undefined);
        }
        forgetLiveStats(container.Id);
    }

    return {
        removedFiles,
        clearedRecords,
        detail: `${backend.serverName}: removed ${removedFiles} file(s), cleared ${clearedRecords} list record(s).`,
    };
}

/**
 * Deletes a player's server records (kicks if online, strips op/ban/whitelist/usercache, and removes world playerdata/stats/advancements & plugin userdata).
 */
export async function purgePlayerData(
    server: IServer,
    _user: Pick<IUser, 'isAdmin'>,
    target: { player: string; uuid?: string }
): Promise<PlayerPurgeOutcome> {
    const player = target.player.trim();
    if (!isValidPlayerToken(player)) {
        throw new Error('Invalid player name or UUID.');
    }

    const targets: IServer[] = server.kind === 'proxy'
        ? await Server.find({
            kind: { $ne: 'proxy' },
            'network.links.proxyId': server.uniqueId,
        })
        : [server];

    if (targets.length === 0) {
        return {
            success: true,
            message: 'No linked backend servers found to purge player data from.',
            removedFiles: 0,
            clearedRecords: 0,
            details: [],
        };
    }

    const results = await Promise.all(targets.map(b => purgeSingleBackendPlayer(b, player, target.uuid)));
    const removedFiles = results.reduce((sum, r) => sum + r.removedFiles, 0);
    const clearedRecords = results.reduce((sum, r) => sum + r.clearedRecords, 0);
    const details = results.map(r => r.detail);

    return {
        success: true,
        message: `Deleted server data for ${player} (${removedFiles} file(s), ${clearedRecords} list record(s)).`,
        removedFiles,
        clearedRecords,
        details,
    };
}
