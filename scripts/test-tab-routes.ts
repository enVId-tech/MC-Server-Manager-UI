import assert from 'node:assert/strict';
import {
    buildAccountTabPath,
    buildAdminSectionPath,
    buildCreatePath,
    buildDashboardSectionPath,
    buildServerTabPath,
    parseAccountTab,
    parseAdminSection,
    parseCreateSegments,
    parseDashboardSection,
    parseServerTabSegments,
} from '../lib/utils/tabRoutes';

// Server dashboard tabs & subtabs
assert.deepEqual(parseServerTabSegments([]), { tab: 'overview' });
assert.deepEqual(parseServerTabSegments(['backups']), { tab: 'backups' });
assert.deepEqual(parseServerTabSegments(['settings', 'properties']), { tab: 'settings', settingsTab: 'properties' });
assert.deepEqual(parseServerTabSegments(['players', 'banned']), { tab: 'players', playerFilter: 'banned' });
assert.equal(parseServerTabSegments(['does-not-exist']), null);
assert.equal(parseServerTabSegments(['backups', 'extra']), null);
assert.equal(parseServerTabSegments(['settings', 'bogus']), null);
assert.equal(parseServerTabSegments(['players', 'bogus']), null);
assert.equal(parseServerTabSegments(['settings', 'general', 'extra']), null);

assert.equal(buildServerTabPath('my-srv', 'backups'), '/manager/servers/my-srv/backups');
assert.equal(buildServerTabPath('my-srv', 'settings', 'world'), '/manager/servers/my-srv/settings/world');
assert.equal(buildServerTabPath('my-srv', 'players', 'offline'), '/manager/servers/my-srv/players/offline');
assert.equal(buildServerTabPath('my srv', 'console'), '/manager/servers/my%20srv/console');

// Admin sections
assert.equal(parseAdminSection(undefined), 'overview');
assert.equal(parseAdminSection('backups'), 'backups');
assert.equal(parseAdminSection('docker'), 'docker');
assert.equal(parseAdminSection('nope'), null);
assert.equal(buildAdminSectionPath('proxies'), '/admin/proxies');

// Manager dashboard sections
assert.equal(parseDashboardSection(undefined), 'servers');
assert.equal(parseDashboardSection('network'), 'network');
assert.equal(parseDashboardSection('unknown'), null);
assert.equal(buildDashboardSectionPath('network'), '/manager/dashboard/network');

// Create server page
assert.deepEqual(parseCreateSegments([]), { mode: 'server', tab: 'general' });
assert.deepEqual(parseCreateSegments(['proxy']), { mode: 'proxy', tab: 'general' });
assert.deepEqual(parseCreateSegments(['world']), { mode: 'server', tab: 'world' });
assert.deepEqual(parseCreateSegments(['server', 'mods']), { mode: 'server', tab: 'mods' });
assert.equal(parseCreateSegments(['proxy', 'world']), null);
assert.equal(parseCreateSegments(['unknown']), null);
assert.equal(buildCreatePath('proxy'), '/manager/servers/create/proxy');
assert.equal(buildCreatePath('server', 'advanced'), '/manager/servers/create/advanced');

// Account tabs
assert.equal(parseAccountTab(undefined), 'profile');
assert.equal(parseAccountTab('profile'), 'profile');
assert.equal(parseAccountTab('billing'), null);
assert.equal(buildAccountTabPath('profile'), '/account/profile');

console.log('tabRoutes tests passed');
