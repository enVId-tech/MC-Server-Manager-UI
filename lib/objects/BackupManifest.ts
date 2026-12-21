import pkg from 'mongoose';

/** Gzip-compressed snapshot manifest stored separately so Backup list queries stay lightweight and backup folders stay pure zip files. */
export interface IBackupManifest extends pkg.Document {
    /** Stringified _id of the owning Backup document */
    backupId: string;
    /** Gzipped JSON of SnapshotManifest */
    data: Buffer;
    createdAt: Date;
    updatedAt: Date;
}

const BackupManifestSchema = new pkg.Schema({
    backupId: { type: String, required: true, unique: true, index: true },
    data: { type: Buffer, required: true },
}, { timestamps: true });

const BackupManifest = pkg.models.backup_manifest || pkg.model<IBackupManifest>('backup_manifest', BackupManifestSchema);
export default BackupManifest;
