#!/usr/bin/env npx tsx

import assert from 'node:assert/strict';
import {
    applyServerPropertiesUpdates,
    buildPlayerCommand,
    filterPlayerJsonEntries,
    isBedrockUuid,
    isValidPlayerToken,
    normalizeUuid,
    parseLogPlayers,
    parseServerPropertiesText,
    pickNewerTimestamp,
    shouldDeletePluginPlayerFile,
    usercacheLastSeen,
} from '../lib/server/playerManager';
import { usageFromStats } from '../lib/server/liveStats';
import { evaluateShareMissingDecision } from '../lib/server/shareSweep';

// UUID normalization & Bedrock Floodgate detection
assert.equal(
    normalizeUuid('46EDEBbB69584a8bbc67778234d18b23'),
    '46edebbb-6958-4a8b-bc67-778234d18b23'
);
assert.equal(isBedrockUuid('00000001-0000-0001-27aa-24f320762b42'), true);
assert.equal(isBedrockUuid('46edebbb-6958-4a8b-bc67-778234d18b23'), false);

// usercache 30-day offset -> lastSeen ISO conversion
const lastSeen = usercacheLastSeen('2026-12-26 20:00:52 +0000');
assert.ok(lastSeen && lastSeen.startsWith('2026-11-26T20:00:52'));

// Log parsing across regular Paper/Bukkit and Velocity proxies
const paperLog = [
    '[10:00:01 INFO]: UUID of player enVIdTech is 46edebbb-6958-4a8b-bc67-778234d18b23',
    '[10:00:02 INFO]: enVIdTech joined the game',
    '[10:01:00 INFO]: UUID of player Steve is 8667ba71-b85a-4004-af54-457a9734eed7',
    '[10:01:01 INFO]: Steve joined the game',
    '[10:02:00 INFO]: Steve lost connection: Disconnected',
].join('\n');

const parsedPaper = parseLogPlayers(paperLog);
assert.deepEqual([...parsedPaper.onlineNames], ['enVIdTech']);
assert.equal(parsedPaper.uuidByName.get('envidtech')?.uuid, '46edebbb-6958-4a8b-bc67-778234d18b23');
assert.ok(parsedPaper.allNames.has('steve'));

const velocityLog = [
    '[09:16:17 INFO]: [connected player] enVIdTech (/192.168.1.254:25565) has connected',
    '[09:16:18 INFO]: [server connection] enVIdTech -> erick-survival has connected',
    '[09:20:01 INFO]: [connected player] Arachnite_ (/76.171.115.231:63724) has connected',
    '[09:21:00 INFO]: [connected player] Arachnite_ (/76.171.115.231:63724) has disconnected: Disconnected',
].join('\n');

const parsedVel = parseLogPlayers(velocityLog);
assert.deepEqual([...parsedVel.onlineNames], ['enVIdTech']);
assert.equal(parsedVel.currentServerByName.get('envidtech'), 'erick-survival');
assert.ok(parsedVel.allNames.has('arachnite_'));

// Player token & admin command builders
assert.equal(isValidPlayerToken('enVIdTech'), true);
assert.equal(isValidPlayerToken('.BedrockUser_1'), true);
assert.equal(isValidPlayerToken('bad\nname'), false);
assert.equal(isValidPlayerToken('bad;cmd'), false);

assert.equal(buildPlayerCommand({ action: 'kick', player: 'Steve', reason: 'AFK too long' }), 'kick Steve AFK too long');
assert.equal(buildPlayerCommand({ action: 'ban', player: 'Griefer', reason: 'Griefing' }), 'ban Griefer Griefing');
assert.equal(buildPlayerCommand({ action: 'unban', player: 'Griefer' }), 'pardon Griefer');
assert.equal(buildPlayerCommand({ action: 'message', player: 'Steve', message: 'Hello there!' }), 'tell Steve Hello there!');
assert.equal(buildPlayerCommand({ action: 'op', player: 'enVIdTech' }), 'op enVIdTech');
assert.equal(buildPlayerCommand({ action: 'deop', player: 'Steve' }), 'deop Steve');
assert.equal(buildPlayerCommand({ action: 'whitelist-add', player: 'Steve' }), 'whitelist add Steve');
assert.equal(buildPlayerCommand({ action: 'whitelist-remove', player: 'Steve' }), 'whitelist remove Steve');
assert.equal(buildPlayerCommand({ action: 'gamemode', player: 'Steve', gamemode: 'creative' }), 'gamemode creative Steve');
assert.equal(buildPlayerCommand({ action: 'teleport', player: 'Steve', target: 'enVIdTech' }), 'tp Steve enVIdTech');
assert.equal(buildPlayerCommand({ action: 'send', player: 'Steve', serverName: 'erick-survival' }), 'send Steve erick-survival');

assert.throws(() => buildPlayerCommand({ action: 'message', player: 'Steve', message: '   ' }));
assert.throws(() => buildPlayerCommand({ action: 'ban', player: 'bad;rm' }));

// Dual last-seen comparison helper
assert.equal(
    pickNewerTimestamp('2026-11-26T20:00:52.000Z', '2026-11-28T10:00:00.000Z'),
    '2026-11-28T10:00:00.000Z'
);
assert.equal(pickNewerTimestamp('10:00:00', '2026-11-28T10:00:00.000Z'), '2026-11-28T10:00:00.000Z');

// Player record purging (JSON arrays + plugin per-player filenames)
const sampleOps = JSON.stringify([
    { uuid: '46edebbb-6958-4a8b-bc67-778234d18b23', name: 'enVIdTech', level: 4 },
    { uuid: '8667ba71-b85a-4004-af54-457a9734eed7', name: 'Steve', level: 2 },
]);
const filteredOps = filterPlayerJsonEntries(sampleOps, 'steve', '8667ba71b85a4004af54457a9734eed7');
assert.equal(filteredOps.changed, true);
assert.equal(filteredOps.removed, 1);
assert.equal(JSON.parse(filteredOps.nextJson).length, 1);

assert.equal(shouldDeletePluginPlayerFile('8667ba71-b85a-4004-af54-457a9734eed7.yml', 'Steve', '8667ba71-b85a-4004-af54-457a9734eed7'), true);
assert.equal(shouldDeletePluginPlayerFile('steve.json', 'Steve'), true);
assert.equal(shouldDeletePluginPlayerFile('config.yml', 'Steve', '8667ba71-b85a-4004-af54-457a9734eed7'), false);
assert.equal(shouldDeletePluginPlayerFile('players.db', 'players', '8667ba71-b85a-4004-af54-457a9734eed7'), false);

// Player server.properties parsing & preservation
const rawProps = '# Minecraft properties\nmotd=Hello World\nwhite-list=false\nop-permission-level=4\n';
const parsedProps = parseServerPropertiesText(rawProps);
assert.equal(parsedProps['white-list'], 'false');
const updatedProps = applyServerPropertiesUpdates(rawProps, { 'white-list': 'true', 'enforce-whitelist': 'true' });
assert.ok(updatedProps.includes('# Minecraft properties'));
assert.ok(updatedProps.includes('motd=Hello World'));
assert.ok(updatedProps.includes('white-list=true'));
assert.ok(updatedProps.includes('enforce-whitelist=true'));

// Unset RAM + multi-core CPU calculation
const unlimitedStats = usageFromStats({
    cpu_stats: { cpu_usage: { total_usage: 5_000_000_000 }, system_cpu_usage: 2_000_000_000, online_cpus: 16 },
    precpu_stats: { cpu_usage: { total_usage: 1_000_000_000 }, system_cpu_usage: 1_000_000_000 },
    memory_stats: { usage: 10 * 1024 * 1024 * 1024, limit: 128 * 1024 * 1024 * 1024 },
}, undefined, 0);
assert.equal(unlimitedStats.memoryLimited, false);
assert.equal(unlimitedStats.cpuCores, 16);
assert.equal(unlimitedStats.systemMemoryMB, 131072);
assert.ok(unlimitedStats.cpuPercent > 100);

// Share sweep canary guards
assert.equal(evaluateShareMissingDecision({
    baseReachable: false,
    parentReachable: true,
    folderExists: false,
    anySiblingPresent: true,
    totalCandidates: 3,
}).shouldAct, false);
assert.equal(evaluateShareMissingDecision({
    baseReachable: true,
    parentReachable: true,
    folderExists: false,
    anySiblingPresent: false,
    totalCandidates: 3,
}).shouldAct, false);
assert.equal(evaluateShareMissingDecision({
    baseReachable: true,
    parentReachable: true,
    folderExists: false,
    anySiblingPresent: true,
    totalCandidates: 3,
    createdAt: new Date(Date.now() - 2 * 60 * 1000),
}).shouldAct, false);
assert.equal(evaluateShareMissingDecision({
    baseReachable: true,
    parentReachable: true,
    folderExists: false,
    anySiblingPresent: true,
    totalCandidates: 3,
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
}).shouldAct, true);

console.log('Player manager tests passed.');
