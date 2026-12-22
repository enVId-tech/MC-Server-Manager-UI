import pkg from 'mongoose';

/**
 * Limits and rules set by administrators for the whole installation. One document, key `platform`.
 */
export interface IPlatformSettings extends pkg.Document {
    key: string;
    /** Largest heap, in MB, a server gets from the automatic sizing */
    maxMemoryMb: number;
    /** Smallest heap a server gets */
    minMemoryMb: number;
    /** Heap of a plain server before plugins, mods and players are counted */
    baseMemoryMb: number;
    /** Extra heap for a modded server (Forge, NeoForge, Fabric, Quilt) */
    moddedExtraMb: number;
    /** Extra heap for a modpack */
    modpackExtraMb: number;
    perPluginMb: number;
    perModMb: number;
    /** Heap for every player above the first ten */
    perPlayerMb: number;
    /** Containers stop being restarted after this many failed starts in a row */
    maxStartFailures: number;
    /** 1 pulls newer images and recreates containers that run an older one, 0 leaves them alone */
    autoUpdateImages: number;
    /** Hours of the day (server time) in which containers may be recreated for an update */
    updateWindowStart: number;
    updateWindowEnd: number;
    /** How new server folders are named: the unique id, or the server's own name. Set by administrators for everyone */
    folderNaming: 'uuid' | 'name';
    /** Users may not run commands that move players to another server (server, send, transfer ...). Administrators still can */
    blockServerSwitching: boolean;
    /** Automatic backups for every server that has no policy of its own */
    backupEnabled: boolean;
    /** Hours between two automatic backups */
    backupIntervalHours: number;
    /** Automatic backups kept per server; older ones are deleted */
    backupKeep: number;
    /** Store backups as incremental snapshots (default true) or standalone full zips (false) */
    backupIncremental: boolean;
    /** Global default incremental backup engine: 'binary-diff' (1), 'chunk-dedup' (2), or 'file-zip' (3, default) */
    backupEngine: 'binary-diff' | 'chunk-dedup' | 'file-zip';
    /** Default backup scheduling mode: fixed interval in hours or specific dates/times */
    backupScheduleMode: 'interval' | 'schedules';
    /** Specific times and dates for automatic backups when backupScheduleMode is 'schedules' */
    backupSchedules: Array<{
        time: string;
        repeat: 'daily' | 'weekly' | 'monthly' | 'date';
        daysOfWeek?: number[];
        daysOfMonth?: number[];
        date?: string;
    }>;
    /** Keys of found servers that administrators chose not to add to the dashboard */
    ignoredImportKeys: string[];
    /** Periodically sweep the network share to detect manually deleted server folders */
    shareSweepEnabled: boolean;
    /** Which system wins when a folder is missing on the share: the share (delete server) or the manager (keep/recreate) */
    shareSourceOfTruth: 'share' | 'manager';
}

const PlatformSettingsSchema = new pkg.Schema({
    key: { type: String, required: true, unique: true, default: 'platform' },
    maxMemoryMb: { type: Number, default: 8192, min: 512 },
    minMemoryMb: { type: Number, default: 1024, min: 256 },
    baseMemoryMb: { type: Number, default: 1024, min: 256 },
    moddedExtraMb: { type: Number, default: 1024, min: 0 },
    modpackExtraMb: { type: Number, default: 2048, min: 0 },
    perPluginMb: { type: Number, default: 24, min: 0 },
    perModMb: { type: Number, default: 40, min: 0 },
    perPlayerMb: { type: Number, default: 40, min: 0 },
    maxStartFailures: { type: Number, default: 5, min: 1, max: 50 },
    autoUpdateImages: { type: Number, default: 1, min: 0, max: 1 },
    updateWindowStart: { type: Number, default: 3, min: 0, max: 23 },
    updateWindowEnd: { type: Number, default: 5, min: 0, max: 24 },
    folderNaming: { type: String, enum: ['uuid', 'name'], default: 'uuid' },
    blockServerSwitching: { type: Boolean, default: false },
    backupEnabled: { type: Boolean, default: true },
    backupIntervalHours: { type: Number, default: 3, min: 5 / 60, max: 1440 },
    backupKeep: { type: Number, default: 8, min: 1, max: 100 },
    backupIncremental: { type: Boolean, default: true },
    backupEngine: { type: String, enum: ['binary-diff', 'chunk-dedup', 'file-zip'], default: 'binary-diff' },
    backupScheduleMode: { type: String, enum: ['interval', 'schedules'], default: 'interval' },
    backupSchedules: { type: [pkg.Schema.Types.Mixed], default: [] },
    ignoredImportKeys: { type: [String], default: [] },
    shareSweepEnabled: { type: Boolean, default: true },
    shareSourceOfTruth: { type: String, enum: ['share', 'manager'], default: 'share' },
}, { timestamps: true });

const PlatformSettings = pkg.models.platformsettings || pkg.model<IPlatformSettings>('platformsettings', PlatformSettingsSchema);
export default PlatformSettings;
