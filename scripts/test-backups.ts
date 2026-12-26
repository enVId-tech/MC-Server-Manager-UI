#!/usr/bin/env npx tsx

/**
 * Builds a backup zip from a fake server folder and checks that no proxy secret, key or backend setting is in it,
 * and that the backup rules resolve as intended. Run with: npm run test:backups
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';

const SECRET = 'S3cretForwardingValue-xyz';
const RCON = 'rconPassw0rd-123';

async function main() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-test-'));
    process.env.STORAGE_BACKEND = 'local';
    process.env.LOCAL_STORAGE_PATH = root;
    const { createBackupStream, createChunkDedupSnapshot, createSnapshotStream, findWorldFolders, redactKnownSecrets } = await import('../lib/server/backup');
    const { applyDifferentialRestore, applyDifferentialRestoreFromZip, findSnapshotsAfter } = await import('../lib/server/backups/restore');
    const { applyBinaryPatch, createBinaryPatch, isBinaryPatch } = await import('../lib/server/backups/binaryDiff');
    const { chunkBuffer, createChunkDedupZipStream, garbageCollectChunks, reconstructFileFromChunks, storeChunk } = await import('../lib/server/backups/chunkStore');
    const {
        cleanSchedules,
        formatScheduleRule,
        getLatestScheduledOccurrence,
        getNextScheduledOccurrence,
    } = await import('../lib/server/backups/schedule');
    const { effectivePolicy, cleanPolicy } = await import('../lib/server/backups/settings');
    const {
        SMALL_FILE_HASH_BYTES,
        computeEffectiveManifest,
        createStitchedZipStream,
        deserializeManifest,
        extractBinaryBuffer,
        findChildSnapshot,
        mergeManifests,
        mergeSnapshotZipFiles,
        readFileFromChain,
        resolveChain,
        serializeManifest,
    } = await import('../lib/server/backups/snapshots');
    const { StreamingZipReader } = await import('../lib/server/backups/zipReader');
    const {
        assertBackupPathWithinRoot,
        buildBackupTarget,
        getBackupRoot,
        getBackupStorageInfo,
        isBackupStructurePreserved,
        normalizeBackupRelativePath,
        resolveLocalBackupPath,
    } = await import('../lib/server/backups/paths');

    const server = path.join(root, 'minecraft-servers', 'alex', 'abc');
    const write = async (rel: string, content: string | Buffer) => {
        await fs.mkdir(path.dirname(path.join(server, rel)), { recursive: true });
        await fs.writeFile(path.join(server, rel), content);
    };
    await write('server.properties', `online-mode=false\nrcon.password=${RCON}\nserver-ip=10.0.0.5\nmotd=hello\n`);
    await write('config/paper-global.yml', `proxies:\n  velocity:\n    enabled: true\n    online-mode: true\n    secret: '${SECRET}'\n`);
    await write('spigot.yml', 'settings:\n  bungeecord: true\n');
    await write('forwarding.secret', SECRET);
    await write('plugins/Geyser-Spigot/config.yml', 'auth-key: abc');
    await write('plugins/floodgate/key.pem', 'PRIVATE KEY');
    await write('plugins/SomePlugin/config.yml', `note: pasted by mistake ${SECRET} and ${RCON}\n`);
    await write('plugins/SomePlugin.jar', Buffer.from(`binary ${SECRET}`));
    await write('logs/latest.log', 'player joined from proxy 10.0.0.1');
    await write('world/level.dat', 'world data');
    await write('world/session.lock', 'lock');

    const chunks: Buffer[] = [];
    for await (const chunk of createBackupStream(`/minecraft-servers/alex/abc`, { secrets: [SECRET, RCON] })) chunks.push(Buffer.from(chunk as Buffer));
    const zip = new AdmZip(Buffer.concat(chunks));
    const names = zip.getEntries().map(entry => entry.entryName).sort();
    const text = (name: string) => zip.readAsText(name);

    assert.ok(names.includes('world/level.dat'), 'the world is in the backup');
    assert.ok(names.includes('server.properties'));
    for (const hidden of ['forwarding.secret', 'plugins/Geyser-Spigot/config.yml', 'plugins/floodgate/key.pem', 'logs/latest.log', 'world/session.lock']) {
        assert.ok(!names.includes(hidden), `${hidden} is left out`);
    }
    // No text file holds a secret
    for (const name of names.filter(item => /\.(yml|properties)$/.test(item))) {
        assert.ok(!text(name).includes(SECRET), `${name} has no forwarding secret`);
        assert.ok(!text(name).includes(RCON), `${name} has no rcon password`);
    }
    assert.match(text('server.properties'), /online-mode=true/);
    assert.match(text('server.properties'), /rcon\.password=\n/);
    assert.match(text('server.properties'), /motd=hello/);
    assert.match(text('spigot.yml'), /bungeecord: false/);
    assert.match(text('config/paper-global.yml'), /enabled: false/);
    assert.ok(!text('plugins/SomePlugin/config.yml').includes('pasted by mistake ' + SECRET), 'a secret pasted into a plugin config is blanked');
    assert.match(text('plugins/SomePlugin/config.yml'), /note: pasted by mistake/);
    console.log('  ✓ backup zip holds no proxy secret');

    assert.equal(redactKnownSecrets(Buffer.from('a short'), ['short']).toString(), 'a short', 'short values are not treated as secrets');
    assert.equal(redactKnownSecrets(Buffer.from(`x ${SECRET} y`), [SECRET]).toString(), 'x  y');

    const defaults = { enabled: true, intervalHours: 3, keep: 8, incremental: true, engine: 'binary-diff' as const, scheduleMode: 'interval' as const, schedules: [] };
    assert.deepEqual(effectivePolicy({}, defaults), { ...defaults, source: 'default', scope: 'worlds' });
    assert.deepEqual(effectivePolicy({ backupPolicy: { mode: 'off' } }, defaults), { ...defaults, enabled: false, source: 'off', scope: 'worlds' });
    // Per-engine default schedules when a server overrides engine without a custom schedule
    assert.deepEqual(
        effectivePolicy({ backupPolicy: { mode: 'default', scope: 'worlds', engine: 'chunk-dedup' } }, defaults),
        { ...defaults, intervalHours: 6, keep: 4, engine: 'chunk-dedup', source: 'default', scope: 'worlds' },
    );
    assert.deepEqual(
        effectivePolicy({ backupPolicy: { mode: 'default', scope: 'worlds', engine: 'file-zip' } }, defaults),
        { ...defaults, intervalHours: 24, keep: 1, engine: 'file-zip', source: 'default', scope: 'worlds' },
    );
    assert.deepEqual(
        effectivePolicy({ backupPolicy: { mode: 'off', scope: 'full', engine: 'chunk-dedup' } }, defaults),
        { ...defaults, enabled: false, intervalHours: 6, keep: 4, engine: 'chunk-dedup', source: 'off', scope: 'full' },
    );
    assert.deepEqual(
        effectivePolicy({ backupPolicy: { mode: 'custom', intervalHours: 6, keep: 3 } }, defaults),
        { enabled: true, intervalHours: 6, keep: 3, incremental: true, engine: 'binary-diff', scheduleMode: 'interval', schedules: [], source: 'custom', scope: 'worlds' },
    );
    assert.deepEqual(
        effectivePolicy({ backupPolicy: { mode: 'custom', intervalHours: 6, keep: 3, scope: 'full', engine: 'binary-diff' } }, { ...defaults, incremental: false }),
        { enabled: true, intervalHours: 6, keep: 3, incremental: false, engine: 'binary-diff', scheduleMode: 'interval', schedules: [], source: 'custom', scope: 'full' },
    );
    assert.equal(effectivePolicy({ backupPolicy: { mode: 'custom', intervalHours: 99999, keep: 0 } }, defaults).intervalHours, 1440);
    assert.equal(effectivePolicy({ backupPolicy: { mode: 'custom', intervalHours: 0.01, keep: 0 } }, defaults).intervalHours, 0.0833);
    assert.equal(effectivePolicy({ backupPolicy: { mode: 'custom', intervalHours: 0.5, keep: 3 } }, defaults).intervalHours, 0.5);
    assert.equal(effectivePolicy({ backupPolicy: { mode: 'custom', intervalHours: 99999, keep: 0 } }, defaults).keep, 1);
    assert.equal(cleanPolicy({ mode: 'nope' }), null);
    assert.equal(cleanPolicy({ scope: 'invalid' }), null);
    assert.equal(cleanPolicy({ engine: 'nope' }), null);
    assert.deepEqual(cleanPolicy({ mode: 'default' }), { mode: 'default', scope: 'worlds' });
    // Updating scope alone preserves existing schedule & engine; updating mode alone preserves existing scope
    assert.deepEqual(
        cleanPolicy({ scope: 'full' }, { mode: 'custom', intervalHours: 12, keep: 5, scope: 'worlds', engine: 'binary-diff' }),
        { mode: 'custom', intervalHours: 12, keep: 5, scope: 'full', engine: 'binary-diff', scheduleMode: 'interval', schedules: [] },
    );
    assert.deepEqual(
        cleanPolicy({ mode: 'off' }, { mode: 'custom', intervalHours: 12, keep: 5, scope: 'full' }),
        { mode: 'off', scope: 'full' },
    );

    // Flexible schedule rules (daily, weekly, monthly, specific date)
    const rules = cleanSchedules([
        { repeat: 'daily', time: '03:00' },
        { repeat: 'weekly', time: '18:30', daysOfWeek: [5, 1] },
        { repeat: 'monthly', time: '04:00', daysOfMonth: [15, 1] },
        { repeat: 'date', time: '12:00', date: '2026-12-25' },
    ]);
    assert.ok(rules && rules.length === 4);
    assert.deepEqual(rules[1].daysOfWeek, [1, 5]);
    assert.deepEqual(rules[2].daysOfMonth, [1, 15]);
    assert.equal(formatScheduleRule(rules[0]), 'Daily at 03:00');
    assert.equal(formatScheduleRule(rules[1]), 'Mon, Fri at 18:30');
    assert.equal(cleanSchedules([{ repeat: 'daily', time: '25:00' }]), null);
    assert.equal(cleanSchedules([{ repeat: 'date', time: '12:00', date: '2026-02-30' }]), null);
    assert.equal(cleanSchedules([{ repeat: 'weekly', time: '09:00', daysOfWeek: [] }]), null);

    // Latest / next occurrence lookup (Mon 2026-12-21 14:00)
    const refNow = new Date(2026, 11, 21, 14, 0, 0, 0);
    const latest = getLatestScheduledOccurrence(rules, refNow);
    assert.ok(latest);
    assert.equal(latest.getFullYear(), 2026);
    assert.equal(latest.getMonth(), 11);
    assert.equal(latest.getDate(), 21);
    assert.equal(latest.getHours(), 3);
    assert.equal(latest.getMinutes(), 0);
    const next = getNextScheduledOccurrence(rules, refNow);
    assert.ok(next);
    assert.equal(next.getDate(), 21);
    assert.equal(next.getHours(), 18);
    assert.equal(next.getMinutes(), 30);
    console.log('  ✓ backup rules, per-server scope, and flexible schedules');

    // World-only backup tests (worlds + dimensions only, including Bukkit splits, custom level-name, MC 26.1+ dimensions, world-container, and extra worlds)
    const worldServer = path.join(root, 'minecraft-servers', 'alex', 'worlds-test');
    const writeW = async (rel: string, content: string | Buffer) => {
        await fs.mkdir(path.dirname(path.join(worldServer, rel)), { recursive: true });
        await fs.writeFile(path.join(worldServer, rel), content);
    };
    await writeW('server.properties', 'level-name=survival\nmotd=hi\n');
    await writeW('bukkit.yml', 'settings:\n  world-container: worlds\n');
    await writeW('plugins/TestPlugin.jar', 'jar');
    await writeW('mods/TestMod.jar', 'jar');
    await writeW('config/paper-global.yml', 'test: true\n');
    await writeW('backups/old.zip', 'ignore me');
    await writeW('survival/level.dat', 'overworld');
    await writeW('survival/region/r.0.0.mca', 'chunks');
    await writeW('survival/DIM-1/region/r.0.0.mca', 'vanilla nether');
    await writeW('survival/dimensions/mod/aether/region/r.0.0.mca', 'modded dim');
    await writeW('survival/session.lock', 'lock');
    await writeW('survival_nether/level.dat', 'bukkit nether');
    await writeW('survival_nether/DIM-1/region/r.0.0.mca', 'nether chunks');
    await writeW('survival_the_end/level.dat', 'bukkit end');
    await writeW('survival_the_end/DIM1/region/r.0.0.mca', 'end chunks');
    await writeW('creative/level.dat', 'extra world');
    await writeW('worlds/skyblock/level.dat', 'container world');

    const discovered = await findWorldFolders('/minecraft-servers/alex/worlds-test');
    assert.deepEqual(discovered, ['creative', 'survival', 'survival_nether', 'survival_the_end', 'worlds/skyblock']);

    const worldChunks: Buffer[] = [];
    for await (const chunk of createBackupStream('/minecraft-servers/alex/worlds-test', { scope: 'worlds', secrets: [SECRET, RCON] })) {
        worldChunks.push(Buffer.from(chunk as Buffer));
    }
    const worldZip = new AdmZip(Buffer.concat(worldChunks));
    const worldNames = worldZip.getEntries().map(entry => entry.entryName).sort();
    for (const expected of [
        'creative/level.dat',
        'survival/DIM-1/region/r.0.0.mca',
        'survival/dimensions/mod/aether/region/r.0.0.mca',
        'survival/level.dat',
        'survival/region/r.0.0.mca',
        'survival_nether/DIM-1/region/r.0.0.mca',
        'survival_nether/level.dat',
        'survival_the_end/DIM1/region/r.0.0.mca',
        'survival_the_end/level.dat',
        'worlds/skyblock/level.dat',
    ]) {
        assert.ok(worldNames.includes(expected), `${expected} is included in world-only backup`);
    }
    for (const excluded of ['server.properties', 'bukkit.yml', 'plugins/TestPlugin.jar', 'mods/TestMod.jar', 'config/paper-global.yml', 'backups/old.zip', 'survival/session.lock']) {
        assert.ok(!worldNames.includes(excluded), `${excluded} is excluded from world-only backup`);
    }

    // Server with no world folders fails cleanly on worlds-only backup
    const emptyServer = path.join(root, 'minecraft-servers', 'alex', 'empty-server');
    await fs.mkdir(emptyServer, { recursive: true });
    await fs.writeFile(path.join(emptyServer, 'server.properties'), 'motd=empty\n');
    await assert.rejects(
        async () => {
            for await (const _chunk of createBackupStream('/minecraft-servers/alex/empty-server', { scope: 'worlds' })) {
                void _chunk;
            }
        },
        /No world folders were found/i,
    );
    console.log('  ✓ world-only backup discovery and scoping');

    // Incremental snapshot tests (diffing, fast-path skip, empty delta, stitching, base rollover, middle merge)
    const snapDir = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-snap-test-'));
    try {
        // Pure manifest tests
        const m0 = {
            entries: {
                'a.txt': { size: 1, mtimeMs: 10, hash: 'h-a1' },
                'b.txt': { size: 1, mtimeMs: 10, hash: 'h-b1' },
                'c.txt': { size: 1, mtimeMs: 10, hash: 'h-c1' },
            },
            deleted: [],
        };
        const m1 = {
            entries: {
                'b.txt': { size: 2, mtimeMs: 20, hash: 'h-b2' },
                'd.txt': { size: 1, mtimeMs: 20, hash: 'h-d1' },
            },
            deleted: ['c.txt'],
        };
        const m2 = {
            entries: {
                'c.txt': { size: 2, mtimeMs: 30, hash: 'h-c2' },
                'e.txt': { size: 1, mtimeMs: 30, hash: 'h-e1' },
            },
            deleted: ['d.txt', 'a.txt'],
        };

        // Gzipped serialization roundtrip & BSON Binary extraction
        const serialized = serializeManifest(m1);
        assert.deepEqual(deserializeManifest(serialized), m1);
        const pooled = Buffer.alloc(serialized.length + 64, 0xff);
        serialized.copy(pooled, 0);
        const fakeBinary = { buffer: pooled, position: serialized.length };
        assert.deepEqual(deserializeManifest(extractBinaryBuffer(fakeBinary)!), m1);
        const slicedView = new Uint8Array(pooled.buffer, pooled.byteOffset, serialized.length);
        assert.deepEqual(deserializeManifest(extractBinaryBuffer(slicedView)!), m1);
        assert.equal(extractBinaryBuffer(null), null);

        // Merging base + delta produces a standalone base
        const mergedBase = mergeManifests(m0, m1, true);
        assert.deepEqual(mergedBase.deleted, []);
        assert.deepEqual(mergedBase.entries, {
            'a.txt': m0.entries['a.txt'],
            'b.txt': m1.entries['b.txt'],
            'd.txt': m1.entries['d.txt'],
        });

        // Merging middle delta + child delta equals applying both in order on top of base
        const mergedMid = mergeManifests(m1, m2, false);
        assert.deepEqual(
            computeEffectiveManifest([m0, mergedMid]),
            computeEffectiveManifest([m0, m1, m2]),
        );

        // Chain resolution & error checks
        const nodes = [
            { id: 's0', snapshotType: 'base' as const, parentId: null },
            { id: 's1', snapshotType: 'delta' as const, parentId: 's0' },
            { id: 's2', snapshotType: 'delta' as const, parentId: 's1' },
        ];
        assert.deepEqual(resolveChain(nodes, 's2').map(n => n.id), ['s0', 's1', 's2']);
        assert.equal(findChildSnapshot(nodes, 's0')?.id, 's1');
        assert.equal(findChildSnapshot(nodes, 's2'), null);
        assert.throws(() => resolveChain([{ id: 's1', snapshotType: 'delta', parentId: 'missing' }], 's1'), /Missing parent/);
        assert.throws(() => resolveChain([
            { id: 'a', snapshotType: 'delta', parentId: 'b' },
            { id: 'b', snapshotType: 'delta', parentId: 'a' },
        ], 'a'), /Cycle detected/);

        // Real end-to-end snapshot zip chain on a fake world server
        const snapSrv = path.join(root, 'minecraft-servers', 'alex', 'snap-srv');
        const writeS = async (rel: string, content: string | Buffer) => {
            await fs.mkdir(path.dirname(path.join(snapSrv, rel)), { recursive: true });
            await fs.writeFile(path.join(snapSrv, rel), content);
        };
        const largeRegion = Buffer.alloc(SMALL_FILE_HASH_BYTES + 8192, 0x42);
        await writeS('server.properties', 'level-name=world\n');
        await writeS('world/level.dat', 'level-v1');
        await writeS('world/old.dat', 'to-be-deleted');
        await writeS('world/region/r.0.0.mca', largeRegion);
        await writeS('plugins/Ignored.jar', 'not-in-world-backup');

        const writeHandleToZip = async (
            handle: ReturnType<typeof createSnapshotStream>,
            zipPath: string,
        ) => {
            const chunks: Buffer[] = [];
            const [_, manifest] = await Promise.all([
                (async () => {
                    for await (const chunk of handle.stream) chunks.push(Buffer.from(chunk as Buffer));
                })(),
                handle.manifestPromise,
            ]);
            void _;
            const buf = Buffer.concat(chunks);
            await fs.writeFile(zipPath, buf);
            return { zipPath, size: buf.length, manifest };
        };

        const streamToZip = async (stream: NodeJS.ReadableStream) => {
            const chunks: Buffer[] = [];
            for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
            return new AdmZip(Buffer.concat(chunks));
        };

        // S0: base snapshot
        const s0Path = path.join(snapDir, 's0.zip');
        const s0 = await writeHandleToZip(
            createSnapshotStream('/minecraft-servers/alex/snap-srv', { scope: 'worlds', secrets: [SECRET, RCON] }),
            s0Path,
        );
        assert.deepEqual(Object.keys(s0.manifest.entries).sort(), ['world/level.dat', 'world/old.dat', 'world/region/r.0.0.mca']);
        assert.deepEqual(s0.manifest.deleted, []);

        // Mutate world for S1 (leave large region untouched!)
        await writeS('world/level.dat', 'level-v2');
        await writeS('world/data/map.dat', 'map-v1');
        await fs.rm(path.join(snapSrv, 'world/old.dat'));

        const s1Path = path.join(snapDir, 's1.zip');
        const eff0 = computeEffectiveManifest([s0.manifest]);
        const s1 = await writeHandleToZip(
            createSnapshotStream('/minecraft-servers/alex/snap-srv', { scope: 'worlds', secrets: [SECRET, RCON], parentEffective: eff0 }),
            s1Path,
        );
        assert.deepEqual(Object.keys(s1.manifest.entries).sort(), ['world/data/map.dat', 'world/level.dat']);
        assert.deepEqual(s1.manifest.deleted, ['world/old.dat']);
        const s1Zip = new AdmZip(s1Path);
        assert.ok(!s1Zip.getEntries().some(e => e.entryName === 'world/region/r.0.0.mca'), 'unchanged large region file is skipped in delta');

        // Mutate world for S2
        await writeS('world/level.dat', 'level-v3');
        await writeS('world/new2.dat', 'new2');
        await fs.rm(path.join(snapSrv, 'world/data/map.dat'));

        const s2Path = path.join(snapDir, 's2.zip');
        const eff1 = computeEffectiveManifest([s0.manifest, s1.manifest]);
        const s2 = await writeHandleToZip(
            createSnapshotStream('/minecraft-servers/alex/snap-srv', { scope: 'worlds', secrets: [SECRET, RCON], parentEffective: eff1 }),
            s2Path,
        );
        assert.deepEqual(Object.keys(s2.manifest.entries).sort(), ['world/level.dat', 'world/new2.dat']);
        assert.deepEqual(s2.manifest.deleted, ['world/data/map.dat']);

        // S3: empty delta (no changes since S2)
        const s3Path = path.join(snapDir, 's3.zip');
        const eff2 = computeEffectiveManifest([s0.manifest, s1.manifest, s2.manifest]);
        const s3 = await writeHandleToZip(
            createSnapshotStream('/minecraft-servers/alex/snap-srv', { scope: 'worlds', secrets: [SECRET, RCON], parentEffective: eff2 }),
            s3Path,
        );
        assert.deepEqual(Object.keys(s3.manifest.entries), []);
        assert.deepEqual(s3.manifest.deleted, []);

        // Download stitching of [S0, S1, S2, S3] yields exact t2 state
        const stitchedStream = await createStitchedZipStream([
            { zipPath: s0.zipPath, deleted: s0.manifest.deleted, entryCount: Object.keys(s0.manifest.entries).length },
            { zipPath: s1.zipPath, deleted: s1.manifest.deleted, entryCount: Object.keys(s1.manifest.entries).length },
            { zipPath: s2.zipPath, deleted: s2.manifest.deleted, entryCount: Object.keys(s2.manifest.entries).length },
            { zipPath: s3.zipPath, deleted: s3.manifest.deleted, entryCount: Object.keys(s3.manifest.entries).length },
        ]);
        const stitched = await streamToZip(stitchedStream);
        assert.deepEqual(
            stitched.getEntries().map(e => e.entryName).sort(),
            ['world/level.dat', 'world/new2.dat', 'world/region/r.0.0.mca'],
        );
        assert.equal(stitched.readAsText('world/level.dat'), 'level-v3');
        assert.equal(stitched.readAsText('world/new2.dat'), 'new2');
        assert.ok(stitched.readFile('world/region/r.0.0.mca')!.equals(largeRegion));

        // Base rollover: fold S0 into S1 -> S1 becomes new base; S2 remains delta on S1'
        const s1MergedPath = path.join(snapDir, 's1-merged.zip');
        const merged = await mergeSnapshotZipFiles(
            { layer: { zipPath: s0.zipPath, deleted: s0.manifest.deleted, entryCount: Object.keys(s0.manifest.entries).length }, manifest: s0.manifest, isBase: true },
            { layer: { zipPath: s1.zipPath, deleted: s1.manifest.deleted, entryCount: Object.keys(s1.manifest.entries).length }, manifest: s1.manifest },
            s1MergedPath,
        );
        const s1MergedZip = new AdmZip(s1MergedPath);
        assert.deepEqual(
            s1MergedZip.getEntries().map(e => e.entryName).sort(),
            ['world/data/map.dat', 'world/level.dat', 'world/region/r.0.0.mca'],
        );
        assert.equal(s1MergedZip.readAsText('world/level.dat'), 'level-v2');
        assert.deepEqual(merged.manifest.deleted, []);

        // Stitching [S1', S2] matches original [S0, S1, S2, S3]
        const rolledStream = await createStitchedZipStream([
            { zipPath: s1MergedPath, deleted: merged.manifest.deleted, entryCount: Object.keys(merged.manifest.entries).length },
            { zipPath: s2.zipPath, deleted: s2.manifest.deleted, entryCount: Object.keys(s2.manifest.entries).length },
        ]);
        const rolled = await streamToZip(rolledStream);
        assert.deepEqual(
            rolled.getEntries().map(e => e.entryName).sort(),
            ['world/level.dat', 'world/new2.dat', 'world/region/r.0.0.mca'],
        );
        assert.equal(rolled.readAsText('world/level.dat'), 'level-v3');
        assert.equal(rolled.readAsText('world/new2.dat'), 'new2');
        assert.ok(rolled.readFile('world/region/r.0.0.mca')!.equals(largeRegion));
        console.log('  ✓ incremental snapshots, stitching, empty deltas, and base rollover merge');

        // Engine 1: Binary diffs (MCDP byte-level patches)
        const crypto = await import('node:crypto');
        const mcaSource = crypto.randomBytes(256 * 1024);
        const mcaTarget = Buffer.from(mcaSource);
        // Modify a single 4 KB Minecraft chunk in the middle
        crypto.randomBytes(4096).copy(mcaTarget, 100 * 1024);
        const patch = createBinaryPatch(mcaSource, mcaTarget);
        assert.ok(isBinaryPatch(patch));
        assert.ok(patch.length < mcaTarget.length * 0.05, `binary patch should be tiny (<5% of 256 KB), got ${patch.length} bytes`);
        assert.ok(applyBinaryPatch(mcaSource, patch).equals(mcaTarget));

        // Shifted insertion test
        const shiftedTarget = Buffer.concat([Buffer.from('PREFIX-INSERTED-LINES\n'.repeat(10)), mcaSource]);
        const shiftedPatch = createBinaryPatch(mcaSource, shiftedTarget);
        assert.ok(shiftedPatch.length < shiftedTarget.length * 0.05);
        assert.ok(applyBinaryPatch(mcaSource, shiftedPatch).equals(shiftedTarget));

        // Tamper detection
        const badPatch = Buffer.from(patch);
        badPatch[badPatch.length - 1] ^= 0xff;
        assert.throws(() => applyBinaryPatch(mcaSource, badPatch), /checksum|size|opcode|bounds/i);

        // End-to-end binary-diff snapshot stream + stitched download
        const bdSrv = path.join(root, 'minecraft-servers', 'alex', 'bd-srv');
        await fs.mkdir(path.join(bdSrv, 'world/region'), { recursive: true });
        await fs.writeFile(path.join(bdSrv, 'server.properties'), 'level-name=world\n');
        await fs.writeFile(path.join(bdSrv, 'world/region/r.0.0.mca'), mcaSource);
        const bd0Path = path.join(snapDir, 'bd0.zip');
        const bd0 = await writeHandleToZip(createSnapshotStream('/minecraft-servers/alex/bd-srv', { scope: 'worlds', engine: 'binary-diff' }), bd0Path);

        // Update 1 chunk in the 256 KB region file (touch mtime +1s so fast-path triggers re-read)
        await fs.writeFile(path.join(bdSrv, 'world/region/r.0.0.mca'), mcaTarget);
        const future = new Date(Date.now() + 2000);
        await fs.utimes(path.join(bdSrv, 'world/region/r.0.0.mca'), future, future);
        const bd1Path = path.join(snapDir, 'bd1.zip');
        const bd1 = await writeHandleToZip(
            createSnapshotStream('/minecraft-servers/alex/bd-srv', {
                scope: 'worlds',
                engine: 'binary-diff',
                parentEffective: computeEffectiveManifest([bd0.manifest]),
                getParentFile: async (rel) => rel === 'world/region/r.0.0.mca' ? mcaSource : null,
            }),
            bd1Path,
        );
        assert.deepEqual(bd1.manifest.patched, ['world/region/r.0.0.mca']);
        const bd1Zip = new AdmZip(bd1Path);
        assert.ok(bd1Zip.getEntries().some(e => e.entryName === 'world/region/r.0.0.mca.mcdp'));
        assert.ok(bd1.size < 16 * 1024, `binary-diff delta zip should be tiny, got ${bd1.size} bytes`);

        const bdStitched = await streamToZip(await createStitchedZipStream([
            { zipPath: bd0Path, deleted: bd0.manifest.deleted, patched: bd0.manifest.patched, entryCount: Object.keys(bd0.manifest.entries).length },
            { zipPath: bd1Path, deleted: bd1.manifest.deleted, patched: bd1.manifest.patched, entryCount: Object.keys(bd1.manifest.entries).length },
        ]));
        assert.deepEqual(bdStitched.getEntries().map(e => e.entryName), ['world/region/r.0.0.mca']);
        assert.ok(bdStitched.readFile('world/region/r.0.0.mca')!.equals(mcaTarget));

        // Direct random-access readFileFromChain (used on > 2 GiB base zips without extracting to /tmp)
        const r0 = await StreamingZipReader.open(bd0Path);
        const r1 = await StreamingZipReader.open(bd1Path);
        const randomAccessReconstructed = await readFileFromChain(
            [r0, r1],
            [
                { deleted: bd0.manifest.deleted, patched: bd0.manifest.patched },
                { deleted: bd1.manifest.deleted, patched: bd1.manifest.patched },
            ],
            'world/region/r.0.0.mca',
        );
        assert.ok(randomAccessReconstructed && randomAccessReconstructed.equals(mcaTarget));

        // Raw-copy merge of binary-diff base + patched delta (no /tmp extraction, no recompression of untouched files)
        const bdMergedPath = path.join(snapDir, 'bd-merged.zip');
        const bdMerged = await mergeSnapshotZipFiles(
            { layer: { zipPath: bd0Path, deleted: bd0.manifest.deleted, patched: bd0.manifest.patched, entryCount: Object.keys(bd0.manifest.entries).length }, manifest: bd0.manifest, isBase: true },
            { layer: { zipPath: bd1Path, deleted: bd1.manifest.deleted, patched: bd1.manifest.patched, entryCount: Object.keys(bd1.manifest.entries).length }, manifest: bd1.manifest },
            bdMergedPath,
        );
        const bdMergedZip = new AdmZip(bdMergedPath);
        assert.deepEqual(bdMergedZip.getEntries().map(e => e.entryName), ['world/region/r.0.0.mca']);
        assert.ok(bdMergedZip.readFile('world/region/r.0.0.mca')!.equals(mcaTarget));
        assert.equal(bdMerged.manifest.patched, undefined);
        assert.deepEqual(bdMerged.manifest.deleted, []);
        console.log('  ✓ engine 1: binary-diff patches, tamper check, random-access ZIP64 reader, raw-copy merge, and stitched reconstruction');

        // Engine 2: Content-defined chunk deduplication
        const slices = chunkBuffer(mcaSource);
        assert.ok(slices.length > 4);
        assert.ok(Buffer.concat(slices.map(s => s.data)).equals(mcaSource));

        const dedup1 = await createChunkDedupSnapshot('/minecraft-servers/alex/bd-srv', { scope: 'worlds', location: 'storage' });
        assert.ok(dedup1.newBytes > 0);
        // Re-running with identical content writes 0 new bytes (100% deduplicated)
        const dedupDup = await createChunkDedupSnapshot('/minecraft-servers/alex/bd-srv', { scope: 'worlds', location: 'storage', parentEntries: dedup1.manifest.entries });
        assert.equal(dedupDup.newBytes, 0);

        // Modify 1 chunk (4 KB) inside the 256 KB region file -> only a tiny fraction stored
        const mcaTarget2 = Buffer.from(mcaTarget);
        crypto.randomBytes(4096).copy(mcaTarget2, 160 * 1024);
        await fs.writeFile(path.join(bdSrv, 'world/region/r.0.0.mca'), mcaTarget2);
        const future2 = new Date(Date.now() + 4000);
        await fs.utimes(path.join(bdSrv, 'world/region/r.0.0.mca'), future2, future2);

        const dedup2 = await createChunkDedupSnapshot('/minecraft-servers/alex/bd-srv', { scope: 'worlds', location: 'storage', parentEntries: dedup1.manifest.entries });
        assert.ok(dedup2.newBytes > 0 && dedup2.newBytes < mcaTarget2.length * 0.25, `chunk-dedup delta should be small, got ${dedup2.newBytes} bytes`);

        // Both snapshots reconstruct cleanly and independently from the shared chunk store
        const reconstructed1 = await reconstructFileFromChunks('storage', dedup1.manifest.entries['world/region/r.0.0.mca'].chunks!);
        assert.ok(reconstructed1.equals(mcaTarget));
        const dedupZip = await streamToZip(createChunkDedupZipStream('storage', dedup2.manifest.entries));
        assert.ok(dedupZip.readFile('world/region/r.0.0.mca')!.equals(mcaTarget2));

        // GC removes only unreferenced chunks (extra orphan chunk deleted, referenced kept)
        const orphanHash = crypto.createHash('sha256').update(Buffer.from('orphan-chunk')).digest('hex');
        await storeChunk('storage', orphanHash, Buffer.from('orphan-chunk'));
        const referenced = new Set<string>(dedup2.manifest.entries['world/region/r.0.0.mca'].chunks!);
        const gcRemoved = await garbageCollectChunks('storage', referenced);
        assert.ok(gcRemoved >= 1);
        const stillWorks = await reconstructFileFromChunks('storage', dedup2.manifest.entries['world/region/r.0.0.mca'].chunks!);
        assert.ok(stillWorks.equals(mcaTarget2));
        console.log('  ✓ engine 2: chunk deduplication, zero-byte duplicate, reconstruction, and GC');

        // Differential rollback tests (skips unchanged files, restores modified/deleted, removes newer files, preserves out-of-scope files)
        const rbSrv = path.join(root, 'minecraft-servers', 'alex', 'rb-srv');
        const writeRb = async (rel: string, content: string | Buffer) => {
            await fs.mkdir(path.dirname(path.join(rbSrv, rel)), { recursive: true });
            await fs.writeFile(path.join(rbSrv, rel), content);
        };
        await writeRb('server.properties', 'level-name=world\n');
        await writeRb('plugins/KeepMe.jar', 'keep-plugin');
        await writeRb('world/level.dat', 'rb-v1');
        await writeRb('world/old.dat', 'rb-old');
        await writeRb('world/region/r.0.0.mca', largeRegion);

        const rbBasePath = path.join(snapDir, 'rb-base.zip');
        const rbBase = await writeHandleToZip(
            createSnapshotStream('/minecraft-servers/alex/rb-srv', { scope: 'worlds', engine: 'file-zip' }),
            rbBasePath,
        );
        const rbBaseReader = await StreamingZipReader.open(rbBasePath);
        const rbBaseEff = computeEffectiveManifest([rbBase.manifest]);

        // Advance server to future state (leave largeRegion untouched on disk!)
        await writeRb('world/level.dat', 'rb-v2-future');
        await writeRb('world/future-extra.dat', 'remove-on-rollback');
        await fs.rm(path.join(rbSrv, 'world/old.dat'));

        const stats = await applyDifferentialRestore(
            '/minecraft-servers/alex/rb-srv',
            rbBaseEff,
            async (rel) => rbBaseReader.readEntryBuffer(rel),
            'worlds',
        );
        assert.equal(stats.filesSkipped, 1, 'unchanged large region file was skipped without rewriting');
        assert.equal(stats.filesRestored, 2, 'only modified and deleted files were restored');
        assert.equal(stats.filesRemoved, 1, 'only newer file was removed');
        assert.equal(await fs.readFile(path.join(rbSrv, 'world/level.dat'), 'utf8'), 'rb-v1');
        assert.equal(await fs.readFile(path.join(rbSrv, 'world/old.dat'), 'utf8'), 'rb-old');
        assert.equal(await fs.readFile(path.join(rbSrv, 'plugins/KeepMe.jar'), 'utf8'), 'keep-plugin');
        assert.equal(await fs.access(path.join(rbSrv, 'world/future-extra.dat')).then(() => true, () => false), false);

        // Standalone zip differential rollback (CRC32 comparison)
        await writeRb('world/level.dat', 'rb-v3');
        await writeRb('world/extra2.dat', 'remove-again');
        const zipStats = await applyDifferentialRestoreFromZip('/minecraft-servers/alex/rb-srv', rbBasePath, 'worlds');
        assert.equal(zipStats.filesSkipped, 2, 'unchanged region and old.dat skipped by CRC32');
        assert.equal(zipStats.filesRestored, 1, 'only changed level.dat rewritten');
        assert.equal(zipStats.filesRemoved, 1, 'only extra2.dat removed');
        assert.equal(await fs.readFile(path.join(rbSrv, 'world/level.dat'), 'utf8'), 'rb-v1');

        // findSnapshotsAfter finds descendants for chained engines and newer entries for chunk-dedup
        const chainRecs = [
            { id: 'c0', snapshotType: 'base' as const, engine: 'file-zip' as const, scope: 'worlds' as const, location: 'storage' as const, parentId: null, createdAtMs: 100 },
            { id: 'c1', snapshotType: 'delta' as const, engine: 'file-zip' as const, scope: 'worlds' as const, location: 'storage' as const, parentId: 'c0', createdAtMs: 200 },
            { id: 'c2', snapshotType: 'delta' as const, engine: 'file-zip' as const, scope: 'worlds' as const, location: 'storage' as const, parentId: 'c1', createdAtMs: 300 },
            { id: 'f0', snapshotType: 'full' as const, engine: 'file-zip' as const, scope: 'worlds' as const, location: 'storage' as const, parentId: null, createdAtMs: 400 },
            { id: 'd0', snapshotType: 'base' as const, engine: 'chunk-dedup' as const, scope: 'worlds' as const, location: 'storage' as const, parentId: null, createdAtMs: 100 },
            { id: 'd1', snapshotType: 'delta' as const, engine: 'chunk-dedup' as const, scope: 'worlds' as const, location: 'storage' as const, parentId: null, createdAtMs: 200 },
            { id: 'd2', snapshotType: 'delta' as const, engine: 'chunk-dedup' as const, scope: 'worlds' as const, location: 'storage' as const, parentId: null, createdAtMs: 300 },
        ];
        assert.deepEqual(findSnapshotsAfter(chainRecs, 'c0').map(r => r.id), ['c2', 'c1']);
        assert.deepEqual(findSnapshotsAfter(chainRecs, 'c1').map(r => r.id), ['c2']);
        assert.deepEqual(findSnapshotsAfter(chainRecs, 'c2').map(r => r.id), []);
        assert.deepEqual(findSnapshotsAfter(chainRecs, 'f0').map(r => r.id), []);
        assert.deepEqual(findSnapshotsAfter(chainRecs, 'd0').map(r => r.id), ['d2', 'd1']);
        assert.deepEqual(findSnapshotsAfter(chainRecs, 'd1').map(r => r.id), ['d2']);
        console.log('  ✓ differential rollback (manifest, standalone zip CRC32, and newer snapshot cleanup)');
    } finally {
        await fs.rm(snapDir, { recursive: true, force: true });
    }

    // Backup directory & structure preservation tests
    const customRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-custom-root-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-outside-'));
    const savedBackupPath = process.env.BACKUP_PATH;
    const savedPreserve = process.env.BACKUP_PRESERVE_STRUCTURE;
    const savedBase = process.env.WEBDAV_SERVER_BASE_PATH;
    try {
        delete process.env.BACKUP_PATH;
        delete process.env.BACKUP_PRESERVE_STRUCTURE;
        process.env.WEBDAV_SERVER_BASE_PATH = '/minecraft-servers';

        // Defaults: storage backend, structure preserved
        assert.equal(getBackupRoot(), null);
        assert.equal(isBackupStructurePreserved(), true);
        const defTarget = buildBackupTarget('srv-alpha', '2026-12-20_12-00-00', 'auto');
        assert.equal(defTarget.location, 'storage');
        assert.equal(defTarget.folder, '/minecraft-servers/.backups/srv-alpha');
        assert.equal(defTarget.path, '/minecraft-servers/.backups/srv-alpha/2026-12-20_12-00-00-auto.zip');
        assert.equal(defTarget.absolutePath, null);
        assert.equal(
            resolveLocalBackupPath({ path: defTarget.path }, { localStorageRoot: root }),
            path.resolve(root, 'minecraft-servers', '.backups', 'srv-alpha', '2026-12-20_12-00-00-auto.zip'),
        );
        assert.deepEqual(getBackupStorageInfo(), {
            customPath: false,
            preserveStructure: true,
            path: '/minecraft-servers/.backups/<server-id>',
        });

        // Default storage + flat mode
        process.env.BACKUP_PRESERVE_STRUCTURE = 'false';
        assert.equal(isBackupStructurePreserved(), false);
        const defFlat = buildBackupTarget('srv-alpha', '2026-12-20_12-00-00', 'manual');
        assert.equal(defFlat.location, 'storage');
        assert.equal(defFlat.folder, '/minecraft-servers/.backups');
        assert.equal(defFlat.path, '/minecraft-servers/.backups/srv-alpha-2026-12-20_12-00-00-manual.zip');

        // Switch variants
        for (const falsy of ['false', 'FALSE', '0', 'no', 'off', ' off ']) {
            process.env.BACKUP_PRESERVE_STRUCTURE = falsy;
            assert.equal(isBackupStructurePreserved(), false, `"${falsy}" disables structure preservation`);
        }
        for (const truthy of ['', 'true', '1', 'yes', 'on']) {
            process.env.BACKUP_PRESERVE_STRUCTURE = truthy;
            assert.equal(isBackupStructurePreserved(), true, `"${truthy}" keeps structure preservation enabled`);
        }

        // Custom BACKUP_PATH + structure preserved (default)
        process.env.BACKUP_PATH = customRoot;
        delete process.env.BACKUP_PRESERVE_STRUCTURE;
        assert.equal(getBackupRoot(), path.resolve(customRoot));
        const customStructured = buildBackupTarget('srv-beta', '2026-12-20_12-05-00', 'auto');
        assert.equal(customStructured.location, 'custom');
        assert.equal(customStructured.folder, '/minecraft-servers/.backups/srv-beta');
        assert.equal(customStructured.path, '/minecraft-servers/.backups/srv-beta/2026-12-20_12-05-00-auto.zip');
        assert.equal(
            customStructured.absolutePath,
            path.resolve(customRoot, 'minecraft-servers', '.backups', 'srv-beta', '2026-12-20_12-05-00-auto.zip'),
        );
        assert.deepEqual(getBackupStorageInfo(), {
            customPath: true,
            preserveStructure: true,
            path: `${path.resolve(customRoot)}/minecraft-servers/.backups/<server-id>`,
        });

        // Custom BACKUP_PATH + flat singular folder
        process.env.BACKUP_PRESERVE_STRUCTURE = 'false';
        const customFlatA = buildBackupTarget('srv-alpha', '2026-12-20_12-10-00', 'auto');
        const customFlatB = buildBackupTarget('srv-beta', '2026-12-20_12-10-00', 'auto');
        assert.equal(customFlatA.location, 'custom');
        assert.equal(customFlatA.folder, '/');
        assert.equal(customFlatA.path, '/srv-alpha-2026-12-20_12-10-00-auto.zip');
        assert.equal(customFlatB.path, '/srv-beta-2026-12-20_12-10-00-auto.zip');
        assert.notEqual(customFlatA.absolutePath, customFlatB.absolutePath, 'different servers never collide in flat folder');
        assert.equal(path.dirname(customFlatA.absolutePath!), path.resolve(customRoot));
        assert.equal(path.dirname(customFlatB.absolutePath!), path.resolve(customRoot));
        assert.deepEqual(getBackupStorageInfo(), {
            customPath: true,
            preserveStructure: false,
            path: path.resolve(customRoot),
        });

        // Old structured backup in custom root still resolves after switching to flat mode
        assert.equal(
            resolveLocalBackupPath({ path: customStructured.path, location: 'custom' }),
            customStructured.absolutePath,
        );

        // Custom backup does not fall back to LOCAL_STORAGE_PATH when BACKUP_PATH is unset
        delete process.env.BACKUP_PATH;
        assert.equal(
            resolveLocalBackupPath({ path: customFlatA.path, location: 'custom' }, { localStorageRoot: root }),
            null,
        );

        // Invalid BACKUP_PATH & traversal rejection
        process.env.BACKUP_PATH = 'relative/backups';
        assert.throws(() => getBackupRoot(), /absolute path/i);
        process.env.BACKUP_PATH = path.parse(customRoot).root;
        assert.throws(() => getBackupRoot(), /filesystem root/i);
        assert.throws(() => normalizeBackupRelativePath('../escape.zip'), /traversal/i);
        assert.throws(() => normalizeBackupRelativePath('/bad\0path.zip'), /Invalid/i);

        // Symlink escape rejection
        const nested = path.join(customRoot, 'safe-dir');
        await fs.mkdir(nested, { recursive: true });
        await assertBackupPathWithinRoot(customRoot, path.join(nested, 'ok.zip'), false);
        const linkPath = path.join(customRoot, 'escape-link');
        await fs.symlink(outsideRoot, linkPath, 'junction').catch(() => undefined);
        const linkExists = await fs.lstat(linkPath).then(() => true, () => false);
        if (linkExists) {
            await assert.rejects(
                () => assertBackupPathWithinRoot(customRoot, path.join(linkPath, 'evil.zip'), false),
                /outside the configured backup folder/i,
            );
        }
        console.log('  ✓ custom backup path, flat mode, and path confinement');
    } finally {
        if (savedBackupPath === undefined) delete process.env.BACKUP_PATH;
        else process.env.BACKUP_PATH = savedBackupPath;
        if (savedPreserve === undefined) delete process.env.BACKUP_PRESERVE_STRUCTURE;
        else process.env.BACKUP_PRESERVE_STRUCTURE = savedPreserve;
        if (savedBase === undefined) delete process.env.WEBDAV_SERVER_BASE_PATH;
        else process.env.WEBDAV_SERVER_BASE_PATH = savedBase;
        await fs.rm(customRoot, { recursive: true, force: true });
        await fs.rm(outsideRoot, { recursive: true, force: true });
    }

    // Retention selection: 200 automatic backups with keep=48 selects the 152 oldest first and never prunes manual backups
    const { selectSurplusAutoBackups, computePrunePercent } = await import('../lib/server/backups/service');
    assert.equal(computePrunePercent({ total: 0, completed: 0 }), 100);
    assert.equal(computePrunePercent({ total: 151, completed: 0 }), 0);
    assert.equal(computePrunePercent({ total: 151, completed: 75 }), 50);
    assert.equal(computePrunePercent({ total: 151, completed: 200 }), 100);
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const mixed = [
        ...Array.from({ length: 200 }, (_, i) => ({
            _id: `auto-${String(i).padStart(3, '0')}`,
            kind: 'auto' as const,
            createdAt: new Date(baseMs + i * 60_000),
        })),
        { _id: 'manual-old', kind: 'manual' as const, createdAt: new Date(baseMs - 10_000) },
    ];
    const surplus = selectSurplusAutoBackups(mixed, 48);
    assert.equal(surplus.length, 152);
    assert.equal(surplus[0]._id, 'auto-000');
    assert.equal(surplus[surplus.length - 1]._id, 'auto-151');
    assert.ok(!surplus.some(item => item._id === 'manual-old'));
    assert.deepEqual(selectSurplusAutoBackups(mixed.slice(0, 10), 48), []);
    console.log('  ✓ retention surplus selection keeps newest N automatic backups and preserves manual ones');

    // Binary-diff unaligned shift regression: rolling hash must stay compact instead of losing sync after 256 missed bytes
    const crypto = await import('node:crypto');
    const shiftBase = crypto.randomBytes(1024 * 1024);
    const shiftTarget = Buffer.concat([
        shiftBase.subarray(0, 256 * 1024),
        crypto.randomBytes(300 + 137),
        shiftBase.subarray(256 * 1024 + 300),
    ]);
    const shiftPatch = createBinaryPatch(shiftBase, shiftTarget);
    assert.ok(shiftPatch.length < 2048, `expected compact patch for 437B unaligned shift, got ${shiftPatch.length} bytes`);
    assert.ok(applyBinaryPatch(shiftBase, shiftPatch).equals(shiftTarget), 'unaligned shift patch must reconstruct identically');
    console.log('  ✓ binary-diff rolling hash keeps unaligned shifted patches compact');

    // Regression: deleting middle binary-diff deltas (e.g. oldest auto delta after a manual base)
    // must handle chained .mcdp patches, patches against files untouched in parent, and empty middle deltas.
    {
        const { StreamingZipReader } = await import('../lib/server/backups/zipReader');
        const { readFileFromChain } = await import('../lib/server/backups/snapshots');
        const chainDir = path.join(root, 'chain-prune-regression');
        await fs.mkdir(chainDir, { recursive: true });
        const regionA0 = crypto.randomBytes(256 * 1024);
        const regionA1 = Buffer.from(regionA0);
        regionA1.write('MOD-V1!!', 1000, 'utf8');
        const regionA2 = Buffer.from(regionA1);
        regionA2.write('MOD-V2!!', 2000, 'utf8');

        const regionB0 = crypto.randomBytes(256 * 1024);
        const regionB2 = Buffer.from(regionB0);
        regionB2.write('B-MOD-V2', 4096, 'utf8');

        const patchA1 = createBinaryPatch(regionA0, regionA1);
        const patchA2 = createBinaryPatch(regionA1, regionA2);
        const patchB2 = createBinaryPatch(regionB0, regionB2);

        const baseZip = path.join(chainDir, 'base.zip');
        const d1Zip = path.join(chainDir, 'd1.zip');
        const d2Zip = path.join(chainDir, 'd2.zip');
        const mergedZip = path.join(chainDir, 'merged.zip');
        const emptyZip = path.join(chainDir, 'empty.zip');
        const mergedEmptyZip = path.join(chainDir, 'merged-empty.zip');

        const { StreamingZipWriter } = await import('../lib/server/backups/zipReader');
        const wBase = await StreamingZipWriter.open(baseZip);
        await wBase.addBuffer('world/region/a.mca', regionA0);
        await wBase.addBuffer('world/region/b.mca', regionB0);
        await wBase.finalize();

        const wD1 = await StreamingZipWriter.open(d1Zip);
        await wD1.addBuffer('world/region/a.mca.mcdp', patchA1);
        await wD1.finalize();

        const wD2 = await StreamingZipWriter.open(d2Zip);
        await wD2.addBuffer('world/region/a.mca.mcdp', patchA2);
        await wD2.addBuffer('world/region/b.mca.mcdp', patchB2);
        await wD2.finalize();

        const mBase = {
            entries: {
                'world/region/a.mca': { size: regionA0.length, mtimeMs: 1, hash: 'a0' },
                'world/region/b.mca': { size: regionB0.length, mtimeMs: 1, hash: 'b0' },
            },
            deleted: [],
        };
        const mD1 = {
            entries: { 'world/region/a.mca': { size: regionA1.length, mtimeMs: 2, hash: 'a1' } },
            deleted: [],
            patched: ['world/region/a.mca'],
        };
        const mD2 = {
            entries: {
                'world/region/a.mca': { size: regionA2.length, mtimeMs: 3, hash: 'a2' },
                'world/region/b.mca': { size: regionB2.length, mtimeMs: 3, hash: 'b2' },
            },
            deleted: [],
            patched: ['world/region/a.mca', 'world/region/b.mca'],
        };

        const rBase = await StreamingZipReader.open(baseZip);
        const rD1 = await StreamingZipReader.open(d1Zip);
        const mergedRes = await mergeSnapshotZipFiles(
            { layer: { zipPath: d1Zip, deleted: [], patched: ['world/region/a.mca'], entryCount: 1 }, manifest: mD1, isBase: false },
            { layer: { zipPath: d2Zip, deleted: [], patched: ['world/region/a.mca', 'world/region/b.mca'], entryCount: 2 }, manifest: mD2 },
            mergedZip,
            {
                resolveParentFile: (rel) => readFileFromChain([rBase, rD1], [{ deleted: [] }, { deleted: [], patched: ['world/region/a.mca'] }], rel),
                resolveGrandparentFile: (rel) => readFileFromChain([rBase], [{ deleted: [] }], rel),
            },
        );
        const rMerged = await StreamingZipReader.open(mergedZip);
        const gotA2 = await readFileFromChain([rBase, rMerged], [{ deleted: [] }, { deleted: [], patched: mergedRes.manifest.patched }], 'world/region/a.mca');
        const gotB2 = await readFileFromChain([rBase, rMerged], [{ deleted: [] }, { deleted: [], patched: mergedRes.manifest.patched }], 'world/region/b.mca');
        assert.ok(gotA2 && gotA2.equals(regionA2), 'merged chained patch a.mca must match V2');
        assert.ok(gotB2 && gotB2.equals(regionB2), 'merged untouched-in-parent patch b.mca must match V2');
        assert.ok(mergedRes.sizeBytes < 4096, `merged delta should stay compact via re-patching, got ${mergedRes.sizeBytes} bytes`);

        // Also cover empty middle delta (entryCount === 0) followed by patched delta
        const wEmpty = await StreamingZipWriter.open(emptyZip);
        await wEmpty.finalize();
        const emptyRes = await mergeSnapshotZipFiles(
            { layer: { zipPath: emptyZip, deleted: [], entryCount: 0 }, manifest: { entries: {}, deleted: [] }, isBase: false },
            { layer: { zipPath: d2Zip, deleted: [], patched: ['world/region/a.mca', 'world/region/b.mca'], entryCount: 2 }, manifest: mD2 },
            mergedEmptyZip,
            {
                resolveParentFile: (rel) => readFileFromChain([rBase, rD1], [{ deleted: [] }, { deleted: [], patched: ['world/region/a.mca'] }], rel),
                resolveGrandparentFile: (rel) => readFileFromChain([rBase], [{ deleted: [] }], rel),
            },
        );
        const rMergedEmpty = await StreamingZipReader.open(mergedEmptyZip);
        const gotEmptyA2 = await readFileFromChain([rBase, rMergedEmpty], [{ deleted: [] }, { deleted: [], patched: emptyRes.manifest.patched }], 'world/region/a.mca');
        assert.ok(gotEmptyA2 && gotEmptyA2.equals(regionA2), 'merged empty middle delta must still reconstruct V2');
        void mBase;
        console.log('  ✓ middle binary-diff delta merge handles chained patches, untouched parent files, and empty deltas');
    }

    // Wall-clock interval slot alignment (e.g. 30-minute backups always hit :00:00 and :30:00)
    const { getLatestIntervalSlot, getNextIntervalSlot } = await import('../lib/server/backups/schedule');
    const probeAt = new Date(2026, 11, 26, 0, 34, 18, 0);
    const latestHalf = getLatestIntervalSlot(0.5, probeAt);
    const nextHalf = getNextIntervalSlot(0.5, probeAt);
    assert.equal(latestHalf.getHours(), 0);
    assert.equal(latestHalf.getMinutes(), 30);
    assert.equal(latestHalf.getSeconds(), 0);
    assert.equal(nextHalf.getHours(), 1);
    assert.equal(nextHalf.getMinutes(), 0);
    assert.equal(nextHalf.getSeconds(), 0);
    const exactBoundary = new Date(2026, 11, 26, 23, 30, 0, 0);
    assert.equal(getLatestIntervalSlot(0.5, exactBoundary).getMinutes(), 30);
    const nextDay = getNextIntervalSlot(0.5, exactBoundary);
    assert.equal(nextDay.getDate(), 27);
    assert.equal(nextDay.getHours(), 0);
    assert.equal(nextDay.getMinutes(), 0);
    console.log('  ✓ interval backup slots snap cleanly to wall-clock boundaries');

    // Prune journal crash-recovery commit-point invariant & abort flag
    const { decideJournalRecoveryAction, requestPruneAbort, isPruneAbortRequested, resetPruneAbort } = await import('../lib/server/backups/service');
    assert.equal(decideJournalRecoveryAction(true), 'reverse');
    assert.equal(decideJournalRecoveryAction(false), 'finalize');
    resetPruneAbort();
    assert.equal(isPruneAbortRequested(), false);
    requestPruneAbort();
    assert.equal(isPruneAbortRequested(), true);
    resetPruneAbort();
    assert.equal(isPruneAbortRequested(), false);
    console.log('  ✓ prune journal recovery decision and abort signals work safely');

    await fs.rm(root, { recursive: true, force: true });
    console.log('backup tests passed');
}

main().catch(error => { console.error(error); process.exit(1); });
