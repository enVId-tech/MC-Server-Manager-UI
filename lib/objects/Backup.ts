import pkg from 'mongoose';

export type BackupSnapshotType = 'base' | 'delta' | 'full';
export type BackupEngineType = 'binary-diff' | 'chunk-dedup' | 'file-zip';

/** One backup zip of a server. The file itself is in the storage, see lib/server/backups/service.ts */
export interface IBackup extends pkg.Document {
    /** uniqueId of the server */
    serverId: string;
    serverName: string;
    /** Email of the server's owner at the time, so a user only lists their own */
    ownerEmail: string;
    /** 'auto' by the schedule, 'manual' made by an administrator */
    kind: 'auto' | 'manual';
    /** What this backup contains: 'worlds' (worlds & dimensions only) or 'full' (entire server) */
    scope?: 'worlds' | 'full';
    /**
     * Snapshot storage type:
     *  - 'base': complete root snapshot of a chain
     *  - 'delta': incremental snapshot storing only files added/changed since `parentId`
     *  - 'full': legacy standalone zip created before incremental snapshots
     */
    snapshotType?: BackupSnapshotType;
    /** Storage engine used to persist this backup */
    engine?: BackupEngineType;
    /** Stringified _id of the parent snapshot when snapshotType is 'delta' */
    parentId?: string | null;
    fileName: string;
    /** Storage path of the zip (relative to BACKUP_PATH when location is 'custom', otherwise virtual storage path) */
    path: string;
    /** Where the backup file is stored: default server storage or custom BACKUP_PATH volume */
    location?: 'storage' | 'custom';
    /** Actual zip size stored on disk */
    sizeBytes: number;
    /** Full logical uncompressed size when reconstructed (equals snapshot content sum) */
    totalSizeBytes?: number;
    /** Total file count in the reconstructed snapshot */
    fileCount?: number;
    /** Number of files added or modified in this snapshot's zip */
    changedFiles?: number;
    /** Number of files deleted relative to the parent snapshot */
    deletedFiles?: number;
    /** When the backup began (wall-clock start time) */
    startedAt?: Date;
    /** When the backup finished writing and recording */
    finishedAt?: Date;
    createdAt: Date;
}

const BackupSchema = new pkg.Schema({
    serverId: { type: String, required: true, index: true },
    serverName: { type: String, required: true },
    ownerEmail: { type: String, required: true },
    kind: { type: String, enum: ['auto', 'manual'], default: 'auto' },
    scope: { type: String, enum: ['worlds', 'full'], default: 'full' },
    snapshotType: { type: String, enum: ['base', 'delta', 'full'], default: 'full' },
    engine: { type: String, enum: ['binary-diff', 'chunk-dedup', 'file-zip'], default: 'file-zip' },
    parentId: { type: String, default: null, index: true },
    fileName: { type: String, required: true },
    path: { type: String, required: true },
    location: { type: String, enum: ['storage', 'custom'], default: 'storage' },
    sizeBytes: { type: Number, default: 0 },
    totalSizeBytes: { type: Number, required: false },
    fileCount: { type: Number, required: false },
    changedFiles: { type: Number, required: false },
    deletedFiles: { type: Number, required: false },
    startedAt: { type: Date, required: false },
    finishedAt: { type: Date, required: false },
}, { timestamps: { createdAt: true, updatedAt: false } });

const Backup = pkg.models.backup || pkg.model<IBackup>('backup', BackupSchema);
export default Backup;
