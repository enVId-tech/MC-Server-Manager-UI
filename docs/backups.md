# Automatic backups

Every server is backed up automatically. Users can download any backup of their servers; only administrators, in the admin panel, decide how often backups run and how many are kept, and make or delete them.

## What users see

Open a server and choose the **Backups** tab.

- The rule the server follows ("every day, the newest 7 are kept"), whether it backs up **Worlds and dimensions only** or the **Entire server**, the time of the last backup, and when the next one is due.
- The list of backups with their date, scope (**Worlds only** or **Full server**), size, and whether they were made automatically or by an administrator.
- A **Download** button on every backup. The download is a zip of the backed-up folders.

For **regular users**, the tab is download-only: users cannot change the schedule, change backup scope, make a backup by hand, or delete backups. **Administrators** see schedule, scope, and a dedicated **Run backup now** section inside the server's **Backups** tab and in **Admin → Backups**, and can trigger manual backups (choosing **Incremental snapshot**, **Base snapshot**, or **Full standalone backup**) or change settings for any server at any time—even when that server's automatic backup job is turned off. Admins can delete **Base** snapshots (rolling forward into any dependent snapshot), **manual incremental** snapshots (merging their changes into the previous snapshot and re-linking newer ones), and standalone **Full** backups. Automatic incremental (`delta`) snapshots cannot be deleted manually. The **Backup** button on the server page still downloads the server as it is right now.

## What is included (worlds only by default)

By default, every backup (both automatic and manual) only backs up **worlds and their associated dimensions**, not the whole server:

- The main world from `server.properties` (`level-name`, default `world`) and Bukkit/Paper/Spigot/Purpur split dimensions (`<name>_nether`, `<name>_the_end`).
- Any nested dimension folders inside a world (`DIM-1`, `DIM1`, `dimensions/` for MC 26.1+, datapacks, and modded dimensions).
- Additional/multi-world folders (folders containing `level.dat` / `level.dat_old` or dimension markers such as `region`, `DIM-1`, `DIM1`, `dimensions`, `entities`, `poi`), including worlds stored inside `bukkit.yml`'s `settings.world-container` directory.
- Server binaries, `plugins/`, `mods/`, `config/`, `logs/`, `cache/`, and `backups/` are left out.

To back up the **entire server** (worlds plus plugins, mods, configs, and server files), an administrator must explicitly enable **Entire server** on a **server-by-server basis**—in **Admin → Backups → Manage** or in the server's own **Backups** tab. Enabling full-server backups for one server never changes any other server.

Administrators can also pick a one-off scope (**Run now: worlds only** or **Run now: full server**) when triggering a manual backup.

If a world-only backup runs on a server that has no world folders yet (for example, before its first start), it fails with a message explaining that no world folders were found.

## What a backup leaves out

Full-server backups (and any text files inside a world-only backup) never contain anything that belongs to the proxy network or the platform:

- forwarding secrets, `velocity.toml`, BungeeGuard, Geyser and Floodgate files and keys, and the forwarding mods' configs,
- the proxy settings inside `paper-global.yml`, `spigot.yml` and `server.properties` are switched back to normal (`online-mode`, `bungeecord`, `velocity` enabled) and the RCON password and bind address are blanked,
- the `logs` and `cache` folders, because logs show proxy addresses.

On top of that, the manager looks for the **actual secrets** of this installation (the forwarding secret of every proxy and the server's RCON password) in every text file (`.yml`, `.properties`, `.toml`, `.json`, `.txt`, `.conf` and similar, up to 5 MB) and blanks them wherever they appear, for example in a plugin's config where someone pasted a secret. Jars, worlds and other binary files are copied as they are.

> [!NOTE]
> A backup is meant to be shared and restored safely, not to rebuild the proxy hookup. After restoring files, the manager's **Network** tab sets the forwarding up again.

## Rules (administrators)

Backup rules and per-server scopes can be changed in **Admin → Backups** or directly in a server's **Backups** tab (admin-only controls).

### The default for all servers

The **Default rule** card applies to every server without a rule of its own:

| Setting | Default | Meaning |
| --- | --- | --- |
| **Back up servers automatically** | on | Turns the schedule on or off for all servers that follow the default. |
| **Use incremental snapshots** | on | Stores a base snapshot once, then only changed files after that (stitched together automatically on download). Turn off to save every backup wholly as a standalone zip. |
| **Default snapshot engine** | **1. Binary diffs** | Sets the default engine and its recommended schedule: **1. Binary diffs** (`every 3h`, keep `8`), **2. Chunk deduplication** (`every 6h`, keep `4`), or **3. File-level incremental zips** (`every 24h`, keep `1`). |
| **Schedule timing** | Every 3 hours | Choose fixed intervals (from **5 minutes** up to **2 months / 60 days / 1440 hours**) or **Specific times and dates** (multiple **Daily**, **Weekly**, **Monthly**, and one-time **Specific date** rules, in server local time). |
| **Automatic backups kept** | 8 | The newest this many automatic backups per server stay; older ones are deleted. |

There is no global toggle to force full-server backups: every server defaults to **Worlds and dimensions only** until an administrator enables **Entire server** on that specific server.

### A rule and scope for one server

The **Servers** table lists every server with the rule it follows, its scope (**Worlds only** or **Full server**), its last backup, and how many backups it has. **Manage** opens one server (the same controls appear inside the server's **Backups** tab for administrators), where you choose:

- **Follow the default**,
- **Its own interval and number of copies**, for example every 6 hours keeping 12 for a busy server, or weekly keeping 4 for a quiet one,
- **No automatic backups**.

And independently of the schedule mode, you choose **What is backed up**:

- **Worlds and dimensions only (default)**, or
- **Entire server (plugins, mods, configs, worlds)**.

A server's rule and scope only apply to that server and do not change any other server or the default.

### Back up now, download and delete

In **Admin → Backups** (both the quick **Back up now** button on each table row and the **Manage** panel) or in a server's own **Backups** tab, administrators can trigger a backup immediately for **any server at any time**—regardless of whether its automatic backup job is enabled, paused, set to **No automatic backups**, or `BACKGROUND_JOBS=false`. In the **Run backup now** section, administrators can pick the **Backup type** (**Incremental snapshot** by default, automatically falling back to a **Base snapshot** when no compatible chain exists; **Base snapshot** to start a fresh chain; or **Full standalone backup**) and **Backup scope** (**worlds only** or **full server**). Administrators can download any backup and delete **Base** snapshots (rolling forward into any dependent delta first), **manual incremental** snapshots (merging their changed data into the previous snapshot and re-linking any newer child snapshot to it), or standalone **Full** backups. Automatic incremental (`delta`) snapshots cannot be deleted manually and are trimmed automatically by the retention limit. Backups made by hand are never deleted automatically. When a server's rule keeps fewer copies than it has, the oldest automatic ones are removed.

## Snapshot storage engines (1, 2, and 3)

Administrators can choose which incremental snapshot engine to use **globally** (**Admin → Backups → Default rule**) and override it **per server** (**Admin → Backups → Manage** or the server's **Backups** tab):

| Option | Engine | Default schedule | How it stores changes |
| --- | --- | --- | --- |
| **1. Binary diffs** *(default)* | `binary-diff` | Every **3 hours**, keep **8** | Stores modified files as compact byte-level `MCDP` binary patches (`<file>.mcdp`) verified with SHA-256 (falls back to storing the file whole when a patch is not smaller). Great for large `.mca` region files where only a few chunks changed. |
| **2. Chunk deduplication** | `chunk-dedup` | Every **6 hours**, keep **4** | Splits files into variable-size content-defined chunks (Gear rolling hash, ~8 KB average), zlib-compresses each unique chunk once inside a shared `.chunks/` store, and records each snapshot as an independent chunk recipe manifest. Automatically garbage-collects unreferenced chunks on deletion/pruning and deduplicates identical data across snapshots and servers. |
| **3. File-level incremental zips** | `file-zip` | Every **24 hours**, keep **1** | Stores a full `Base` zip once, then `Snapshot` zips containing only files added or modified since the previous snapshot. |

All three engines are interchangeable at download time: downloading **any** backup always streams a standard complete `.zip` file, and existing backups remain downloadable and prunable when you switch engines globally or per server.

## How incremental snapshots work

By default (**Use incremental snapshots** is **on** in **Admin → Backups → Default rule**), backups are stored as a ZFS-style **incremental snapshot chain** instead of recreating and storing a full copy of the world every time. Administrators can turn this toggle **off** inside the website at any time to switch back to saving each backup wholly as a standalone zip:

- Existing incremental snapshot chains remain downloadable and safely prunable even after turning snapshots off.
- When snapshots are turned back on, the next backup after a standalone zip starts a fresh **Base** chain.

1. **Base snapshot (`Base`)**: The first backup in a chain stores a full snapshot zip of all included files.
2. **Incremental snapshots (`Snapshot`)**: Every subsequent backup only stores the files that were **added or modified** since the previous snapshot, plus a record of any deleted files.
   - Large unchanged files (64 KB and bigger, such as untouched `.mca` region files) skip re-reading, re-hashing, and re-compressing when their size and modification time are unchanged.
   - Small critical files (under 64 KB, such as `level.dat`, `playerdata`, and configs) are always SHA-256 hashed so even same-millisecond changes are captured.
   - Manifests are stored gzip-compressed in MongoDB (`backup_manifest`) so the backup directory contains only `.zip` files.
3. **Rolling forward on deletion / retention limit**: When the oldest base snapshot is pruned (or deleted manually), its zip is folded into the next snapshot in the chain—overlaying the next snapshot's changes and applying its deletions—so the next snapshot becomes the new **Base**. Deleting a middle snapshot folds it into its immediate child the same way, so no later snapshot ever loses a file or deletion. Old backups are only removed **after** the merged zip and manifest are safely saved.
4. **Downloading**: Downloading a **Base** (or legacy **Full**) backup streams the zip straight from storage. Downloading an **Incremental** snapshot stitches together `[base, ..., snapshot]` into one complete downloadable zip on the fly.
5. **Separate chains by scope and storage root**: Switching a server between **Worlds only** and **Full server** (or switching between default storage and a custom `BACKUP_PATH`) starts a fresh base chain without mixing or breaking older snapshots. Legacy backups created before incremental snapshots remain standalone downloadable **Full** backups.

## How it runs

A job inside the app checks every minute which servers are due: the time since the last backup is at least the interval (or a scheduled time/date has passed). At most two backups are started per check, so many servers do not all read the disk at once, and a server that has never been backed up is due straight away. If a backup fails, the reason is shown to administrators in the Backups tab and it is tried again after at most an hour.

While a **running** server is copied, the manager asks it (through RCON) to save its world and stop writing (`save-off` and `save-all flush`), and lets it write again (`save-on`) when the zip is complete. A server without RCON is copied as it is, which can catch a chunk mid-write, so such servers are best stopped when they matter.

## Where backups are stored

By default, backups are zip files in your server storage, in `<base path>/.backups/<server id>/`, next to the owner folders and **not inside any server folder**, so a backup never contains other backups and users cannot browse or edit them in the Files tab.

- With **local storage** (or a custom `BACKUP_PATH`) a backup is written as a stream, so large worlds do not fill memory.
- With **WebDAV** and no custom `BACKUP_PATH`, the whole zip is held in memory first, and a backup above 1 GB fails with a message. Set `BACKUP_PATH` to a mounted local volume (or use local storage) for large servers.

### Custom backup directory (for example a separate TrueNAS dataset)

To store backups on a different disk, folder, or TrueNAS dataset, mount it into the app container in `docker-compose.yml` and set `BACKUP_PATH` to match the container path:

```yaml
services:
  mc-server-creator:
    volumes:
      - ./mc-server-creator:/data
      # Separate dataset for backups (adjust the host path for your TrueNAS pool/dataset)
      - /mnt/tank/backups:/data/backups
    environment:
      MONGODB_URI: mongodb://mongo:27017/minecraft-server-creator
      # Must match the container path on the right side of the volume mount above
      BACKUP_PATH: /data/backups
      # Keep the original directory structure inside BACKUP_PATH (default: "true").
      # Set to "false" to store every server's backups directly in one flat folder.
      BACKUP_PRESERVE_STRUCTURE: "true"
```

- `BACKUP_PATH` must be an absolute path inside the container and must not be the filesystem root (`/`).
- Leave `BACKUP_PATH` unset or commented out to keep backups inside your default server storage (`<base path>/.backups/`).
- Relative backup paths are stored against `BACKUP_PATH`, so if you later move the dataset and update only the host side of the volume mount, existing backup records keep working without a database migration.
- Symbolic links that resolve outside `BACKUP_PATH` (or `LOCAL_STORAGE_PATH`) and `..` path traversal are rejected.
- Administrators can see the active backup location and directory mode at the top of **Admin → Backups**.

### Directory structure switch (`BACKUP_PRESERVE_STRUCTURE`)

| Setting | Default | Resulting layout |
| --- | --- | --- |
| `BACKUP_PRESERVE_STRUCTURE=true` | **on** (default) | Preserves the original backup directory structure (`<base path>/.backups/<server id>/<timestamp>-<kind>.zip`), even when `BACKUP_PATH` points to a different folder or dataset. |
| `BACKUP_PRESERVE_STRUCTURE=false` | off | Flat single-folder mode: every server's backups go directly inside one folder (`<BACKUP_PATH>/<server id>-<timestamp>-<kind>.zip`, or `<base path>/.backups/<server id>-<timestamp>-<kind>.zip` when `BACKUP_PATH` is unset). |

Accepted values to turn it off are `false`, `0`, `no`, and `off` (case-insensitive).

Even in flat single-folder mode, every backup file is prefixed with its server ID and recorded in MongoDB under its own `serverId` and `ownerEmail`, so each server only lists, downloads, prunes, and deletes its own backups.

> [!NOTE]
> Switching `BACKUP_PATH` or `BACKUP_PRESERVE_STRUCTURE` only affects **new** backups. Existing backup records keep their recorded location and relative path, so they remain downloadable and deletable as long as their configured root is still mounted. In flat mode, deleting a server removes only that server's backup files and never deletes the shared backup folder.

> [!WARNING]
> Without `BACKUP_PATH`, backups live on the same storage as the servers. They protect against mistakes, not against losing the disk. Mount `BACKUP_PATH` on a separate dataset/disk or copy the backup folder somewhere else if you need disk-failure protection.

## Deleting a server

When a server is deleted and its files are deleted too (`DELETE_SERVER_FOLDERS=true`, or the server was imported), its backups are deleted with it. If folders are only renamed with a `DELETED_` prefix, the backups stay.

## Restoring and rolling back

### One-click differential rollback

All users (server owners and administrators) can roll a server back directly from any backup using the **Roll back** button (on the server's **Backups** tab or in **Admin → Backups → Manage**):

1. A confirmation dialog warns that the server will shut down, lists how many newer incremental backups after that point will be **permanently deleted**, and confirms that the action cannot be undone.
2. The server container is stopped cleanly before any files are touched.
3. **Differential restore** compares the live server files against the target backup (using size/`mtimeMs`/SHA-256 for snapshot manifests or CRC32 for standalone full zips):
   - **Unchanged files are skipped** and never rewritten or deleted.
   - Only modified or missing files are restored (works across all three engines: **Binary diffs**, **Chunk deduplication**, and **File-level incremental zips**, plus legacy standalone **Full** backups).
   - Only extra files added after that backup (within the backup's scope—world folders only for `Worlds`, or server files excluding protected/proxy files for `Full server`) are removed.
4. All newer incremental snapshots after the rollback point are permanently deleted (and unreferenced chunks are garbage-collected for `chunk-dedup`).
5. The server container is started again automatically.

### Manual restore

You can also restore manually: download the backup and unzip it. A world can be put back with the **World** tab (see [Worlds](/docs/worlds)); other files can be uploaded in the **Files** tab when uploads are on for the server.

## Turning it off

Switch **Back up servers automatically** off in **Admin → Backups** to stop every server that follows the default, or give single servers the rule **No automatic backups**. Set `BACKGROUND_JOBS=false` to turn off all background jobs, including this one.
