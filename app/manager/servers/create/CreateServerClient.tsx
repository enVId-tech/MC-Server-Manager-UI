"use client";
import React, { useState, useRef, useEffect, useCallback } from 'react';
import styles from './create-main.module.scss';
import { FiTrash2, FiSettings, FiServer, FiGlobe, FiPackage, FiFileText } from 'react-icons/fi';
import { useRouter } from 'next/navigation';
import createBackground from "@/public/dashboard-bg.png";
import Error from '@/app/_components/Error/Error';

// Import components
import {
  RadioGroup,
  CheckboxGroup,
  RangeInput,
  FileUploadSection,
  TabButton,
  PreviewDetail,
  ServerPropertiesSection
} from '.';
import WorldVerdict, { type WorldJudgementView } from '@/app/_components/WorldUpload/WorldVerdict';
import ProxyCreatePanel from './ProxyCreatePanel';
import AddonLinkPicker from '@/app/_components/AddonManager/AddonLinkPicker';
import { ClientServerConfig, FileAnalysis, AnalyzedFile } from '@/lib/server/minecraft';
import NetworkPanel, { type NetworkPlan } from './NetworkPanel';
import { compareMinecraftVersions } from '@/lib/data/itzg/versions';
import {
  buildCreatePath,
  parseCreateSegments,
  type CreateModeRoute,
  type CreateTabRoute,
} from '@/lib/utils/tabRoutes';
import ItzgOptionsPanel from '@/app/_components/ItzgOptions/ItzgOptionsPanel';
import {
  getServerType,
  sanitizeOverrides,
  supportsMods,
  supportsPlugins,
  type OptionValue,
} from '@/lib/data/itzg';
import { IconType } from 'react-icons';

// Property mapping between general/world settings and advanced properties
const propertyMapping: Record<string, string> = {
  maxPlayers: 'max-players',
  gameMode: 'gamemode',
  difficulty: 'difficulty',
  pvpEnabled: 'pvp',
  onlineMode: 'online-mode',
  viewDistance: 'view-distance',
  simulationDistance: 'simulation-distance',
  spawnProtection: 'spawn-protection',
  motd: 'motd',
  seed: 'level-seed',
  worldType: 'level-type',
  whitelistEnabled: 'white-list',
  commandBlocksEnabled: 'enable-command-block',
  flightEnabled: 'allow-flight',
  spawnAnimalsEnabled: 'spawn-animals',
  spawnMonstersEnabled: 'spawn-monsters',
  spawnNpcsEnabled: 'spawn-npcs',
  generateStructuresEnabled: 'generate-structures',
  rconEnabled: 'enable-rcon',
  rconPassword: 'rcon.password',
  enforceWhitelist: 'enforce-whitelist',
  preventProxyConnections: 'prevent-proxy-connections',
  hideOnlinePlayers: 'hide-online-players',
  broadcastRconToOps: 'broadcast-rcon-to-ops',
  broadcastConsoleToOps: 'broadcast-console-to-ops',
  syncChunkWrites: 'sync-chunk-writes',
  enableJmxMonitoring: 'enable-jmx-monitoring',
  forceResourcePack: 'require-resource-pack',
  resourcePackUrl: 'resource-pack',
  resourcePackSha1: 'resource-pack-sha1',
  resourcePackPrompt: 'resource-pack-prompt',
  // World Features Mapping - Add these to your database with these exact IDs:
  allowNether: 'allow-nether',              // Database ID: allowNether
  allowEnd: 'allow-the-end',                // Database ID: allowEnd
  hardcore: 'hardcore',                     // Database ID: hardcore
  enablePlayerList: 'enable-status',        // Database ID: enablePlayerList
  enableCommandBlock: 'enable-command-block', // Database ID: enableCommandBlock
  netherPortals: 'allow-nether',           // Database ID: netherPortals (same as allowNether)
  endPortals: 'allow-the-end',             // Database ID: endPortals (same as allowEnd)
  weatherCycle: 'do-weather-cycle',        // Database ID: weatherCycle
  daylightCycle: 'do-daylight-cycle',      // Database ID: daylightCycle
  mobSpawning: 'spawn-monsters',           // Database ID: mobSpawning (maps to existing)
  animalSpawning: 'spawn-animals',         // Database ID: animalSpawning (maps to existing)
  villagerSpawning: 'spawn-npcs',          // Database ID: villagerSpawning (maps to existing)
  structureGeneration: 'generate-structures', // Database ID: structureGeneration (maps to existing)
  fireDamage: 'do-fire-tick',              // Database ID: fireDamage
  mobGriefing: 'do-mob-griefing',          // Database ID: mobGriefing
  keepInventory: 'keep-inventory',         // Database ID: keepInventory
  reducedDebugInfo: 'reduced-debug-info',  // Database ID: reducedDebugInfo
  spectateOtherTeams: 'spectators-generate-chunks', // Database ID: spectateOtherTeams
  announceAdvancements: 'announce-player-achievements', // Database ID: announceAdvancements
  commandBlockOutput: 'command-block-output', // Database ID: commandBlockOutput
  naturalRegeneration: 'natural-regeneration', // Database ID: naturalRegeneration
  showDeathMessages: 'show-death-messages', // Database ID: showDeathMessages
  sendCommandFeedback: 'send-command-feedback', // Database ID: sendCommandFeedback
  doLimitedCrafting: 'do-limited-crafting', // Database ID: doLimitedCrafting
  maxEntityCramming: 'max-entity-cramming', // Database ID: maxEntityCramming
  randomTickSpeed: 'random-tick-speed',    // Database ID: randomTickSpeed
  maxWorldSize: 'max-world-size',          // Database ID: maxWorldSize
  worldBorder: 'max-world-size',           // Database ID: worldBorder (same as maxWorldSize)
  spawnRadius: 'spawn-protection',         // Database ID: spawnRadius (maps to existing)
  pvp: 'pvp'                               // Database ID: pvp (maps to existing)
};

// Reverse mapping for advanced properties to general/world settings
const reversePropertyMapping: Record<string, string> = {};
Object.entries(propertyMapping).forEach(([general, advanced]) => {
  reversePropertyMapping[advanced] = general;
});

// Interfaces for ServerConfig
/** The server type list is split into sections by what the server can run */
const SERVER_TYPE_GROUPS: Array<{ label: string; families: string[] }> = [
  { label: 'Vanilla and plugins', families: ['vanilla', 'bukkit'] },
  { label: 'Modded', families: ['modded', 'modpack'] },
  { label: 'Hybrid (plugins and mods)', families: ['hybrid'] },
  { label: 'Other', families: ['other'] },
];

interface ServerTypes {
  id: string;
  name: string;
  description?: string;
  versionFromPack?: boolean;
}

interface WorldType {
  id: string;
  name: string;
}

const SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export default function CreateServerClient({
  initialMode = 'server',
  initialTab = 'general',
}: {
  initialMode?: CreateModeRoute;
  initialTab?: CreateTabRoute;
}) {
  const [activeTab, setActiveTab] = useState<string>(initialTab);
  const [serverConfig, setServerConfig] = useState<ClientServerConfig>({
    name: '',
    serverType: '',
    version: '',
    description: '',
    seed: '',
    gameMode: 'survival',
    difficulty: 'normal',
    worldType: 'default',
    worldGeneration: 'new',
    worldFile: null,
    maxPlayers: 20,
    whitelistEnabled: false,
    onlineMode: true,
    pvpEnabled: true,
    commandBlocksEnabled: false,
    flightEnabled: false,
    spawnAnimalsEnabled: true,
    spawnMonstersEnabled: true,
    spawnNpcsEnabled: true,
    generateStructuresEnabled: true,
    port: 25565,
    viewDistance: 10,
    simulationDistance: 10,
    spawnProtection: 16,
    rconEnabled: false,
    rconPassword: '',
    motd: 'A Minecraft Server',
    resourcePackUrl: '',
    resourcePackSha1: '',
    resourcePackPrompt: '',
    forceResourcePack: false,
    enableJmxMonitoring: false,
    syncChunkWrites: true,
    enforceWhitelist: false,
    preventProxyConnections: false,
    hideOnlinePlayers: false,
    broadcastRconToOps: true,
    broadcastConsoleToOps: true,
    serverMemory: 1024,
    // Client-specific properties
    plugins: [],
    mods: [],
    subdomain: '',
    worldFiles: null,
    customOptions: '',
    serverProperties: {},
    itzgEnv: {},
    // World Features - Default values (will be overridden by API)
    // Database IDs should match these property names
    allowNether: true,              // Database ID: allowNether
    allowEnd: true,                 // Database ID: allowEnd
    hardcore: false,                // Database ID: hardcore
    enablePlayerList: true,         // Database ID: enablePlayerList
    netherPortals: true,           // Database ID: netherPortals
    endPortals: true,              // Database ID: endPortals
    weatherCycle: true,            // Database ID: weatherCycle
    daylightCycle: true,           // Database ID: daylightCycle
    mobSpawning: true,             // Database ID: mobSpawning
    animalSpawning: true,          // Database ID: animalSpawning
    villagerSpawning: true,        // Database ID: villagerSpawning
    structureGeneration: true,     // Database ID: structureGeneration
    fireDamage: true,              // Database ID: fireDamage
    mobGriefing: true,             // Database ID: mobGriefing
    keepInventory: false,          // Database ID: keepInventory
    reducedDebugInfo: false,       // Database ID: reducedDebugInfo
    spectateOtherTeams: true,      // Database ID: spectateOtherTeams
    announceAdvancements: true,    // Database ID: announceAdvancements
    commandBlockOutput: true,      // Database ID: commandBlockOutput
    naturalRegeneration: true,     // Database ID: naturalRegeneration
    showDeathMessages: true,       // Database ID: showDeathMessages
    sendCommandFeedback: true,     // Database ID: sendCommandFeedback
    doLimitedCrafting: false,      // Database ID: doLimitedCrafting
    maxEntityCramming: 24,         // Database ID: maxEntityCramming
    randomTickSpeed: 3,            // Database ID: randomTickSpeed
    maxWorldSize: 29999984,        // Database ID: maxWorldSize
    worldBorder: 29999984,         // Database ID: worldBorder
    spawnRadius: 16,               // Database ID: spawnRadius
    // Legacy properties (to be removed)
    generateStructures: true,
    pvp: true,
  });

  const [plan, setPlan] = useState<NetworkPlan | null>(null);
  const [createMode, setCreateMode] = useState<CreateModeRoute>(initialMode);

  const selectCreateMode = useCallback((nextMode: CreateModeRoute) => {
    setCreateMode(nextMode);
    const nextPath = buildCreatePath(nextMode, (activeTab as CreateTabRoute) || 'general');
    if (typeof window !== 'undefined' && window.location.pathname !== nextPath) {
      window.history.pushState(null, '', nextPath);
    }
  }, [activeTab]);

  const selectTab = useCallback((nextTab: string) => {
    setActiveTab(nextTab);
    const nextPath = buildCreatePath('server', (nextTab as CreateTabRoute) || 'general');
    if (typeof window !== 'undefined' && window.location.pathname !== nextPath) {
      window.history.pushState(null, '', nextPath);
    }
  }, []);

  useEffect(() => {
    const onPopState = () => {
      const parts = window.location.pathname.split('/').filter(Boolean);
      const rest = parts[0] === 'manager' && parts[1] === 'servers' && parts[2] === 'create'
        ? parts.slice(3)
        : [];
      const parsed = parseCreateSegments(rest);
      if (!parsed) return;
      setCreateMode(parsed.mode);
      setActiveTab(parsed.tab);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  const [worldCheck, setWorldCheck] = useState<{ judgement: WorldJudgementView; levelName?: string } | null>(null);
  const worldFileName = serverConfig.worldFiles?.uploadedFileInfo?.fileName ?? null;
  const worldVersion = serverConfig.version;

  // Whether the chosen world can be loaded by the chosen version. Checked again whenever either changes
  useEffect(() => {
    if (!worldFileName) return;
    let cancelled = false;
    void fetch('/api/server/world/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileName: worldFileName, version: worldVersion || 'LATEST' }) })
      .then(response => (response.ok ? response.json() : null))
      .then(body => { if (!cancelled) setWorldCheck(body?.judgement ? { judgement: body.judgement, levelName: body.levelName } : null); })
      .catch(() => { if (!cancelled) setWorldCheck(null); });
    return () => { cancelled = true; };
  }, [worldFileName, worldVersion]);
  const activeWorldCheck = worldFileName ? worldCheck : null;
  const [fullyLoaded, setFullyLoaded] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [creationSuccess, setCreationSuccess] = useState(false);
  const [creationProgress, setCreationProgress] = useState(0);
  const [currentStep, setCurrentStep] = useState('');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [deploymentSteps, setDeploymentSteps] = useState<Array<{
    id: string;
    name: string;
    status: 'pending' | 'running' | 'completed' | 'failed';
    message?: string;
    error?: string;
  }>>([]);
  const [serverId, setServerId] = useState<string>('');
  const [serverUniqueId, setServerUniqueId] = useState<string>('');
  const [canRetryDeployment, setCanRetryDeployment] = useState(false);
  const [tabs, setTabs] = useState<Array<{ id: string; label: string; icon: IconType }>>([
    { id: 'general', label: 'General', icon: FiServer },
    { id: 'world', label: 'World Settings', icon: FiGlobe },
    { id: 'mods', label: 'Plugins & Mods', icon: FiPackage },
    { id: 'advanced', label: 'Advanced', icon: FiSettings }
  ]);

  const router = useRouter();

  const worldFileRef = useRef<HTMLInputElement>(null);
  const pluginsRef = useRef<HTMLInputElement>(null);
  const modsRef = useRef<HTMLInputElement>(null);
  const [versions, setVersions] = useState<string[]>([]);
  const [serverTypes, setServerTypes] = useState<ServerTypes[]>([]);
  const [worldTypes, setWorldTypes] = useState<WorldType[]>([]);
  const [gameModes, setGameModes] = useState<{ value: string; label: string }[]>([]);
  const [difficulties, setDifficulties] = useState<{ value: string; label: string }[]>([]);
  const [worldFeatures, setWorldFeatures] = useState<{ name: string; label: string; enabled?: boolean }[]>([]);
  const [serverDomain, setServerDomain] = useState('');
  // Where the version list of the chosen server type came from, to tell the user when it is a fallback
  const [versionSource, setVersionSource] = useState<string>('');
  const [versionsLoading, setVersionsLoading] = useState(false);
  // const [serverOptions, setServerOptions] = useState<{ name: string; label: string }[]>([]);
  const [error, setError] = useState<{
    title?: string;
    message: string;
    details?: string;
    type?: 'error' | 'warning' | 'info';
  } | null>(null);

  const fetchServerSettings = async () => {
    try {
      const response = await fetch('/api/server/config', {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json'
        }
      });
      if (!response.ok) {
        if (response.status === 401) {
          setError({
            title: 'Unauthorized',
            message: 'You are not authorized to access this resource.',
            type: 'error'
          });
        } else {
          setError({
            title: 'Error',
            message: 'Failed to fetch server settings.',
            type: 'error'
          });
        }
        return;
      }

      const data = await response.json();

      // Set the fetched data
      setVersions(data.versions || []);
      setServerTypes(data.serverTypes || []);
      setWorldTypes(data.worldTypes || []);
      setGameModes(data.gameModes || []);
      setDifficulties(data.difficulties || []);
      setWorldFeatures(data.worldFeatures || []);
      setServerDomain(data.serverDomain || '');
      // setServerOptions(data.serverOptions || []);

      // Initialize serverConfig with any missing properties from the fetched options
      setServerConfig(prevConfig => {
        const newConfig = { ...prevConfig };

        // Initialize world features with their default enabled values
        data.worldFeatures?.forEach((feature: { name: string; enabled?: boolean }) => {
          if (!(feature.name in newConfig)) {
            newConfig[feature.name] = feature.enabled !== undefined ? feature.enabled : true;
          }
        });

        // Initialize server options with their default enabled values (commented out for now)
        // data.serverOptions?.forEach((option: { name: string; enabled?: boolean }) => {
        //   if (!(option.name in newConfig)) {
        //     newConfig[option.name] = option.enabled !== undefined ? option.enabled : false;
        //   }
        // });

        // Initialize server type and version if not set
        if (!newConfig.serverType && data.serverTypes && data.serverTypes.length > 0) {
          newConfig.serverType = data.serverTypes[0].id; // Default to first server type
        }

        if (!newConfig.version && data.versions && data.versions.length > 0) {
          newConfig.version = data.versions[0]; // Default to first version (latest)

          // Load default server properties for the selected version
          if (data.versions[0]) {
            // Import the server properties function to load defaults
            import('@/lib/data/serverProperties').then(({ getDefaultPropertiesForVersion }) => {
              const defaultProperties = getDefaultPropertiesForVersion(data.versions[0]);
              if (defaultProperties && Object.keys(defaultProperties).length > 0) {
                setServerConfig(prevConfig => ({
                  ...prevConfig,
                  serverProperties: defaultProperties
                }));
              }
            }).catch(console.error);
          }
        }

        return newConfig;
      });

    } catch (error) {
      console.error('Error fetching server settings:', error);
    }
  };

  // Load the versions the chosen server type can run, and drop settings that do not apply to it
  useEffect(() => {
    const type = serverConfig.serverType;
    if (!type) return;

    const controller = new AbortController();
    setVersionsLoading(true);

    fetch(`/api/server/versions?type=${encodeURIComponent(type)}`, { signal: controller.signal })
      .then(response => (response.ok ? response.json() : Promise.reject(new window.Error('Could not load versions'))))
      .then((data: { versions: string[]; source: string }) => {
        setVersions(data.versions);
        setVersionSource(data.source);

        setServerConfig(prev => {
          // A modpack picks the Minecraft version itself
          const version = data.versions.includes(prev.version) ? prev.version : (data.versions[0] ?? 'LATEST');
          if (version === prev.version) return prev;
          return { ...prev, version };
        });
      })
      .catch(fetchError => {
        if (fetchError?.name !== 'AbortError') console.error('Error loading versions:', fetchError);
      })
      .finally(() => setVersionsLoading(false));

    return () => controller.abort();
  }, [serverConfig.serverType]);

  // Settings only apply to some server types and versions, so remove the ones that stopped applying
  useEffect(() => {
    setServerConfig(prev => {
      const current = prev.itzgEnv ?? {};
      if (Object.keys(current).length === 0) return prev;

      const { values } = sanitizeOverrides(current, prev.serverType, prev.version);
      return Object.keys(values).length === Object.keys(current).length ? prev : { ...prev, itzgEnv: values };
    });
  }, [serverConfig.serverType, serverConfig.version]);

  useEffect(() => {
    // The plugins and mods tab is named after what the server type can load
    const plugins = supportsPlugins(serverConfig.serverType);
    const mods = supportsMods(serverConfig.serverType);
    const modpack = getServerType(serverConfig.serverType)?.versionFromPack;
    const label = modpack ? 'Modpack' : plugins && mods ? 'Plugins & Mods' : plugins ? 'Plugins' : mods ? 'Mods' : 'Plugins & Mods';

    setTabs(prevTabs => prevTabs.map(tab => (tab.id === 'mods' ? { ...tab, label } : tab)));
  }, [serverConfig.serverType]);

  const handleItzgChange = useCallback((env: string, value: OptionValue | undefined) => {
    setServerConfig(prev => {
      const next = { ...(prev.itzgEnv ?? {}) };
      if (value === undefined) delete next[env];
      else next[env] = value;
      return { ...prev, itzgEnv: next };
    });
  }, []);

  useEffect(() => {
    const checkAuth = () => {
      const res = fetch('/api/auth/check', {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      res.then(response => {
        if (!response.ok) {
          router.push('/'); // Redirect to home page if not authenticated
        }
      }).catch(error => {
        console.error('Error checking authentication:', error);
      });

      setFullyLoaded(true);
    }
    // Fetch initial server settings from the API
    fetchServerSettings();

    const interval = setInterval(() => {
      checkAuth();
    }, 60000); // Refresh server settings every minute

    checkAuth();

    window.addEventListener('storage', checkAuth);

    return () => {
      window.removeEventListener('storage', checkAuth);
      clearInterval(interval);
    };
  }, [router]);

  // Handle form input changes
  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const { name, value, type } = e.target;
    let newValue: string | number | boolean;

    if (type === 'checkbox') {
      newValue = (e.target as HTMLInputElement).checked;
    } else if (type === 'range' || name === 'maxPlayers') {
      newValue = parseInt(value);
    } else if (name === 'subdomain') {
      // Only lowercase letters, digits and hyphens can appear in a hostname label
      newValue = value.toLowerCase().replace(/[^a-z0-9-]/g, '').replace(/^-+/, '');
    } else {
      newValue = value;
    }

    setServerConfig(prevConfig => {
      const updatedConfig = {
        ...prevConfig,
        [name]: newValue
      };

      // If this property has a corresponding advanced property, sync it
      if (propertyMapping[name]) {
        const advancedProperty = propertyMapping[name];
        let advancedValue = newValue;

        // Handle special value transformations
        if (name === 'worldType' && newValue === 'default') {
          advancedValue = 'minecraft:normal';
        } else if (name === 'worldType' && newValue === 'flat') {
          advancedValue = 'minecraft:flat';
        } else if (name === 'worldType' && newValue === 'largeBiomes') {
          advancedValue = 'minecraft:large_biomes';
        } else if (name === 'worldType' && newValue === 'amplified') {
          advancedValue = 'minecraft:amplified';
        }

        updatedConfig.serverProperties = {
          ...prevConfig.serverProperties,
          [advancedProperty]: advancedValue
        };
      }

      return updatedConfig;
    });
  };

  // Handle world file upload with immediate file storage
  const handleWorldFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const file = e.target.files[0];

      // Convert to AnalyzedFile and start processing if it's a ZIP
      const analyzedFile: AnalyzedFile = Object.assign(file, {
        isAnalyzing: file.name.endsWith('.zip')
      });

      // Set the file first
      setServerConfig({
        ...serverConfig,
        worldFiles: analyzedFile
      });

      // Process the world file if it's a ZIP
      if (file.name.endsWith('.zip')) {
        try {
          // First, upload the file to storage
          const uploadFormData = new FormData();
          uploadFormData.append('file', file);
          uploadFormData.append('fileType', 'world');

          const uploadResponse = await fetch('/api/server/files/upload', {
            method: 'POST',
            body: uploadFormData
          });

          let uploadedFileInfo = null;
          if (uploadResponse.ok) {
            const uploadResult = await uploadResponse.json();
            uploadedFileInfo = uploadResult.file;
            console.log('World file uploaded:', uploadedFileInfo);
          }

          // Then analyze the file
          const analyzeFormData = new FormData();
          analyzeFormData.append('file', file);

          const analyzeResponse = await fetch('/api/server/file/analyze', {
            method: 'POST',
            body: analyzeFormData
          });

          if (analyzeResponse.ok) {
            const { analysis }: { analysis: FileAnalysis } = await analyzeResponse.json();
            console.log('World file analysis:', analysis);

            // Update the file with analysis results and upload info
            setServerConfig(prevConfig => ({
              ...prevConfig,
              worldFiles: Object.assign(prevConfig.worldFiles!, {
                analysis,
                isAnalyzing: false,
                uploadedFileInfo // Store the upload information
              })
            }));

            // The world's own settings are taken over; whether its version fits is checked by the server (WorldVerdict)
            if (analysis.type === 'world') {
              setServerConfig(prevConfig => ({
                ...prevConfig,
                gameMode: analysis.gameMode || prevConfig.gameMode,
                difficulty: analysis.difficulty || prevConfig.difficulty,
                seed: analysis.seed || prevConfig.seed,
              }));
            }
          } else {
            // Handle analysis error
            setServerConfig(prevConfig => ({
              ...prevConfig,
              worldFiles: Object.assign(prevConfig.worldFiles!, {
                isAnalyzing: false,
                analysisError: 'Analysis failed',
                uploadedFileInfo
              })
            }));
          }
        } catch (error) {
          console.error('Error processing world file:', error);
          setServerConfig(prevConfig => ({
            ...prevConfig,
            worldFiles: Object.assign(prevConfig.worldFiles!, {
              isAnalyzing: false,
              analysisError: 'Processing failed'
            })
          }));
        }
      } else {
        // For non-ZIP files, just upload without analysis
        try {
          const uploadFormData = new FormData();
          uploadFormData.append('file', file);
          uploadFormData.append('fileType', 'world');

          const uploadResponse = await fetch('/api/server/files/upload', {
            method: 'POST',
            body: uploadFormData
          });

          if (uploadResponse.ok) {
            const uploadResult = await uploadResponse.json();
            console.log('World file uploaded:', uploadResult.file);

            setServerConfig(prevConfig => ({
              ...prevConfig,
              worldFiles: Object.assign(prevConfig.worldFiles!, {
                uploadedFileInfo: uploadResult.file
              })
            }));
          }
        } catch (error) {
          console.error('Error uploading world file:', error);
        }
      }
    }
  };

  // Handle plugins upload with immediate file storage
  const handlePluginsUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const newFiles = Array.from(e.target.files);
      const analyzedFiles: AnalyzedFile[] = [];

      // Convert files to AnalyzedFile and start processing
      for (const file of newFiles) {
        const analyzedFile: AnalyzedFile = Object.assign(file, {
          isAnalyzing: true
        });
        analyzedFiles.push(analyzedFile);
      }

      // Update state with analyzing files
      setServerConfig({
        ...serverConfig,
        plugins: [...serverConfig.plugins, ...analyzedFiles]
      });

      // Process each file (upload and analyze)
      for (let i = 0; i < analyzedFiles.length; i++) {
        const file = analyzedFiles[i];
        try {
          // First, upload the file to storage
          const uploadFormData = new FormData();
          uploadFormData.append('file', file);
          uploadFormData.append('fileType', 'plugin');

          const uploadResponse = await fetch('/api/server/files/upload', {
            method: 'POST',
            body: uploadFormData
          });

          let uploadedFileInfo = null;
          if (uploadResponse.ok) {
            const uploadResult = await uploadResponse.json();
            uploadedFileInfo = uploadResult.file;
            console.log('Plugin uploaded:', uploadedFileInfo);
          }

          // Then analyze the file
          const analyzeFormData = new FormData();
          analyzeFormData.append('file', file);

          const analyzeResponse = await fetch('/api/server/file/analyze', {
            method: 'POST',
            body: analyzeFormData
          });

          if (analyzeResponse.ok) {
            const analysis: FileAnalysis = await analyzeResponse.json();

            // Update the file with analysis results and upload info
            setServerConfig(prevConfig => {
              const updatedPlugins = [...prevConfig.plugins];
              const fileIndex = updatedPlugins.findIndex(f =>
                f.name === file.name && f.size === file.size && f.lastModified === file.lastModified
              );

              if (fileIndex !== -1) {
                updatedPlugins[fileIndex] = Object.assign(updatedPlugins[fileIndex], {
                  analysis,
                  isAnalyzing: false,
                  uploadedFileInfo // Store the upload information
                });
              }

              return {
                ...prevConfig,
                plugins: updatedPlugins
              };
            });

          } else {
            // Handle analysis failure
            setServerConfig(prevConfig => {
              const updatedPlugins = [...prevConfig.plugins];
              const fileIndex = updatedPlugins.findIndex(f =>
                f.name === file.name && f.size === file.size && f.lastModified === file.lastModified
              );

              if (fileIndex !== -1) {
                updatedPlugins[fileIndex] = Object.assign(updatedPlugins[fileIndex], {
                  isAnalyzing: false,
                  analysisError: 'Failed to analyze file',
                  uploadedFileInfo
                });
              }

              return {
                ...prevConfig,
                plugins: updatedPlugins
              };
            });
          }

        } catch (error) {
          console.error('Error processing plugin file:', error);

          // Update file with error state
          setServerConfig(prevConfig => {
            const updatedPlugins = [...prevConfig.plugins];
            const fileIndex = updatedPlugins.findIndex(f =>
              f.name === file.name && f.size === file.size && f.lastModified === file.lastModified
            );

            if (fileIndex !== -1) {
              updatedPlugins[fileIndex] = Object.assign(updatedPlugins[fileIndex], {
                isAnalyzing: false,
                analysisError: (error as Error)?.message || 'Unknown error occurred'
              });
            }

            return {
              ...prevConfig,
              plugins: updatedPlugins
            };
          });
        }
      }

      // Clear the input
      e.target.value = '';
    }
  };

  // Handle mods upload with immediate file storage
  const handleModsUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const newFiles = Array.from(e.target.files);
      const analyzedFiles: AnalyzedFile[] = [];

      // Convert files to AnalyzedFile and start processing
      for (const file of newFiles) {
        const analyzedFile: AnalyzedFile = Object.assign(file, {
          isAnalyzing: true
        });
        analyzedFiles.push(analyzedFile);
      }

      // Update state with analyzing files
      setServerConfig({
        ...serverConfig,
        mods: [...serverConfig.mods, ...analyzedFiles]
      });

      // Process each file (upload and analyze)
      for (let i = 0; i < analyzedFiles.length; i++) {
        const file = analyzedFiles[i];
        try {
          // First, upload the file to storage
          const uploadFormData = new FormData();
          uploadFormData.append('file', file);
          uploadFormData.append('fileType', 'mod');

          const uploadResponse = await fetch('/api/server/files/upload', {
            method: 'POST',
            body: uploadFormData
          });

          let uploadedFileInfo = null;
          if (uploadResponse.ok) {
            const uploadResult = await uploadResponse.json();
            uploadedFileInfo = uploadResult.file;
            console.log('Mod uploaded:', uploadedFileInfo);
          }

          // Then analyze the file
          const analyzeFormData = new FormData();
          analyzeFormData.append('file', file);

          const analyzeResponse = await fetch('/api/server/file/analyze', {
            method: 'POST',
            body: analyzeFormData
          });

          if (analyzeResponse.ok) {
            const analysis: FileAnalysis = await analyzeResponse.json();

            // Update the file with analysis results and upload info
            setServerConfig(prevConfig => {
              const updatedMods = [...prevConfig.mods];
              const fileIndex = updatedMods.findIndex(f =>
                f.name === file.name && f.size === file.size && f.lastModified === file.lastModified
              );

              if (fileIndex !== -1) {
                updatedMods[fileIndex] = Object.assign(updatedMods[fileIndex], {
                  analysis,
                  isAnalyzing: false,
                  uploadedFileInfo // Store the upload information
                });
              }

              return {
                ...prevConfig,
                mods: updatedMods
              };
            });

          } else {
            // Handle analysis failure
            setServerConfig(prevConfig => {
              const updatedMods = [...prevConfig.mods];
              const fileIndex = updatedMods.findIndex(f =>
                f.name === file.name && f.size === file.size && f.lastModified === file.lastModified
              );

              if (fileIndex !== -1) {
                updatedMods[fileIndex] = Object.assign(updatedMods[fileIndex], {
                  isAnalyzing: false,
                  analysisError: 'Failed to analyze file',
                  uploadedFileInfo
                });
              }

              return {
                ...prevConfig,
                mods: updatedMods
              };
            });
          }

        } catch (error) {
          console.error('Error processing mod file:', error);

          // Update file with error state
          setServerConfig(prevConfig => {
            const updatedMods = [...prevConfig.mods];
            const fileIndex = updatedMods.findIndex(f =>
              f.name === file.name && f.size === file.size && f.lastModified === file.lastModified
            );

            if (fileIndex !== -1) {
              updatedMods[fileIndex] = Object.assign(updatedMods[fileIndex], {
                isAnalyzing: false,
                analysisError: (error as Error)?.message || 'Unknown error occurred'
              });
            }

            return {
              ...prevConfig,
              mods: updatedMods
            };
          });
        }
      }

      // Clear the input
      e.target.value = '';
    }
  };

  // Handle server properties changes
  const handleServerPropertiesChange = useCallback((properties: Record<string, string | number | boolean>, propertiesString: string) => {
    setServerConfig(prevConfig => {
      const updatedConfig = {
        ...prevConfig,
        serverProperties: properties,
        customOptions: propertiesString // Keep backward compatibility
      };

      // Sync advanced properties back to general/world settings
      Object.entries(properties).forEach(([advancedProperty, value]) => {
        if (reversePropertyMapping[advancedProperty]) {
          const generalProperty = reversePropertyMapping[advancedProperty];
          let generalValue = value;

          // Handle special value transformations
          if (advancedProperty === 'level-type') {
            if (value === 'minecraft:normal') {
              generalValue = 'default';
            } else if (value === 'minecraft:flat') {
              generalValue = 'flat';
            } else if (value === 'minecraft:large_biomes') {
              generalValue = 'largeBiomes';
            } else if (value === 'minecraft:amplified') {
              generalValue = 'amplified';
            }
          }

          // Update the general property safely
          switch (generalProperty) {
            case 'maxPlayers':
              updatedConfig.maxPlayers = generalValue as number;
              break;
            case 'gameMode':
              updatedConfig.gameMode = generalValue as string;
              break;
            case 'difficulty':
              updatedConfig.difficulty = generalValue as string;
              break;
            case 'pvpEnabled':
              updatedConfig.pvpEnabled = generalValue as boolean;
              break;
            case 'onlineMode':
              updatedConfig.onlineMode = generalValue as boolean;
              break;
            case 'viewDistance':
              updatedConfig.viewDistance = generalValue as number;
              break;
            case 'simulationDistance':
              updatedConfig.simulationDistance = generalValue as number;
              break;
            case 'spawnProtection':
              updatedConfig.spawnProtection = generalValue as number;
              break;
            case 'motd':
              updatedConfig.motd = generalValue as string;
              break;
            case 'seed':
              updatedConfig.seed = generalValue as string;
              break;
            case 'worldType':
              updatedConfig.worldType = generalValue as string;
              break;
            case 'whitelistEnabled':
              updatedConfig.whitelistEnabled = generalValue as boolean;
              break;
            case 'commandBlocksEnabled':
              updatedConfig.commandBlocksEnabled = generalValue as boolean;
              break;
            case 'flightEnabled':
              updatedConfig.flightEnabled = generalValue as boolean;
              break;
            case 'spawnAnimalsEnabled':
              updatedConfig.spawnAnimalsEnabled = generalValue as boolean;
              break;
            case 'spawnMonstersEnabled':
              updatedConfig.spawnMonstersEnabled = generalValue as boolean;
              break;
            case 'spawnNpcsEnabled':
              updatedConfig.spawnNpcsEnabled = generalValue as boolean;
              break;
            case 'generateStructuresEnabled':
              updatedConfig.generateStructuresEnabled = generalValue as boolean;
              break;
            case 'rconEnabled':
              updatedConfig.rconEnabled = generalValue as boolean;
              break;
            case 'rconPassword':
              updatedConfig.rconPassword = generalValue as string;
              break;
            case 'enforceWhitelist':
              updatedConfig.enforceWhitelist = generalValue as boolean;
              break;
            case 'preventProxyConnections':
              updatedConfig.preventProxyConnections = generalValue as boolean;
              break;
            case 'hideOnlinePlayers':
              updatedConfig.hideOnlinePlayers = generalValue as boolean;
              break;
            case 'broadcastRconToOps':
              updatedConfig.broadcastRconToOps = generalValue as boolean;
              break;
            case 'broadcastConsoleToOps':
              updatedConfig.broadcastConsoleToOps = generalValue as boolean;
              break;
            case 'syncChunkWrites':
              updatedConfig.syncChunkWrites = generalValue as boolean;
              break;
            case 'enableJmxMonitoring':
              updatedConfig.enableJmxMonitoring = generalValue as boolean;
              break;
            case 'forceResourcePack':
              updatedConfig.forceResourcePack = generalValue as boolean;
              break;
            case 'resourcePackUrl':
              updatedConfig.resourcePackUrl = generalValue as string;
              break;
            case 'resourcePackSha1':
              updatedConfig.resourcePackSha1 = generalValue as string;
              break;
            case 'resourcePackPrompt':
              updatedConfig.resourcePackPrompt = generalValue as string;
              break;
            // World Features - Database IDs are in comments above
            case 'allowNether':
              updatedConfig.allowNether = generalValue as boolean;
              break;
            case 'allowEnd':
              updatedConfig.allowEnd = generalValue as boolean;
              break;
            case 'hardcore':
              updatedConfig.hardcore = generalValue as boolean;
              break;
            case 'enablePlayerList':
              updatedConfig.enablePlayerList = generalValue as boolean;
              break;
            case 'netherPortals':
              updatedConfig.netherPortals = generalValue as boolean;
              // Also sync with allowNether since they map to the same property
              updatedConfig.allowNether = generalValue as boolean;
              break;
            case 'endPortals':
              updatedConfig.endPortals = generalValue as boolean;
              // Also sync with allowEnd since they map to the same property
              updatedConfig.allowEnd = generalValue as boolean;
              break;
            case 'weatherCycle':
              updatedConfig.weatherCycle = generalValue as boolean;
              break;
            case 'daylightCycle':
              updatedConfig.daylightCycle = generalValue as boolean;
              break;
            case 'mobSpawning':
              updatedConfig.mobSpawning = generalValue as boolean;
              // Also sync with spawnMonstersEnabled since they map to the same property
              updatedConfig.spawnMonstersEnabled = generalValue as boolean;
              break;
            case 'animalSpawning':
              updatedConfig.animalSpawning = generalValue as boolean;
              // Also sync with spawnAnimalsEnabled since they map to the same property
              updatedConfig.spawnAnimalsEnabled = generalValue as boolean;
              break;
            case 'villagerSpawning':
              updatedConfig.villagerSpawning = generalValue as boolean;
              // Also sync with spawnNpcsEnabled since they map to the same property
              updatedConfig.spawnNpcsEnabled = generalValue as boolean;
              break;
            case 'structureGeneration':
              updatedConfig.structureGeneration = generalValue as boolean;
              // Also sync with generateStructuresEnabled since they map to the same property
              updatedConfig.generateStructuresEnabled = generalValue as boolean;
              break;
            case 'fireDamage':
              updatedConfig.fireDamage = generalValue as boolean;
              break;
            case 'mobGriefing':
              updatedConfig.mobGriefing = generalValue as boolean;
              break;
            case 'keepInventory':
              updatedConfig.keepInventory = generalValue as boolean;
              break;
            case 'reducedDebugInfo':
              updatedConfig.reducedDebugInfo = generalValue as boolean;
              break;
            case 'spectateOtherTeams':
              updatedConfig.spectateOtherTeams = generalValue as boolean;
              break;
            case 'announceAdvancements':
              updatedConfig.announceAdvancements = generalValue as boolean;
              break;
            case 'commandBlockOutput':
              updatedConfig.commandBlockOutput = generalValue as boolean;
              break;
            case 'naturalRegeneration':
              updatedConfig.naturalRegeneration = generalValue as boolean;
              break;
            case 'showDeathMessages':
              updatedConfig.showDeathMessages = generalValue as boolean;
              break;
            case 'sendCommandFeedback':
              updatedConfig.sendCommandFeedback = generalValue as boolean;
              break;
            case 'doLimitedCrafting':
              updatedConfig.doLimitedCrafting = generalValue as boolean;
              break;
            case 'maxEntityCramming':
              updatedConfig.maxEntityCramming = generalValue as number;
              break;
            case 'randomTickSpeed':
              updatedConfig.randomTickSpeed = generalValue as number;
              break;
            case 'maxWorldSize':
              updatedConfig.maxWorldSize = generalValue as number;
              break;
            case 'worldBorder':
              updatedConfig.worldBorder = generalValue as number;
              // Also sync with maxWorldSize since they map to the same property
              updatedConfig.maxWorldSize = generalValue as number;
              break;
            case 'spawnRadius':
              updatedConfig.spawnRadius = generalValue as number;
              // Also sync with spawnProtection since they map to the same property
              updatedConfig.spawnProtection = generalValue as number;
              break;
          }
        }
      });

      return updatedConfig;
    });
  }, []); // Empty dependency array since the function doesn't depend on any external values

  // Remove plugin
  const removePlugin = (index: number) => {
    setServerConfig({
      ...serverConfig,
      plugins: serverConfig.plugins.filter((_, i) => i !== index)
    });
  };

  // Remove mod
  const removeMod = (index: number) => {
    setServerConfig({
      ...serverConfig,
      mods: serverConfig.mods.filter((_, i) => i !== index)
    });
  };

  // Remove world file
  const removeWorldFile = () => {
    setServerConfig({
      ...serverConfig,
      worldFiles: null
    });
    if (worldFileRef.current) {
      worldFileRef.current.value = '';
    }
  };

  // Handle form submission with real-time deployment tracking
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null); // Clear any previous errors

    // Only the active tab is rendered, so the browser can not check required fields on the others
    const basicsError = !serverConfig.name.trim()
      ? 'Give your server a name.'
      : !SUBDOMAIN_PATTERN.test(serverConfig.subdomain)
        ? 'Choose an address using letters, numbers and hyphens (it can not start or end with a hyphen).'
        : null;

    if (basicsError) {
      selectTab('general');
      setError({ title: 'Check Your Settings', message: basicsError, type: 'warning' });
      return;
    }

    if (serverConfig.worldFiles && activeWorldCheck) {
      const verdict = activeWorldCheck.judgement;
      if (verdict.status === 'blocked' || (verdict.status === 'downgrade' && !serverConfig.worldDowngradeAccepted)) {
        selectTab('world');
        setError({
          title: verdict.status === 'blocked' ? 'This world cannot be used' : 'Confirm the world downgrade',
          message: verdict.status === 'blocked' ? verdict.message : 'The world was saved by a newer version. Downgrading is not supported: confirm that you understand the risk, remove the world, or choose a newer server version.',
          type: 'warning'
        });
        return;
      }
    }

    setIsCreating(true); // Show loading screen
    setCreationProgress(0);
    setCurrentStep('Initializing server creation...');

    console.log('Submitting server configuration:', serverConfig);

    // Validate analyzed files before submission
    const invalidPlugins = serverConfig.plugins.filter(file =>
      file.isAnalyzing || file.analysisError || (file.analysis?.errors?.length ?? 0) > 0
    );
    const invalidMods = serverConfig.mods.filter(file =>
      file.isAnalyzing || file.analysisError || (file.analysis?.errors?.length ?? 0) > 0
    );

    if (invalidPlugins.length > 0 || invalidMods.length > 0) {
      setIsCreating(false);
      setError({
        title: 'File Analysis Issues',
        message: `Please wait for file analysis to complete or remove files with errors. ${invalidPlugins.length > 0 ? `${invalidPlugins.length} plugin(s)` : ''} ${invalidMods.length > 0 ? `${invalidMods.length} mod(s)` : ''} have issues.`,
        type: 'warning'
      });
      return;
    }

    // Create a cleaned version of serverConfig for JSON serialization
    // Note: We'll need to handle file uploads separately via FormData or file upload endpoints
    const cleanedConfig = {
      ...serverConfig,
      // Remove File objects as they can't be JSON serialized
      plugins: serverConfig.plugins.map(file => ({
        name: file.name,
        size: file.size,
        type: file.type,
        lastModified: file.lastModified,
        analysis: file.analysis,
        // Include uploaded file information
        originalName: file.uploadedFileInfo?.originalName || file.name,
        filePath: file.uploadedFileInfo?.filePath || null,
        filename: file.uploadedFileInfo?.fileName || null,
        uploadedAt: file.uploadedFileInfo?.uploadedAt || new Date().toISOString(),
        mimetype: file.uploadedFileInfo?.type || file.type
      })),
      mods: serverConfig.mods.map(file => ({
        name: file.name,
        size: file.size,
        type: file.type,
        lastModified: file.lastModified,
        analysis: file.analysis,
        // Include uploaded file information
        originalName: file.uploadedFileInfo?.originalName || file.name,
        filePath: file.uploadedFileInfo?.filePath || null,
        filename: file.uploadedFileInfo?.fileName || null,
        uploadedAt: file.uploadedFileInfo?.uploadedAt || new Date().toISOString(),
        mimetype: file.uploadedFileInfo?.type || file.type
      })),
      // Include world file metadata if available
      worldFiles: serverConfig.worldFiles ? {
        name: serverConfig.worldFiles.name,
        size: serverConfig.worldFiles.size,
        type: serverConfig.worldFiles.type,
        lastModified: serverConfig.worldFiles.lastModified,
        analysis: serverConfig.worldFiles.analysis || null,
        // Include uploaded file information
        originalName: serverConfig.worldFiles.uploadedFileInfo?.originalName || serverConfig.worldFiles.name,
        filePath: serverConfig.worldFiles.uploadedFileInfo?.filePath || null,
        filename: serverConfig.worldFiles.uploadedFileInfo?.fileName || null,
        uploadedAt: serverConfig.worldFiles.uploadedFileInfo?.uploadedAt || new Date().toISOString(),
        mimetype: serverConfig.worldFiles.uploadedFileInfo?.type || serverConfig.worldFiles.type
      } : null,
    };

    try {
      // Step 1: Create server in database
      setCreationProgress(5);
      setCurrentStep('Creating server record in database...');

      const response = await fetch('/api/server/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(cleanedConfig),
      });

      if (response.status === 401) {
        setError({
          title: 'Authentication Required',
          message: 'You must be logged in to create a server configuration.',
          type: 'warning'
        });
        setIsCreating(false);
        router.push('/auth/login');
        return;
      }

      if (!response.ok) {
        const errorData = await response.json();
        setIsCreating(false);

        // Handle specific errors
        if (errorData.details && errorData.details.includes('E11000 duplicate key error')) {
          if (errorData.details.includes('email_1')) {
            setError({
              title: 'Multiple Servers Detected',
              message: 'You already have a server with this email address.',
              details: 'This suggests that there is an issue on the server side with handling multiple servers for the same user. Please contact the dev team for this error.',
              type: 'info'
            });
          } else if (errorData.details.includes('subdomain')) {
            setError({
              title: 'Subdomain Already Taken',
              message: 'The subdomain you chose is already in use. Please try a different one.',
              type: 'warning'
            });
          } else {
            setError({
              title: 'Duplicate Entry',
              message: 'Some of the information you entered conflicts with an existing server.',
              details: errorData.details,
              type: 'error'
            });
          }
        } else {
          setError({
            title: 'Server Creation Failed',
            message: errorData.error || 'An unexpected error occurred while creating your server.',
            details: errorData.details,
            type: 'error'
          });
        }
        return;
      }

      const data = await response.json();
      setServerId(data.serverId);
      setServerUniqueId(data.uniqueId);

      // Step 2: Start deployment process
      setCreationProgress(10);
      setCurrentStep('Starting deployment process...');

      const deployResponse = await fetch('/api/server/deploy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ serverId: data.serverId }),
      });

      if (!deployResponse.ok) {
        const deployErrorData = await deployResponse.json();
        setIsCreating(false);
        setError({
          title: 'Deployment Failed',
          message: deployErrorData.error || 'Failed to start server deployment.',
          details: deployErrorData.details,
          type: 'error'
        });
        return;
      }

      // Step 3: Poll for deployment status
      await pollDeploymentStatus(data.serverId);

    } catch (err) {
      setIsCreating(false);
      console.error('Network error:', err);
      setError({
        title: 'Network Error',
        message: 'Unable to connect to the server. Please check your internet connection and try again.',
        details: err instanceof globalThis.Error ? err.message : String(err),
        type: 'error'
      });
    }
  };

  // Keep an active elapsed timer running during server creation so long container waits clearly show liveness
  useEffect(() => {
    if (!isCreating || creationSuccess) return;
    const startedAt = Date.now();
    const resetTimer = setTimeout(() => setElapsedSeconds(0), 0);
    const interval = setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => {
      clearTimeout(resetTimer);
      clearInterval(interval);
    };
  }, [isCreating, creationSuccess]);

  const formatElapsed = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
  };

  // Poll deployment status for real-time updates
  const pollDeploymentStatus = async (serverId: string) => {
    const maxAttempts = 240; // 6 minutes at 1.5-second intervals
    let attempts = 0;

    const poll = async () => {
      try {
        const statusResponse = await fetch(`/api/server/deploy?serverId=${serverId}`);

        if (!statusResponse.ok) {
          throw new globalThis.Error('Failed to get deployment status');
        }

        const status = await statusResponse.json();

        // Update UI with real deployment status (never jump backwards)
        setCreationProgress(prev => Math.max(prev, Number(status.progress) || 0));
        setCurrentStep(status.currentStep);
        setDeploymentSteps(status.steps || []);

        if (status.status === 'completed') {
          // Step 4: Upload files after deployment completes
          await uploadFilesToServer(serverId);

          setCreationProgress(100);
          setCreationSuccess(true);

          // Redirect after 5 seconds
          setTimeout(() => {
            router.push('/manager/dashboard');
          }, 10000);
          return;
        }

        if (status.status === 'failed') {
          setIsCreating(false);
          setCanRetryDeployment(true);
          setError({
            title: 'Deployment Failed',
            message: status.error || 'Server deployment failed.',
            type: 'error'
          });
          return;
        }

        // Continue polling if still running
        if (status.status === 'running' && attempts < maxAttempts) {
          attempts++;
          setTimeout(poll, 1500);
        } else if (attempts >= maxAttempts) {
          setIsCreating(false);
          setError({
            title: 'Deployment Timeout',
            message: 'Server deployment is taking longer than expected. Please check your server dashboard.',
            type: 'warning'
          });
        }

      } catch (error) {
        console.error('Error polling deployment status:', error);
        attempts++;
        if (attempts < maxAttempts) {
          setTimeout(poll, 2500);
        } else {
          setIsCreating(false);
          setError({
            title: 'Status Check Failed',
            message: 'Unable to check deployment status. Your server may still be deploying.',
            type: 'warning'
          });
        }
      }
    };

    // Start polling quickly so early steps are visible
    setTimeout(poll, 600);
  };

  // Upload files to server after deployment completes
  const uploadFilesToServer = async (serverId: string) => {
    try {
      const filesToUpload = [];

      // Collect all files to upload
      if (serverConfig.worldFiles) {
        filesToUpload.push({
          file: serverConfig.worldFiles,
          type: 'world',
          name: 'World File'
        });
      }

      // Add plugins
      serverConfig.plugins.forEach((plugin, index) => {
        filesToUpload.push({
          file: plugin,
          type: 'plugins',
          name: `Plugin ${index + 1}`
        });
      });

      // Add mods
      serverConfig.mods.forEach((mod, index) => {
        filesToUpload.push({
          file: mod,
          type: 'mods',
          name: `Mod ${index + 1}`
        });
      });

      if (filesToUpload.length === 0) {
        return; // No files to upload
      }

      setCreationProgress(prev => Math.max(prev, 92));
      setCurrentStep('Uploading files to server...');

      // Upload files sequentially to avoid overwhelming the server
      for (let i = 0; i < filesToUpload.length; i++) {
        const { file, type, name } = filesToUpload[i];

        setCurrentStep(`Uploading ${name}...`);
        setCreationProgress(prev => Math.max(prev, Math.round(92 + (i / filesToUpload.length) * 6)));

        const formData = new FormData();
        formData.append('serverId', serverId);
        formData.append('fileType', type);
        formData.append('file', file);

        // Include analysis data if available
        if (file.analysis) {
          formData.append('analysis', JSON.stringify(file.analysis));
        }

        const uploadResponse = await fetch('/api/server/files/upload', {
          method: 'POST',
          body: formData
        });

        if (!uploadResponse.ok) {
          const uploadError = await uploadResponse.json();
          console.error(`Failed to upload ${name}:`, uploadError);

          // For now, we'll continue with other files even if one fails
          // In the future, we might want to show warnings to the user
          setDeploymentSteps(prev => [...prev, {
            id: `upload-${type}-${i}`,
            name: `Upload ${name}`,
            status: 'failed' as const,
            message: `Failed to upload ${name}`,
            error: uploadError.error || 'Unknown error'
          }]);
        } else {
          setDeploymentSteps(prev => [...prev, {
            id: `upload-${type}-${i}`,
            name: `Upload ${name}`,
            status: 'completed' as const,
            message: `Successfully uploaded ${name}`
          }]);
        }
      }

      setCreationProgress(95);
      setCurrentStep('Finalizing server setup...');

    } catch (err: unknown) {
      console.error('Error uploading files:', err);
      setDeploymentSteps(prev => [...prev, {
        id: 'upload-error',
        name: 'File Upload Error',
        status: 'failed' as const,
        message: 'Some files failed to upload',
        error: String(err)
      }]);
    }
  };

  // Retry deployment function
  const retryDeployment = async () => {
    if (!serverId) return;

    setError(null);
    setIsCreating(true);
    setCanRetryDeployment(false);
    setCreationProgress(0);
    setCurrentStep('Retrying deployment...');

    try {
      const deployResponse = await fetch('/api/server/deploy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ serverId: serverId }),
      });

      if (!deployResponse.ok) {
        const deployErrorData = await deployResponse.json();
        setIsCreating(false);
        setCanRetryDeployment(true);
        setError({
          title: 'Retry Failed',
          message: deployErrorData.error || 'Failed to retry server deployment.',
          details: deployErrorData.details,
          type: 'error'
        });
        return;
      }

      // Start polling again
      await pollDeploymentStatus(serverId);

    } catch (err) {
      setIsCreating(false);
      setCanRetryDeployment(true);
      console.error('Retry error:', err);
      setError({
        title: 'Retry Error',
        message: 'Unable to retry deployment. Please check your connection and try again.',
        details: err instanceof globalThis.Error ? err.message : String(err),
        type: 'error'
      });
    }
  };

  // When the single proxy uses Velocity modern forwarding, versions under 1.13 are unsupported and excluded
  const lockedToProxy = Boolean(plan && plan.hasProxy && plan.forwarding && !plan.isAdmin);
  const selectableVersions = plan && plan.minVersion
    ? versions.filter(version => version === 'LATEST' || version === 'SNAPSHOT' || compareMinecraftVersions(version, plan.minVersion as string) >= 0)
    : versions;

  useEffect(() => {
    if (!plan || plan.allowed || selectableVersions.length === 0) return;
    // The chosen version cannot join the proxy network: move to the newest one that can
    setServerConfig(previous => ({ ...previous, version: selectableVersions[0] }));
  }, [plan, selectableVersions]);

  const stepIndex = tabs.findIndex(tab => tab.id === activeTab);

  return (
    <main className={styles.serverGenerator} style={{ backgroundImage: `url('${createBackground.src}')` }}>
      {/* Loading/Success Overlay */}
      {(isCreating || creationSuccess) && (
        <div className={styles.creationOverlay}>
          <div className={styles.creationModal}>
            {!creationSuccess ? (
              // Loading State
              <>
                <div className={styles.loadingIcon}>
                  <div className={styles.spinner}></div>
                </div>
                <h2 className={styles.creationTitle}>Creating Your Server</h2>
                <p className={styles.creationMessage}>
                  Please wait while we set up your Minecraft server...
                </p>
                <div className={styles.liveActivityBar} role="status" aria-live="polite">
                  <span className={styles.liveActivityLeft}>
                    <span className={styles.livePulseDot} aria-hidden="true" />
                    Still working
                  </span>
                  <span className={styles.liveElapsed}>Elapsed: {formatElapsed(elapsedSeconds)}</span>
                </div>
                <div className={styles.progressBar}>
                  <div
                    className={styles.progressFill}
                    style={{ width: `${creationProgress}%` }}
                  ></div>
                </div>
                <p className={styles.progressText}>{Math.round(creationProgress)}% Complete</p>
                <p className={styles.currentStepText}>{currentStep}</p>
                {elapsedSeconds >= 10 && (
                  <p className={styles.longWaitHint}>
                    First-time server initialization downloads Minecraft, applies patches, and generates world files — this can take 1–3 minutes.
                  </p>
                )}
                <div className={styles.creationSteps}>
                  {deploymentSteps.length > 0 ? (
                    deploymentSteps.map((step) => (
                      <div
                        key={step.id}
                        className={`${styles.step} ${step.status === 'completed' ? styles.completed :
                          step.status === 'running' ? styles.running :
                            step.status === 'failed' ? styles.failed : ''
                          }`}
                      >
                        <span className={styles.stepIcon}>
                          {step.status === 'completed' ? '✓' :
                            step.status === 'running' ? '⟳' :
                              step.status === 'failed' ? '✗' : '○'}
                        </span>
                        <span className={styles.stepName}>{step.name}</span>
                        {step.message && step.message !== step.name && (
                          <span className={styles.stepMessage}>- {step.message}</span>
                        )}
                        {step.error && (
                          <span className={styles.stepError}>Error: {step.error}</span>
                        )}
                      </div>
                    ))
                  ) : (
                    // Fallback to static steps if no dynamic steps available
                    <>
                      <div className={`${styles.step} ${creationProgress >= 20 ? styles.completed : ''}`}>
                        <span className={styles.stepIcon}>✓</span>
                        <span className={styles.stepName}>Validating configuration</span>
                      </div>
                      <div className={`${styles.step} ${creationProgress >= 40 ? styles.completed : ''}`}>
                        <span className={styles.stepIcon}>✓</span>
                        <span className={styles.stepName}>Setting up server environment</span>
                      </div>
                      <div className={`${styles.step} ${creationProgress >= 60 ? styles.completed : ''}`}>
                        <span className={styles.stepIcon}>✓</span>
                        <span className={styles.stepName}>Installing Minecraft server</span>
                      </div>
                      <div className={`${styles.step} ${creationProgress >= 80 ? styles.completed : ''}`}>
                        <span className={styles.stepIcon}>✓</span>
                        <span className={styles.stepName}>Configuring server properties</span>
                      </div>
                      <div className={`${styles.step} ${creationProgress >= 100 ? styles.completed : ''}`}>
                        <span className={styles.stepIcon}>✓</span>
                        <span className={styles.stepName}>Finalizing setup</span>
                      </div>
                    </>
                  )}
                </div>
              </>
            ) : (
              // Success State
              <>
                <div className={styles.successIcon}>
                  <div className={styles.checkmark}>✓</div>
                </div>
                <h2 className={styles.creationTitle}>Server Created Successfully!</h2>
                <p className={styles.creationMessage}>
                  Your Minecraft server &quot;{serverConfig.name}&quot; has been created and deployed successfully.
                </p>
                {serverUniqueId && (
                  <div className={styles.serverDetails}>
                    <h3>Server Information</h3>
                    <p><strong>Server Name:</strong> {serverConfig.name}</p>
                    <p><strong>Server Type:</strong> {serverConfig.serverType.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')}</p>
                    <p><strong>Minecraft Version:</strong> {serverConfig.version}</p>
                    <p><strong>Connection:</strong> {serverConfig.subdomain}.{serverDomain}</p>
                  </div>
                )}
                <p className={styles.redirectMessage}>
                  You will be redirected to your server dashboard in a few seconds where you can manage, start, and monitor your server.
                </p>
                <p className={styles.redirectMessage}>
                  Redirecting to server dashboard in 5 seconds...
                </p>
              </>
            )}
          </div>
        </div>
      )}

      <div className={styles.container}>
        <div className={styles.header}>
          <h1 className={styles.pageTitle}>Create New Server</h1>
        </div>

        {error && (
          <Error
            title={error.title}
            message={error.message}
            details={error.details}
            type={error.type}
            onClose={() => setError(null)}
          />
        )}

        {plan?.isAdmin && (
          <div className={styles.tabs} role="tablist" aria-label="What to create">
            <TabButton tab={{ id: 'server', label: 'Server', icon: FiServer }} isActive={createMode === 'server'} onClick={() => selectCreateMode('server')} />
            <TabButton tab={{ id: 'proxy', label: 'Proxy', icon: FiGlobe }} isActive={createMode === 'proxy'} onClick={() => selectCreateMode('proxy')} />
          </div>
        )}
        {plan?.isAdmin && createMode === 'proxy' && <ProxyCreatePanel />}

        <div className={styles.createLayout} style={createMode === 'proxy' && plan?.isAdmin ? { display: 'none' } : undefined}>
        <div>
        <div className={styles.tabs}>
          {tabs.map(tab => (
            <TabButton
              key={tab.id}
              tab={tab}
              isActive={activeTab === tab.id}
              onClick={() => selectTab(tab.id)}
            />
          ))}
        </div>

        <form onSubmit={handleSubmit}>
          {/* General Settings Tab */}
          {activeTab === 'general' && (
            <div className={styles.formSection}>
              <h2 className={styles.sectionTitle}>Server Configuration</h2>
              <div className={styles.formRow}>
                <div className={styles.formGroup}>
                  <label htmlFor="name">Server Name</label>
                  <input
                    type="text"
                    id="name"
                    name="name"
                    value={serverConfig.name}
                    onChange={handleChange}
                    required
                    placeholder="My Minecraft Server"
                  />
                </div>

                <div className={styles.formGroup}>
                  <label htmlFor="serverType">Server Type</label>
                  <select
                    id="serverType"
                    name="serverType"
                    value={serverTypes.find(type => type.id === serverConfig.serverType)?.id || ''}
                    onChange={handleChange}
                  >
                    {SERVER_TYPE_GROUPS.map(group => {
                      const members = serverTypes.filter(type => group.families.includes(getServerType(type.id)?.family ?? 'other'));
                      return members.length > 0 ? (
                        <optgroup key={group.label} label={group.label}>
                          {members.map(type => (
                            <option key={type.id} value={type.id}>{type.name}</option>
                          ))}
                        </optgroup>
                      ) : null;
                    })}
                  </select>
                  {getServerType(serverConfig.serverType)?.description && (
                    <small className={styles.fieldHint}>{getServerType(serverConfig.serverType)?.description}</small>
                  )}
                </div>
              </div>

              <div className={styles.formRow}>
                <div className={styles.formGroup}>
                  <label htmlFor="version">Minecraft Version</label>
                  {getServerType(serverConfig.serverType)?.versionFromPack ? (
                    <small className={styles.fieldHint}>The modpack decides the Minecraft version. Pick the pack on the Modpack tab.</small>
                  ) : (
                    <>
                      <select
                        id="version"
                        name="version"
                        value={serverConfig.version}
                        onChange={handleChange}
                        disabled={versionsLoading}
                      >
                        {selectableVersions.map(version => (
                          <option key={version} value={version}>{version}</option>
                        ))}
                      </select>
                      {versionSource === 'fallback' && (
                        <small className={styles.fieldHint}>
                          The version list of this server software could not be loaded, so all Minecraft releases are shown. Some may not be available.
                        </small>
                      )}
                    </>
                  )}
                </div>

                <div className={styles.formGroup}>
                  <label htmlFor="maxPlayers">Max Players</label>
                  <input
                    type="number"
                    id="maxPlayers"
                    name="maxPlayers"
                    min="1"
                    max="100"
                    value={serverConfig.maxPlayers}
                    onChange={handleChange}
                  />
                </div>
              </div>

              <div className={styles.formGroup}>
                <label htmlFor="description">Server Description</label>
                <textarea
                  id="description"
                  name="description"
                  value={serverConfig.description}
                  onChange={handleChange}
                  placeholder="Describe your server..."
                />
              </div>

              <div className={styles.formGroup}>
                <label htmlFor="subdomain">Server IP / Address</label>
                <div className={styles.subdomain}>
                  <input
                    type="text"
                    id="subdomain"
                    name="subdomain"
                    value={serverConfig.subdomain}
                    onChange={handleChange}
                    required
                    placeholder="Choose a subdomain (e.g. myserver)"
                    maxLength={50}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    aria-describedby="subdomain-hint"
                  />
                  <span>.{serverDomain}</span>
                </div>
                <p id="subdomain-hint" className={styles.fieldHint}>
                  Players join with this address. Use lowercase letters, numbers and hyphens.
                </p>
                <div className={styles.fullAddress}>
                  <strong>Full Address:</strong> <span>{serverConfig.subdomain || <em>subdomain</em>}.{serverDomain}</span>
                </div>
              </div>

              <RadioGroup
                name="gameMode"
                options={gameModes}
                selectedValue={serverConfig.gameMode}
                onChange={handleChange}
                label="Game Mode"
              />

              <RadioGroup
                name="difficulty"
                options={difficulties}
                selectedValue={serverConfig.difficulty}
                onChange={handleChange}
                label="Difficulty"
              />

              <h3 className={styles.sectionSubtitle}>More settings</h3>
              <ItzgOptionsPanel
                type={serverConfig.serverType}
                version={serverConfig.version}
                tab="general"
                values={serverConfig.itzgEnv ?? {}}
                onChange={handleItzgChange}
                omitFormManaged
              />
            </div>
          )}

          {/* World Settings Tab */}
          {activeTab === 'world' && (
            <div className={styles.formSection}>
              <h2 className={styles.sectionTitle}>World Configuration</h2>

              <RadioGroup
                name="worldGeneration"
                options={[
                  { value: 'new', label: 'Generate New World' },
                  { value: 'import', label: 'Import Existing World' }
                ]}
                selectedValue={!serverConfig.worldFiles ? 'new' : 'import'}
                onChange={(e) => {
                  if (e.target.value === 'new') {
                    removeWorldFile();
                  } else if (e.target.value === 'import') {
                    if (worldFileRef.current) {
                      worldFileRef.current.click();
                    }
                  }
                }}
                label="World Generation"
              />

              {!serverConfig.worldFiles ? (
                <>
                  <div className={styles.formGroup}>
                    <label htmlFor="seed">World Seed (optional)</label>
                    <input
                      type="text"
                      id="seed"
                      name="seed"
                      value={serverConfig.seed || ''}
                      onChange={handleChange}
                      placeholder="Leave blank for random seed"
                    />
                  </div>

                  <div className={styles.formGroup}>
                    <label htmlFor="worldType">World Type</label>
                    <select
                      id="worldType"
                      name="worldType"
                      value={serverConfig.worldType}
                      onChange={handleChange}
                    >
                      {worldTypes.map(type => (
                        <option key={type.id} value={type.id}>{type.name}</option>
                      ))}
                    </select>
                  </div>
                </>
              ) : (
                <div className={styles.formGroup}>
                  <label>Uploaded World File</label>
                  <div className={styles.uploadedFile}>
                    <FiFileText />
                    <span className={styles.fileName}>{serverConfig.worldFiles.name}</span>
                    <button
                      type="button"
                      className={styles.removeButton}
                      onClick={removeWorldFile}
                    >
                      <FiTrash2 />
                    </button>
                  </div>
                </div>
              )}

              {serverConfig.worldFiles && activeWorldCheck && (
                <WorldVerdict
                  judgement={activeWorldCheck.judgement}
                  levelName={activeWorldCheck.levelName}
                  accepted={serverConfig.worldDowngradeAccepted === true}
                  onAccept={value => setServerConfig(previous => ({ ...previous, worldDowngradeAccepted: value }))}
                />
              )}

              <input
                type="file"
                ref={worldFileRef}
                style={{ display: 'none' }}
                accept=".zip,.rar,.7zip,.gz,.tar"
                onChange={handleWorldFileUpload}
              />

              <CheckboxGroup
                serverConfig={serverConfig}
                onChange={handleChange}
                label="World Features"
                options={worldFeatures}
              />

              <RangeInput
                id="spawnProtection"
                name="spawnProtection"
                label="Spawn Protection Radius"
                min={0}
                max={64}
                value={serverConfig.spawnProtection}
                onChange={handleChange}
                unit="blocks"
              />

              <RangeInput
                id="viewDistance"
                name="viewDistance"
                label="View Distance"
                min={3}
                max={32}
                value={serverConfig.viewDistance}
                onChange={handleChange}
                unit="chunks"
              />

              <h3 className={styles.sectionSubtitle}>More settings</h3>
              <ItzgOptionsPanel
                type={serverConfig.serverType}
                version={serverConfig.version}
                tab="world"
                values={serverConfig.itzgEnv ?? {}}
                onChange={handleItzgChange}
                omitFormManaged
              />
            </div>
          )}

          {/* Plugins & Mods Tab */}
          {activeTab === 'mods' && (
            <div className={styles.formSection}>
              <h2 className={styles.sectionTitle}>{
                getServerType(serverConfig.serverType)?.versionFromPack
                  ? 'Modpack'
                  : supportsPlugins(serverConfig.serverType) && supportsMods(serverConfig.serverType)
                    ? 'Plugins & Mods'
                    : supportsPlugins(serverConfig.serverType)
                      ? 'Plugins'
                      : 'Mods'
              }</h2>

              {(supportsPlugins(serverConfig.serverType) || (supportsMods(serverConfig.serverType) && !getServerType(serverConfig.serverType)?.versionFromPack)) && (
                <AddonLinkPicker
                  links={serverConfig.addons ?? []}
                  onChange={links => setServerConfig(previous => ({ ...previous, addons: links }))}
                  allowOther={plan?.isAdmin === true}
                  noun={supportsPlugins(serverConfig.serverType) && supportsMods(serverConfig.serverType) ? 'plugins and mods' : supportsPlugins(serverConfig.serverType) ? 'plugins' : 'mods'}
                  serverCapabilities={{
                    plugins: supportsPlugins(serverConfig.serverType),
                    mods: supportsMods(serverConfig.serverType),
                    type: serverConfig.serverType,
                    typeName: getServerType(serverConfig.serverType)?.name,
                  }}
                />
              )}

              {/* Jar files can run any code, so only administrators add them while a server is created. Everyone else can add
                  them later when uploads are switched on for the server. */}
              {plan?.isAdmin && supportsPlugins(serverConfig.serverType) && (
                <FileUploadSection
                  label="Plugin files"
                  files={serverConfig.plugins}
                  onUpload={handlePluginsUpload}
                  onRemove={removePlugin}
                  fileRef={pluginsRef}
                  fileType=".jar"
                  uploadText="Click to upload plugin files (.jar)"
                />
              )}

              {plan?.isAdmin && supportsMods(serverConfig.serverType) && !getServerType(serverConfig.serverType)?.versionFromPack && (
                <FileUploadSection
                  label="Mod files"
                  files={serverConfig.mods}
                  onUpload={handleModsUpload}
                  onRemove={removeMod}
                  fileRef={modsRef}
                  fileType=".jar"
                  uploadText="Click to upload mod files (.jar)"
                />
              )}

              {!supportsPlugins(serverConfig.serverType) && !supportsMods(serverConfig.serverType) && (
                <p>{getServerType(serverConfig.serverType)?.name ?? 'This server type'} does not load plugins or mods. Choose Paper or Spigot for plugins, or Fabric or Forge for mods.</p>
              )}

              <ItzgOptionsPanel
                type={serverConfig.serverType}
                version={serverConfig.version}
                tab="mods"
                values={serverConfig.itzgEnv ?? {}}
                onChange={handleItzgChange}
              />
            </div>
          )}

          {/* Advanced Tab */}
          {activeTab === 'advanced' && (
            <>
              <ServerPropertiesSection
                version={serverConfig.version}
                onPropertiesChange={handleServerPropertiesChange}
                initialProperties={serverConfig.serverProperties}
                lockedKeys={lockedToProxy ? ['online-mode', 'prevent-proxy-connections', 'enforce-secure-profile'] : []}
              />
              <div className={styles.formSection}>
                <h2 className={styles.sectionTitle}>Container Settings</h2>
                <p className={styles.sectionHint}>
                  Settings of the server software, Java, logging and everything else the Minecraft container understands.
                  Anything you leave on its default is not written at all.
                </p>
                <ItzgOptionsPanel
                  type={serverConfig.serverType}
                  version={serverConfig.version}
                  tab="advanced"
                  values={serverConfig.itzgEnv ?? {}}
                  onChange={handleItzgChange}
                  showPlatformInfo
                  lockedEnv={lockedToProxy ? ['ONLINE_MODE', 'PREVENT_PROXY_CONNECTIONS', 'ENFORCE_SECURE_PROFILE'] : []}
                />
              </div>
            </>
          )}

          <div className={styles.stepNav}>
            <button type="button" className={`${styles.button} ${styles.secondary}`} disabled={stepIndex <= 0} onClick={() => selectTab(tabs[Math.max(0, stepIndex - 1)].id)}>
              Back
            </button>
            {stepIndex < tabs.length - 1 && (
              <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={() => selectTab(tabs[stepIndex + 1].id)}>
                Next
              </button>
            )}
          </div>

          {error && (
            <Error
              title={error.title}
              message={error.message}
              details={error.details}
              type={error.type}
              onClose={() => setError(null)}
            />
          )}

          {fullyLoaded && (
            <div className={styles.actionButtons}>
              <button type="submit" className={`${styles.button} ${styles.primary}`} disabled={Boolean(plan && !plan.allowed)}>
                Create Server
              </button>
            </div>
          )}
        </form>
        </div>
        <aside className={styles.createSide}>
          <NetworkPanel version={serverConfig.version} onPlan={setPlan} />
          <div className={styles.serverPreview}>
            <h2 className={styles.sectionTitle}>Summary</h2>
            <div className={styles.previewInfo}>
              <PreviewDetail label="Name" value={serverConfig.name || 'Unnamed Server'} />
              <PreviewDetail label="Type" value={serverTypes.find(t => t.id === serverConfig.serverType)?.name || 'Vanilla'} />
              <PreviewDetail label="Version" value={serverConfig.version} />
              <PreviewDetail label="Address" value={serverConfig.subdomain ? `${serverConfig.subdomain}${serverDomain ? `.${serverDomain}` : ''}` : 'not chosen yet'} />
              <PreviewDetail label="Game Mode" value={serverConfig.gameMode} />
              <PreviewDetail label="Difficulty" value={serverConfig.difficulty} />
              <PreviewDetail label="World" value={serverConfig.worldFiles ? 'Custom World Import' : 'New Generated World'} />
              <PreviewDetail label="Plugins and mods" value={`${serverConfig.plugins.length + serverConfig.mods.length + (serverConfig.addons?.length ?? 0)}`} />
              <PreviewDetail label="Max Players" value={serverConfig.maxPlayers} />
              <p className={styles.previewNote}>Everything here can be changed later in the server dashboard.</p>
            </div>
          </div>
        </aside>
        </div>

        {/* Retry Deployment Button */}
        {canRetryDeployment && (
          <div className={styles.retrySection}>
            <h3>Deployment Failed</h3>
            <p>The server was created but deployment failed. You can retry the deployment process.</p>
            <button
              onClick={retryDeployment}
              className={`${styles.button} ${styles.secondary}`}
              disabled={isCreating}
            >
              {isCreating ? 'Retrying...' : 'Retry Deployment'}
            </button>
          </div>
        )}
      </div>
    </main>
  );
}