import { PassThrough, Readable } from 'stream';
import yazl from 'yazl';
import YAML from 'yaml';
import serverStorage from '@/lib/server/storage';
import { isHiddenFromUsers, sanitizeForBackup } from '@/lib/server/accessPolicy';

export type BackupScope = 'worlds' | 'full';

export interface BackupOptions {
    /** Keep everything as it is. Only for administrators */
    raw?: boolean;
    /**
     * 'full' backs up the entire server folder (default for the direct server export stream).
     * 'worlds' backs up only discovered world folders and their associated dimensions.
     */
    scope?: BackupScope;
    /**
     * Secrets that must not leave the machine (forwarding secrets of the proxies, the RCON password). Besides the
     * files that are dropped or cleaned by name, every text file is searched for them and they are blanked wherever
     * they turn up, for example in a plugin's config that somebody pasted the secret into.
     */
    secrets?: string[];
}

/** Text files that are searched for secrets. Everything else (jars, worlds, images) is copied as it is */
const TEXT_FILE = /\.(ya?ml|properties|toml|json|json5|txt|conf|cfg|ini|xml|env|secret|key|sh|bat)$/i;
const MAX_SCANNED_BYTES = 5 * 1024 * 1024;

/** Blanks every occurrence of the given secrets in a text file */
export function redactKnownSecrets(content: Buffer, secrets: string[]): Buffer {
    let text = content.toString('utf8');
    let changed = false;
    for (const secret of secrets) {
        if (secret.length >= 8 && text.includes(secret)) {
            text = text.split(secret).join('');
            changed = true;
        }
    }
    return changed ? Buffer.from(text) : content;
}

/** Folders that are skipped in a cleaned backup: logs show the addresses of the proxy */
const SKIPPED_FOLDERS = new Set(['logs', 'cache', '.backups']);
const SKIPPED_FILES = new Set(['session.lock']);

/** Top-level server directories that should never be treated as Minecraft worlds */
const NON_WORLD_FOLDERS = new Set([
    '.backups', 'backups', 'logs', 'cache', 'crash-reports', 'plugins', 'mods', 'config',
    'libraries', 'versions', 'debug', 'bundler', 'jre', 'tmp', '.fabric', '.mixin.out',
    'resourcepacks', 'shaderpacks', 'defaultconfigs', 'kubejs', 'patchouli_books', 'screenshots',
]);

/** Entries inside a folder that identify it as a Minecraft world or dimension container */
const WORLD_MARKER_FILES = new Set(['level.dat', 'level.dat_old']);
const WORLD_MARKER_DIRS = new Set(['region', 'dim-1', 'dim1', 'dimensions', 'entities', 'poi']);

function sanitizeRelativeSubpath(value: string): string | null {
    const normalized = value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normalized || normalized.includes('\0')) return null;
    const parts = normalized.split('/').filter(part => part !== '' && part !== '.');
    if (parts.length === 0 || parts.includes('..')) return null;
    return parts.join('/');
}

function parseLevelName(propertiesContent: string): string | null {
    for (const line of propertiesContent.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
        const match = /^level-name\s*[:=]\s*(.+)$/i.exec(trimmed);
        if (match) {
            return sanitizeRelativeSubpath(match[1]);
        }
    }
    return null;
}

function parseWorldContainer(bukkitContent: string): string | null {
    try {
        const parsed = YAML.parse(bukkitContent) as { settings?: { 'world-container'?: unknown } } | null;
        const raw = parsed?.settings?.['world-container'];
        if (typeof raw !== 'string') return null;
        const cleaned = sanitizeRelativeSubpath(raw);
        if (!cleaned) return null;
        const first = cleaned.split('/')[0].toLowerCase();
        if (NON_WORLD_FOLDERS.has(first)) return null;
        return cleaned;
    } catch {
        return null;
    }
}

async function isWorldDirectory(base: string, rel: string): Promise<boolean> {
    let entries;
    try {
        entries = await serverStorage.getDirectoryContents(`${base}/${rel}`);
    } catch {
        return false;
    }
    return entries.some(entry => {
        const lower = entry.basename.toLowerCase();
        return entry.type === 'file' ? WORLD_MARKER_FILES.has(lower) : WORLD_MARKER_DIRS.has(lower);
    });
}

/**
 * Discovers all world folders and their associated dimensions inside a server directory (relative POSIX paths).
 * Handles:
 *  - level-name from server.properties (default: 'world') and Bukkit splits (<name>_nether, <name>_the_end)
 *  - bukkit.yml settings.world-container subdirectories
 *  - extra/multi-world folders containing level.dat, DIM-1, DIM1, dimensions, region, entities, or poi
 *  - nested dimensions (vanilla/modded DIM-1, DIM1, MC 26.1+ dimensions/) are included when walking each world root
 */
export async function findWorldFolders(base: string): Promise<string[]> {
    let levelName = 'world';
    try {
        const props = (await serverStorage.getFileContents(`${base}/server.properties`)).toString('utf8');
        levelName = parseLevelName(props) ?? 'world';
    } catch {
        // server.properties may not exist yet
    }

    let worldContainer: string | null = null;
    try {
        const bukkit = (await serverStorage.getFileContents(`${base}/bukkit.yml`)).toString('utf8');
        worldContainer = parseWorldContainer(bukkit);
    } catch {
        // bukkit.yml is optional (only Bukkit/Paper/Spigot/Purpur)
    }

    const expectedNames = new Set([
        levelName.toLowerCase(),
        `${levelName}_nether`.toLowerCase(),
        `${levelName}_the_end`.toLowerCase(),
    ]);

    const found = new Set<string>();
    const scanRoots = worldContainer ? ['', worldContainer] : [''];

    // If level-name itself is a nested relative path (e.g. saves/myworld), check it and its Bukkit splits directly
    if (levelName.includes('/')) {
        for (const candidate of [levelName, `${levelName}_nether`, `${levelName}_the_end`]) {
            if (await isWorldDirectory(base, candidate)) found.add(candidate);
        }
    }

    for (const scanRoot of scanRoots) {
        let entries;
        try {
            entries = await serverStorage.getDirectoryContents(scanRoot ? `${base}/${scanRoot}` : base);
        } catch (error) {
            if (!scanRoot) throw error;
            continue;
        }

        for (const entry of entries) {
            if (entry.type !== 'directory') continue;
            const lower = entry.basename.toLowerCase();
            if (!scanRoot && NON_WORLD_FOLDERS.has(lower)) continue;
            if (lower === '.backups') continue;

            const rel = scanRoot ? `${scanRoot}/${entry.basename}` : entry.basename;
            if (expectedNames.has(lower) || await isWorldDirectory(base, rel)) {
                found.add(rel);
            }
        }
    }

    return [...found].sort((a, b) => a.localeCompare(b));
}

function shouldSkipFile(rel: string, name: string, raw: boolean): boolean {
    const lower = name.toLowerCase();
    // Never read Minecraft lock files or in-progress temp/backup files
    if (SKIPPED_FILES.has(lower) || /\.(lck|partial)$/i.test(lower)) return true;
    if (!raw && /\.(deleted|backup)\.\d+$/i.test(rel)) return true;
    if (!raw && isHiddenFromUsers(`/${rel}`) && lower !== 'paper-global.yml' && lower !== 'paper.yml') return true;
    return false;
}

async function* walk(base: string, raw: boolean, folder = ''): AsyncGenerator<{ rel: string; name: string; size: number }> {
    let entries;
    try {
        entries = await serverStorage.getDirectoryContents(folder ? `${base}/${folder}` : base);
    } catch (error) {
        // Propagate root errors so missing server folders fail cleanly; skip transient/unreadable subfolders
        if (!folder) throw error;
        console.warn(`[backup] skipping unreadable folder ${folder}:`, error instanceof Error ? error.message : error);
        return;
    }

    for (const entry of entries) {
        const rel = folder ? `${folder}/${entry.basename}` : entry.basename;
        if (entry.type === 'directory') {
            const lower = entry.basename.toLowerCase();
            if (lower === '.backups' || (!raw && !folder && SKIPPED_FOLDERS.has(lower))) continue;
            yield* walk(base, raw, rel);
        } else {
            if (shouldSkipFile(rel, entry.basename, raw)) continue;
            yield { rel, name: entry.basename, size: entry.size };
        }
    }
}

function waitForDrainOrClose(stream: PassThrough): Promise<void> {
    if (stream.destroyed || !stream.writableNeedDrain) return Promise.resolve();
    return new Promise((resolve) => {
        const cleanup = () => {
            stream.off('drain', onDone);
            stream.off('close', onDone);
            stream.off('error', onDone);
        };
        const onDone = () => {
            cleanup();
            resolve();
        };
        stream.once('drain', onDone);
        stream.once('close', onDone);
        stream.once('error', onDone);
    });
}

/**
 * Streams a zip of a server folder. Unless `raw` is set, everything that belongs to the proxy network is left out
 * or cleaned: forwarding secrets, BungeeGuard, Geyser and Floodgate with their keys, the proxy flags in the
 * configuration files and the logs.
 */
export function createBackupStream(base: string, options: BackupOptions = {}): Readable {
    const zip = new yazl.ZipFile();
    const out = new PassThrough();
    const raw = options.raw === true;
    const secrets = options.secrets ?? [];
    let closed = false;

    out.once('close', () => { closed = true; });
    (zip.outputStream as unknown as Readable).on('error', (error) => {
        if (!out.destroyed) out.destroy(error);
    });
    (zip.outputStream as unknown as Readable).pipe(out);

    void (async () => {
        try {
            const roots = options.scope === 'worlds'
                ? await findWorldFolders(base)
                : [''];

            if (options.scope === 'worlds' && roots.length === 0) {
                throw new Error('No world folders were found in this server. Start the server once to generate a world, or enable full-server backups for this server.');
            }

            for (const root of roots) {
                for await (const file of walk(base, raw, root)) {
                    if (closed || out.destroyed) return;

                    let data: Buffer;
                    try {
                        data = await serverStorage.getFileContents(`${base}/${file.rel}`);
                    } catch (error) {
                        // Never abort the whole zip mid-stream (which leaves it without an EOCD) if one file is locked or vanished
                        console.warn(`[backup] skipping unreadable file ${file.rel}:`, error instanceof Error ? error.message : error);
                        continue;
                    }

                    if (!raw) {
                        const cleaned = sanitizeForBackup(`/${file.rel}`, data);
                        if (cleaned === null) continue;
                        if (cleaned) data = cleaned;
                        if (secrets.length > 0 && file.size <= MAX_SCANNED_BYTES && TEXT_FILE.test(file.rel)) {
                            data = redactKnownSecrets(data, secrets);
                        }
                    }

                    if (closed || out.destroyed) return;
                    zip.addBuffer(data, file.rel, { compress: true });
                    await waitForDrainOrClose(out);
                }
            }

            if (!closed && !out.destroyed) {
                zip.end();
            }
        } catch (error) {
            if (!out.destroyed) out.destroy(error as Error);
        }
    })();

    return out;
}
