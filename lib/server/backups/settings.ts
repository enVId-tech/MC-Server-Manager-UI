import dbConnect from '@/lib/db/dbConnect';
import PlatformSettings from '@/lib/objects/PlatformSettings';
import type { IServer } from '@/lib/objects/Server';
import { cleanSchedules, type BackupScheduleMode, type BackupScheduleRule } from './schedule';

export interface BackupDefaults {
    enabled: boolean;
    intervalHours: number;
    keep: number;
    /** Use incremental snapshots (default true) or save each backup wholly as a standalone zip (false) */
    incremental: boolean;
    /** Whether default automatic backups use fixed hour intervals or specific times/dates */
    scheduleMode: BackupScheduleMode;
    /** Specific schedule rules used when scheduleMode === 'schedules' */
    schedules: BackupScheduleRule[];
}

export const BACKUP_LIMITS = { intervalHours: { min: 1, max: 720 }, keep: { min: 1, max: 100 } } as const;

const FALLBACK: BackupDefaults = {
    enabled: true,
    intervalHours: 24,
    keep: 7,
    incremental: true,
    scheduleMode: 'interval',
    schedules: [],
};

function clamp(value: unknown, min: number, max: number, fallback: number): number {
    const number = Math.round(Number(value));
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function toBoolean(value: unknown): boolean {
    return value === true || value === 'true' || value === 1 || value === '1';
}

function normalizeScheduleMode(value: unknown): BackupScheduleMode | null {
    if (value === 'interval' || value === 'schedules') return value;
    return null;
}

/** The backup rules every server follows unless an administrator gave it its own */
export async function getBackupDefaults(): Promise<BackupDefaults> {
    await dbConnect();
    const settings = await PlatformSettings.findOne(
        { key: 'platform' },
        'backupEnabled backupIntervalHours backupKeep backupIncremental backupScheduleMode backupSchedules',
    ).lean<{
        backupEnabled?: boolean;
        backupIntervalHours?: number;
        backupKeep?: number;
        backupIncremental?: boolean;
        backupScheduleMode?: BackupScheduleMode;
        backupSchedules?: BackupScheduleRule[];
    }>();
    return {
        enabled: settings?.backupEnabled ?? FALLBACK.enabled,
        intervalHours: settings?.backupIntervalHours ?? FALLBACK.intervalHours,
        keep: settings?.backupKeep ?? FALLBACK.keep,
        incremental: settings?.backupIncremental ?? FALLBACK.incremental,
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
        scheduleMode: unknown;
        schedules: unknown;
    }>,
): Promise<void> {
    await dbConnect();
    const set: Record<string, unknown> = {};
    if (update.enabled !== undefined) set.backupEnabled = toBoolean(update.enabled);
    if (update.intervalHours !== undefined) set.backupIntervalHours = clamp(update.intervalHours, BACKUP_LIMITS.intervalHours.min, BACKUP_LIMITS.intervalHours.max, FALLBACK.intervalHours);
    if (update.keep !== undefined) set.backupKeep = clamp(update.keep, BACKUP_LIMITS.keep.min, BACKUP_LIMITS.keep.max, FALLBACK.keep);
    if (update.incremental !== undefined) set.backupIncremental = toBoolean(update.incremental);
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
    if (policy?.mode === 'off') {
        return {
            enabled: false,
            intervalHours: defaults.intervalHours,
            keep: defaults.keep,
            incremental,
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
            intervalHours: clamp(policy.intervalHours, BACKUP_LIMITS.intervalHours.min, BACKUP_LIMITS.intervalHours.max, defaults.intervalHours),
            keep: clamp(policy.keep, BACKUP_LIMITS.keep.min, BACKUP_LIMITS.keep.max, defaults.keep),
            incremental,
            scheduleMode,
            schedules: cleanSchedules(policy.schedules) ?? [],
            source: 'custom',
            scope,
        };
    }
    return { ...defaults, source: 'default', scope };
}

/** Normalises a policy sent by an administrator. Preserves omitted fields from `existing` when toggling scope or schedule independently. */
export function cleanPolicy(
    input: { mode?: unknown; intervalHours?: unknown; keep?: unknown; scope?: unknown; scheduleMode?: unknown; schedules?: unknown },
    existing?: IServer['backupPolicy'],
): NonNullable<IServer['backupPolicy']> | null {
    const hasScope = input.scope !== undefined;
    const parsedScope = hasScope ? normalizeScope(input.scope) : null;
    if (hasScope && !parsedScope) return null;

    const hasScheduleMode = input.scheduleMode !== undefined;
    const parsedScheduleMode = hasScheduleMode ? normalizeScheduleMode(input.scheduleMode) : null;
    if (hasScheduleMode && !parsedScheduleMode) return null;

    const hasSchedules = input.schedules !== undefined;
    const parsedSchedules = hasSchedules ? cleanSchedules(input.schedules) : null;
    if (hasSchedules && !parsedSchedules) return null;

    const scope: BackupScope = parsedScope ?? (existing?.scope === 'full' ? 'full' : 'worlds');
    const mode = input.mode ?? existing?.mode ?? 'default';

    if (mode === 'default' || mode === 'off') {
        return { mode, scope };
    }
    if (mode !== 'custom') return null;

    const scheduleMode: BackupScheduleMode = parsedScheduleMode ?? (existing?.scheduleMode === 'schedules' ? 'schedules' : 'interval');
    const schedules: BackupScheduleRule[] = parsedSchedules ?? (cleanSchedules(existing?.schedules) ?? []);

    return {
        mode: 'custom',
        intervalHours: clamp(input.intervalHours ?? existing?.intervalHours, BACKUP_LIMITS.intervalHours.min, BACKUP_LIMITS.intervalHours.max, 24),
        keep: clamp(input.keep ?? existing?.keep, BACKUP_LIMITS.keep.min, BACKUP_LIMITS.keep.max, 7),
        scope,
        scheduleMode,
        schedules,
    };
}
