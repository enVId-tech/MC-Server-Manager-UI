#!/usr/bin/env npx tsx

import assert from 'node:assert/strict';
import {
    computeWebsiteUpdatesFromCompose,
    mergeWebsiteIntoComposeYaml,
    parseComposeServiceSnapshot,
} from '../lib/server/composeSync';
import {
    buildCpuBreakdown,
    cleanExecOutput,
    parsePing,
    parseProcThreadSamples,
    perCorePercentFromDocker,
} from '../lib/server/liveStats';
import {
    extractInstalledVersionFromArtifacts,
    extractMcVersionFromText,
} from '../lib/server/resolvedVersion';
import type { IServer } from '../lib/objects/Server';

// 1. Parse Compose snapshot (array & map env, ports, deploy limits, custom properties)
const editedCompose = `
# Manual compose edits
services:
  minecraft:
    image: itzg/minecraft-server:java21-alpine
    container_name: mc-srv1
    ports:
      - "25572:25565"
      - "25580:25575"
    environment:
      TYPE: PURPUR
      VERSION: "1.21.11"
      MEMORY: 6G
      DIFFICULTY: hard
      MAX_PLAYERS: 40
      CUSTOM_VAR: keep-me
      CUSTOM_SERVER_PROPERTIES: |
        allow-nether=false
        spawn-animals=true
    deploy:
      resources:
        limits:
          cpus: "4"
`;

const snap = parseComposeServiceSnapshot(editedCompose, { containerName: 'mc-srv1' });
assert.ok(snap);
assert.equal(snap.serviceKey, 'minecraft');
assert.equal(snap.environment.TYPE, 'PURPUR');
assert.equal(snap.environment.VERSION, '1.21.11');
assert.equal(snap.hostPort, 25572);
assert.equal(snap.rconPort, 25580);
assert.equal(snap.memoryMB, 6144);
assert.equal(snap.cpus, 4);
assert.equal(snap.customProperties['allow-nether'], 'false');

// 2. Compose-first sync: Compose overwrites present properties; website keeps omitted ones & lists them missing
const dbServer = {
    uniqueId: 'srv1',
    port: 25565,
    rconPort: 25575,
    serverName: 'Survival',
    kind: 'server',
    serverConfig: {
        serverType: 'paper',
        version: '1.21.4',
        serverMemory: 2048,
        memoryMode: 'auto',
        motd: 'Keep my MOTD',
        difficulty: 'easy',
        maxPlayers: 20,
        whitelistEnabled: true,
        rconEnabled: true,
        itzgEnv: { VIEW_DISTANCE: 12 },
        serverProperties: { 'allow-nether': 'true', 'enable-command-block': 'true' },
    },
} as unknown as IServer;

const diff = computeWebsiteUpdatesFromCompose(dbServer, snap);
assert.equal(diff.nextServerConfig.serverType, 'purpur');
assert.equal(diff.nextServerConfig.version, '1.21.11');
assert.equal(diff.nextServerConfig.serverMemory, 6144);
assert.equal(diff.nextServerConfig.memoryMode, 'manual');
assert.equal(diff.nextServerConfig.difficulty, 'hard');
assert.equal(diff.nextServerConfig.maxPlayers, 40);
assert.equal(diff.newPort, 25572);
assert.equal(diff.serverSet.rconPort, 25580);
assert.equal((diff.nextServerConfig.serverProperties as Record<string, string>)['allow-nether'], 'false');
// Properties missing in Compose stay intact on website and are flagged for recreation
assert.equal(diff.nextServerConfig.motd, 'Keep my MOTD');
assert.equal(diff.nextServerConfig.whitelistEnabled, true);
assert.equal((diff.nextServerConfig.itzgEnv as Record<string, unknown>).VIEW_DISTANCE, 12);
assert.ok(diff.missingInCompose.includes('MOTD'));
assert.ok(diff.missingInCompose.includes('ENABLE_WHITELIST'));
assert.ok(diff.missingInCompose.includes('VIEW_DISTANCE'));

// 3. Merge website missing properties back into Compose WITHOUT overwriting existing Compose edits or comments/custom vars
const mergedMissing = mergeWebsiteIntoComposeYaml(editedCompose, {
    containerName: 'mc-srv1',
    websiteEnv: {
        TYPE: 'PAPER',          // already in compose -> PURPUR must win!
        VERSION: '1.21.4',      // already in compose -> 1.21.11 must win!
        MEMORY: '2048M',        // already in compose (6G) -> 6G must win!
        MOTD: 'Keep my MOTD',   // missing -> must be recreated!
        ENABLE_WHITELIST: 'true', // missing -> must be recreated!
        VIEW_DISTANCE: '12',    // missing -> must be recreated!
    },
    websitePort: 25565,
    mode: 'recreate-missing',
});
assert.equal(mergedMissing.changed, true);
const postMergeSnap = parseComposeServiceSnapshot(mergedMissing.yaml, { containerName: 'mc-srv1' });
assert.ok(postMergeSnap);
assert.equal(postMergeSnap.environment.TYPE, 'PURPUR');
assert.equal(postMergeSnap.environment.VERSION, '1.21.11');
assert.equal(postMergeSnap.environment.MEMORY, '6G');
assert.equal(postMergeSnap.environment.CUSTOM_VAR, 'keep-me');
assert.equal(postMergeSnap.environment.MOTD, 'Keep my MOTD');
assert.equal(postMergeSnap.environment.ENABLE_WHITELIST, 'true');
assert.equal(postMergeSnap.environment.VIEW_DISTANCE, '12');
assert.ok(mergedMissing.yaml.includes('# Manual compose edits'));

// Explicit update modifies only explicit keys and port while preserving image/MEMORY/CUSTOM_VAR
const mergedExplicit = mergeWebsiteIntoComposeYaml(editedCompose, {
    containerName: 'mc-srv1',
    websiteEnv: {
        TYPE: 'FABRIC',
        VERSION: '1.21.11',
        MEMORY: '2048M',
        CUSTOM_VAR: 'ignored-because-not-explicit',
    },
    explicitEnvKeys: new Set(['TYPE']),
    explicitPort: { oldPort: 25572, newPort: 25590 },
    mode: 'apply-explicit',
});
const explicitSnap = parseComposeServiceSnapshot(mergedExplicit.yaml, { containerName: 'mc-srv1' });
assert.ok(explicitSnap);
assert.equal(explicitSnap.environment.TYPE, 'FABRIC');
assert.equal(explicitSnap.environment.MEMORY, '6G');
assert.equal(explicitSnap.environment.CUSTOM_VAR, 'keep-me');
assert.equal(explicitSnap.hostPort, 25590);

// 4. Docker cgroup percpu_usage calculation
const prevStats = {
    cpu_stats: {
        cpu_usage: { total_usage: 1_000_000_000, percpu_usage: [200_000_000, 100_000_000, 50_000_000, 50_000_000] },
        system_cpu_usage: 10_000_000_000,
        online_cpus: 4,
    },
};
const currStats = {
    cpu_stats: {
        cpu_usage: { total_usage: 1_500_000_000, percpu_usage: [600_000_000, 200_000_000, 50_000_000, 50_000_000] },
        system_cpu_usage: 14_000_000_000,
        online_cpus: 4,
    },
};
const perCpu = perCorePercentFromDocker(currStats, prevStats);
assert.deepEqual(perCpu, [40, 10, 0, 0]);

// 5. /proc/stat + /proc/[pid]/task/[tid]/stat parser (handles spaces & parens in thread comm)
const procRaw = [
    'S1 cpu  1000 0 200 8800 0 0 0 0 0 0',
    'S1 cpu0 250 0 50 2200 0 0 0 0 0 0',
    'S1 cpu1 250 0 50 2200 0 0 0 0 0 0',
    'S1 cpu2 250 0 50 2200 0 0 0 0 0 0',
    'S1 cpu3 250 0 50 2200 0 0 0 0 0 0',
    'T1\t10\tServer thread\t100\t10\t2',
    'T1\t11\tNetty Epoll Server IO (0)\t40\t10\t1',
    'T1\t12\tawk\t1\t0\t0',
    'S2 cpu  1060 0 220 9120 0 0 0 0 0 0',
    'S2 cpu0 260 0 55 2285 0 0 0 0 0 0',
    'S2 cpu1 265 0 55 2280 0 0 0 0 0 0',
    'S2 cpu2 285 0 60 2255 0 0 0 0 0 0',
    'S2 cpu3 250 0 50 2300 0 0 0 0 0 0',
    'T2\t10\tServer thread\t145\t15\t2',
    'T2\t11\tNetty Epoll Server IO (0)\t50\t10\t1',
    'T2\t12\tawk\t5\t0\t0',
].join('\n');

const parsedProc = parseProcThreadSamples(procRaw);
assert.ok(parsedProc);
assert.equal(parsedProc.coresCount, 4);
assert.equal(parsedProc.totalThreads, 2); // transient 'awk' ignored
assert.equal(parsedProc.threads[0].name, 'Server thread');
assert.equal(parsedProc.threads[0].core, 2);
assert.equal(parsedProc.threads[0].percent, 50); // 50 / (400 / 4) = 50%
assert.equal(parsedProc.threads[1].name, 'Netty Epoll Server IO (0)');
assert.equal(parsedProc.threads[1].core, 1);
assert.equal(parsedProc.threads[1].percent, 10);

const breakdown = buildCpuBreakdown({
    totalCores: 4,
    dockerPerCpu: null,
    proc: parsedProc,
    limits: { pinnedCpus: '0-3', nanoCpus: 2_000_000_000 },
});
assert.equal(breakdown.source, 'proc');
assert.equal(breakdown.activeCoreCount, 2);
assert.equal(breakdown.pinnedCpus, '0-3');
assert.equal(breakdown.cpuLimitCores, 2);
assert.equal(breakdown.cores[2].percent, 50);
assert.equal(breakdown.cores[2].activeThreads, 1);

// Docker stream 8-byte header stripping handles frames >= 256 bytes cleanly
const framed = `\u0001\u0000\u0000\u0000\u0000\u0000\u0004\u0010S1 cpu  100 0 0 900`;
assert.equal(cleanExecOutput(framed), 'S1 cpu  100 0 0 900');

// 6. Resolved display version extraction for LATEST/SNAPSHOT servers
assert.equal(extractMcVersionFromText('git-Purpur-2345 (MC: 26.3)'), '26.3');
assert.equal(extractMcVersionFromText('version=1.21.11 online=2 max=50'), '1.21.11');
assert.equal(
    extractInstalledVersionFromArtifacts({ versionHistoryJson: '{"currentVersion":"26.3-12-abc (MC: 26.3)"}' }),
    '26.3'
);
assert.equal(
    extractInstalledVersionFromArtifacts({ latestLog: '[12:00:00 INFO]: Starting minecraft server version 1.21.11\n' }),
    '1.21.11'
);
assert.equal(
    extractInstalledVersionFromArtifacts({ cacheFileNames: ['mojang_26.4.jar'] }),
    '26.4'
);
const ping = parsePing("127.0.0.1:25565 : version=26.3 online=2 max=50 motd='Hi'");
assert.deepEqual(ping, { online: 2, max: 50, version: '26.3' });

console.log('All compose sync, CPU core/thread, and resolved version tests passed.');
