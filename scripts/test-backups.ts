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
    const { createBackupStream, redactKnownSecrets } = await import('../lib/server/backup');
    const { effectivePolicy, cleanPolicy } = await import('../lib/server/backups/settings');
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

    const defaults = { enabled: true, intervalHours: 24, keep: 7 };
    assert.deepEqual(effectivePolicy({}, defaults), { ...defaults, source: 'default' });
    assert.equal(effectivePolicy({ backupPolicy: { mode: 'off' } }, defaults).enabled, false);
    assert.deepEqual(effectivePolicy({ backupPolicy: { mode: 'custom', intervalHours: 6, keep: 3 } }, defaults), { enabled: true, intervalHours: 6, keep: 3, source: 'custom' });
    assert.equal(effectivePolicy({ backupPolicy: { mode: 'custom', intervalHours: 99999, keep: 0 } }, defaults).intervalHours, 720);
    assert.equal(effectivePolicy({ backupPolicy: { mode: 'custom', intervalHours: 99999, keep: 0 } }, defaults).keep, 1);
    assert.equal(cleanPolicy({ mode: 'nope' }), null);
    assert.deepEqual(cleanPolicy({ mode: 'default' }), { mode: 'default' });
    console.log('  ✓ backup rules');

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

    await fs.rm(root, { recursive: true, force: true });
    console.log('backup tests passed');
}

main().catch(error => { console.error(error); process.exit(1); });
