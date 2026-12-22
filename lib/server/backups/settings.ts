import dbConnect from '@/lib/db/dbConnect';
import PlatformSettings from '@/lib/objects/PlatformSettings';
import type { IServer } from '@/lib/objects/Server';
import { cleanSchedules, type BackupScheduleMode, type BackupScheduleRule } from './schedule';

export type BackupEngine = 'binary-diff' | 'chunk-dedup' | 'file-zip';
export type ServerBackupEngineSetting = 'default' | BackupEngine;

export const BACKUP_ENGINE_LABELS: Record<BackupEngine, string> = {
    'binary-diff': '1. Binary diffs (byte-level patches)',
    'chunk-dedup': '2. Chunk deduplication (content-defined blocks)',
    'file-zip': '3. File-level incremental zips',
};

/** Default interval and retention per backup engine. */
export const ENGINE_DEFAULT_SCHEDULES: Record<BackupEngine, { intervalHours: number; keep: number }> = {
    'binary-diff': { intervalHours: 3, keep: 8 },
    'chunk-dedup': { intervalHours: 6, keep: 4 },
    'file-zip': { intervalHours: 24, keep: 1 },
};

export interface BackupDefaults {
    enabled: boolean;
    intervalHours: number;
    keep: number;
    /** Use incremental snapshots (default true) or save each backup wholly as a standalone zip (false) */
    incremental: boolean;
    /** Default incremental snapshot engine: 'binary-diff' (1, default), 'chunk-dedup' (2), or 'file-zip' (3) */
    engine: BackupEngine;
    /** Whether default automatic backups use fixed hour intervals or specific times/dates */
    scheduleMode: BackupScheduleMode;
    /** Specific schedule rules used when scheduleMode === 'schedules' */
    schedules: BackupScheduleRule[];
}

/** Minimum backup interval: 5 minutes (5 / 60 hours). Maximum: 2 months (60 days = 1440 hours). */
export const BACKUP_LIMITS = { intervalHours: { min: 5 / 60, max: 1440 }, keep: { min: 1, max: 100 } } as const;

const FALLBACK: BackupDefaults = {
    enabled: true,
    intervalHours: ENGINE_DEFAULT_SCHEDULES['binary-diff'].intervalHours,
    keep: ENGINE_DEFAULT_SCHEDULES['binary-diff'].keep,
    incremental: true,
    engine: 'binary-diff',
    scheduleMode: 'interval',
    schedules: [],
};

function clamp(value: unknown, min: number, max: number, fallback: number): number {
    const number = Math.round(Number(value));
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function clampHours(value: unknown, min: number, max: number, fallback: number): number {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    const clamped = Math.min(max, Math.max(min, number));
    return Math.round(clamped * 10000) / 10000;
}

function toBoolean(value: unknown): boolean {
    return value === true || value === 'true' || value === 1 || value === '1';
}

function normalizeScheduleMode(value: unknown): BackupScheduleMode | null {
    if (value === 'interval' || value === 'schedules') return value;
    return null;
}

export function normalizeEngine(value: unknown): BackupEngine | null {
    if (value === 'binary-diff' || value === 'chunk-dedup' || value === 'file-zip') return value;
    return null;
}

export function normalizeServerEngine(value: unknown): ServerBackupEngineSetting | null {
    if (value === 'default') return 'default';
    return normalizeEngine(value);
}

/** The backup rules every server follows unless an administrator gave it its own */
export async function getBackupDefaults(): Promise<BackupDefaults> {
    await dbConnect();
    const settings = await PlatformSettings.findOne(
        { key: 'platform' },
        'backupEnabled backupIntervalHours backupKeep backupIncremental backupEngine backupScheduleMode backupSchedules',
    ).lean<{
        backupEnabled?: boolean;
        backupIntervalHours?: number;
        backupKeep?: number;
        backupIncremental?: boolean;
        backupEngine?: BackupEngine;
        backupScheduleMode?: BackupScheduleMode;
        backupSchedules?: BackupScheduleRule[];
    }>();
    const engine = normalizeEngine(settings?.backupEngine) ?? FALLBACK.engine;
    const enginePreset = ENGINE_DEFAULT_SCHEDULES[engine];
    return {
        enabled: settings?.backupEnabled ?? FALLBACK.enabled,
        intervalHours: settings?.backupIntervalHours ?? enginePreset.intervalHours,
        keep: settings?.backupKeep ?? enginePreset.keep,
        incremental: settings?.backupIncremental ?? FALLBACK.incremental,
        engine,
        scheduleMode: settings?.backupScheduleMode === 'schedules' ? 'schedules' : 'interval',
        schedules: cleanSchedules(settings?.backupSchedules) ?? [],
    };
}

export async function setBackupDefaults(
    update: Partial<{
        enabled: unknown;
        intervalHours: unknown;
        keep: unknown;
        incremental: unknown;
        engine: unknown;
        scheduleMode: unknown;
        schedules: unknown;
    }>,
): Promise<void> {
    await dbConnect();
    const set: Record<string, unknown> = {};
    if (update.enabled !== undefined) set.backupEnabled = toBoolean(update.enabled);
    if (update.intervalHours !== undefined) set.backupIntervalHours = clampHours(update.intervalHours, BACKUP_LIMITS.intervalHours.min, BACKUP_LIMITS.intervalHours.max, FALLBACK.intervalHours);
    if (update.keep !== undefined) set.backupKeep = clamp(update.keep, BACKUP_LIMITS.keep.min, BACKUP_LIMITS.keep.max, FALLBACK.keep);
    if (update.incremental !== undefined) set.backupIncremental = toBoolean(update.incremental);
    if (update.engine !== undefined) {
        const engine = normalizeEngine(update.engine);
        if (!engine) throw new Error('Backup engine must be binary-diff, chunk-dedup, or file-zip.');
        set.backupEngine = engine;
        if (update.intervalHours === undefined) set.backupIntervalHours = ENGINE_DEFAULT_SCHEDULES[engine].intervalHours;
        if (update.keep === undefined) set.backupKeep = ENGINE_DEFAULT_SCHEDULES[engine].keep;
    }
    if (update.scheduleMode !== undefined) {
        const mode = normalizeScheduleMode(update.scheduleMode);
        if (mode) set.backupScheduleMode = mode;
    }
    if (update.schedules !== undefined) {
        const schedules = cleanSchedules(update.schedules);
        if (!schedules) throw new Error('One or more backup schedule entries are invalid.');
        set.backupSchedules = schedules;
    }
    if (Object.keys(set).length > 0) await PlatformSettings.updateOne({ key: 'platform' }, { $set: set }, { upsert: true });
}

export type BackupScope = 'worlds' | 'full';

export interface EffectiveBackupPolicy extends BackupDefaults {
    /** Where the rule comes from */
    source: 'default' | 'custom' | 'off';
    /** What is backed up for this server: 'worlds' (default) or 'full' (enabled per server by an admin) */
    scope: BackupScope;
}

export function normalizeScope(value: unknown): BackupScope | null {
    if (value === 'worlds' || value === 'full') return value;
    return null;
}

/** What applies to one server: its own policy when it has one, otherwise the platform default. Scope always defaults to 'worlds'. */
export function effectivePolicy(server: Pick<IServer, 'backupPolicy'>, defaults: BackupDefaults): EffectiveBackupPolicy {
    const policy = server.backupPolicy;
    const scope: BackupScope = policy?.scope === 'full' ? 'full' : 'worlds';
    const incremental = defaults.incremental;
    const explicitEngine = normalizeEngine(policy?.engine);
    const engine: BackupEngine = explicitEngine ?? defaults.engine;
    const enginePreset = explicitEngine && explicitEngine !== defaults.engine
        ? ENGINE_DEFAULT_SCHEDULES[explicitEngine]
        : { intervalHours: defaults.intervalHours, keep: defaults.keep };

    if (policy?.mode === 'off') {
        return {
            enabled: false,
            intervalHours: enginePreset.intervalHours,
            keep: enginePreset.keep,
            incremental,
            engine,
            scheduleMode: defaults.scheduleMode,
            schedules: defaults.schedules,
            source: 'off',
            scope,
        };
    }
    if (policy?.mode === 'custom') {
        const scheduleMode: BackupScheduleMode = policy.scheduleMode === 'schedules' ? 'schedules' : 'interval';
        return {
            enabled: true,
            intervalHours: clampHours(policy.intervalHours, BACKUP_LIMITS.intervalHours.min, BACKUP_LIMITS.intervalHours.max, enginePreset.intervalHours),
            keep: clamp(policy.keep, BACKUP_LIMITS.keep.min, BACKUP_LIMITS.keep.max, enginePreset.keep),
            incremental,
            engine,
            scheduleMode,
            schedules: cleanSchedules(policy.schedules) ?? [],
            source: 'custom',
            scope,
        };
    }
    return {
        ...defaults,
        intervalHours: enginePreset.intervalHours,
        keep: enginePreset.keep,
        engine,
        source: 'default',
        scope,
    };
}

/** Normalises a policy sent by an administrator. Preserves omitted fields from `existing` when toggling scope, engine, or schedule independently. */
export function cleanPolicy(
    input: {
        mode?: unknown;
        intervalHours?: unknown;
        keep?: unknown;
        scope?: unknown;
        engine?: unknown;
        scheduleMode?: unknown;
        schedules?: unknown;
    },
    existing?: IServer['backupPolicy'],
): NonNullable<IServer['backupPolicy']> | null {
    const hasScope = input.scope !== undefined;
    const parsedScope = hasScope ? normalizeScope(input.scope) : null;
    if (hasScope && !parsedScope) return null;

    const hasEngine = input.engine !== undefined;
    const parsedEngine = hasEngine ? normalizeServerEngine(input.engine) : null;
    if (hasEngine && !parsedEngine) return null;

    const hasScheduleMode = input.scheduleMode !== undefined;
    const parsedScheduleMode = hasScheduleMode ? normalizeScheduleMode(updateValue(input.scheduleMode)) : null;
    if (hasScheduleMode && !parsedScheduleMode) return null;

    const hasSchedules = input.schedules !== undefined;
    const parsedSchedules = hasSchedules ? cleanSchedules(input.schedules) : null;
    if (hasSchedules && !parsedSchedules) return null;

    const scope: BackupScope = parsedScope ?? (existing?.scope === 'full' ? 'full' : 'worlds');
    const engine: ServerBackupEngineSetting = parsedEngine ?? (normalizeServerEngine(existing?.engine) ?? 'default');
    const mode = input.mode ?? existing?.mode ?? 'default';

    if (mode === 'default' || mode === 'off') {
        return { mode, scope, ...(engine !== 'default' ? { engine } : {}) };
    }
    if (mode !== 'custom') return null;

    const scheduleMode: BackupScheduleMode = parsedScheduleMode ?? (existing?.scheduleMode === 'schedules' ? 'schedules' : 'interval');
    const schedules: BackupScheduleRule[] = parsedSchedules ?? (cleanSchedules(existing?.schedules) ?? []);

    return {
        mode: 'custom',
        intervalHours: clampHours(input.intervalHours ?? existing?.intervalHours, BACKUP_LIMITS.intervalHours.min, BACKUP_LIMITS.intervalHours.max, 24),
        keep: clamp(input.keep ?? existing?.keep, BACKUP_LIMITS.keep.min, BACKUP_LIMITS.keep.max, 7),
        scope,
        ...(engine !== 'default' ? { engine } : {}),
        scheduleMode,
        schedules,
    };
}

function updateValue(value: unknown): unknown {
    return value;
}
