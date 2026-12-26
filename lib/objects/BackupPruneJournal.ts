import pkg from 'mongoose';

export type PruneJournalStatus = 'preparing' | 'merged-files' | 'updated-child' | 'committing';

/**
 * Durable transaction journal for an in-progress backup prune merge.
 * Written before mutating `child` so that any shutdown, interruption, or hard crash can safely
 * reverse an unfinished merge (or finalize cleanup if `parent` was already committed deleted).
 */
export interface IBackupPruneJournal extends pkg.Document {
    serverId: string;
    /** The backup being pruned (parent). Commit point = deleting this document from `backups`. */
    parentId: string;
    parentPath: string;
    parentLocation: 'storage' | 'custom';
    /** The child backup that `parent` is being folded into. */
    childId: string;
    childPath: string;
    childLocation: 'storage' | 'custom';
    /** Pre-merge Backup fields for `child` so rollback restores it verbatim. */
    childOriginalSnapshotType: 'base' | 'delta' | 'full';
    childOriginalParentId: string | null;
    childOriginalSizeBytes: number;
    childOriginalChangedFiles?: number | null;
    childOriginalDeletedFiles?: number | null;
    /** Serialized (gzipped) original BackupManifest for `child`. */
    childOriginalManifest: Buffer;
    /** Path of the temporary `.merge.partial` output file, if local. */
    partialPath?: string | null;
    /** Path of the pre-merge backup copy/hardlink of `child.zip` (`.prune.bak`), if local. */
    backupCopyPath?: string | null;
    status: PruneJournalStatus;
    createdAt: Date;
    updatedAt: Date;
}

const BackupPruneJournalSchema = new pkg.Schema({
    serverId: { type: String, required: true, index: true },
    parentId: { type: String, required: true, index: true },
    parentPath: { type: String, required: true },
    parentLocation: { type: String, enum: ['storage', 'custom'], default: 'storage' },
    childId: { type: String, required: true },
    childPath: { type: String, required: true },
    childLocation: { type: String, enum: ['storage', 'custom'], default: 'storage' },
    childOriginalSnapshotType: { type: String, enum: ['base', 'delta', 'full'], required: true },
    childOriginalParentId: { type: String, default: null },
    childOriginalSizeBytes: { type: Number, required: true },
    childOriginalChangedFiles: { type: Number, required: false },
    childOriginalDeletedFiles: { type: Number, required: false },
    childOriginalManifest: { type: Buffer, required: true },
    partialPath: { type: String, default: null },
    backupCopyPath: { type: String, default: null },
    status: {
        type: String,
        enum: ['preparing', 'merged-files', 'updated-child', 'committing'],
        default: 'preparing',
    },
}, { timestamps: true });

const BackupPruneJournal =
    pkg.models.backupPruneJournal ||
    pkg.model<IBackupPruneJournal>('backupPruneJournal', BackupPruneJournalSchema);

export default BackupPruneJournal;
