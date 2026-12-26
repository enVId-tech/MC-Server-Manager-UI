export const SERVER_TABS = [
    'overview',
    'players',
    'console',
    'files',
    'backups',
    'addons',
    'world',
    'settings',
    'network',
    'admin',
] as const;
export type ServerTabRoute = (typeof SERVER_TABS)[number];

export const SETTINGS_TABS = ['general', 'world', 'mods', 'advanced', 'properties'] as const;
export type SettingsTabRoute = (typeof SETTINGS_TABS)[number];

export const PLAYER_FILTERS = ['all', 'online', 'offline', 'banned'] as const;
export type PlayerFilterRoute = (typeof PLAYER_FILTERS)[number];

export const ADMIN_SECTIONS = [
    'overview',
    'servers',
    'proxies',
    'ports',
    'users',
    'backups',
    'docker',
    'settings',
] as const;
export type AdminSectionRoute = (typeof ADMIN_SECTIONS)[number];

export const DASHBOARD_SECTIONS = ['servers', 'network'] as const;
export type DashboardSectionRoute = (typeof DASHBOARD_SECTIONS)[number];

export const CREATE_MODES = ['server', 'proxy'] as const;
export type CreateModeRoute = (typeof CREATE_MODES)[number];

export const CREATE_TABS = ['general', 'world', 'mods', 'advanced'] as const;
export type CreateTabRoute = (typeof CREATE_TABS)[number];

export const ACCOUNT_TABS = ['profile'] as const;
export type AccountTabRoute = (typeof ACCOUNT_TABS)[number];

function isOneOf<T extends string>(list: readonly T[], value: string | undefined): value is T {
    return typeof value === 'string' && (list as readonly string[]).includes(value);
}

export function parseServerTabSegments(segments?: string[]): {
    tab: ServerTabRoute;
    settingsTab?: SettingsTabRoute;
    playerFilter?: PlayerFilterRoute;
} | null {
    if (!segments || segments.length === 0) return { tab: 'overview' };
    if (segments.length > 2) return null;

    const [first, second] = segments;
    if (!isOneOf(SERVER_TABS, first)) return null;

    if (second === undefined) {
        return { tab: first };
    }
    if (first === 'settings' && isOneOf(SETTINGS_TABS, second)) {
        return { tab: 'settings', settingsTab: second };
    }
    if (first === 'players' && isOneOf(PLAYER_FILTERS, second)) {
        return { tab: 'players', playerFilter: second };
    }
    return null;
}

export function buildServerTabPath(
    slug: string,
    tab: ServerTabRoute,
    subtab?: SettingsTabRoute | PlayerFilterRoute,
): string {
    const base = `/manager/servers/${encodeURIComponent(slug)}/${tab}`;
    if (tab === 'settings' && subtab && isOneOf(SETTINGS_TABS, subtab)) {
        return `${base}/${subtab}`;
    }
    if (tab === 'players' && subtab && isOneOf(PLAYER_FILTERS, subtab)) {
        return `${base}/${subtab}`;
    }
    return base;
}

export function parseAdminSection(value?: string): AdminSectionRoute | null {
    if (!value) return 'overview';
    return isOneOf(ADMIN_SECTIONS, value) ? value : null;
}

export function buildAdminSectionPath(section: AdminSectionRoute): string {
    return `/admin/${section}`;
}

export function parseDashboardSection(value?: string): DashboardSectionRoute | null {
    if (!value) return 'servers';
    return isOneOf(DASHBOARD_SECTIONS, value) ? value : null;
}

export function buildDashboardSectionPath(section: DashboardSectionRoute): string {
    return `/manager/dashboard/${section}`;
}

export function parseCreateSegments(segments?: string[]): {
    mode: CreateModeRoute;
    tab: CreateTabRoute;
} | null {
    if (!segments || segments.length === 0) return { mode: 'server', tab: 'general' };
    if (segments.length === 1) {
        const [first] = segments;
        if (first === 'proxy') return { mode: 'proxy', tab: 'general' };
        if (first === 'server') return { mode: 'server', tab: 'general' };
        if (isOneOf(CREATE_TABS, first)) return { mode: 'server', tab: first };
        return null;
    }
    if (segments.length === 2 && segments[0] === 'server' && isOneOf(CREATE_TABS, segments[1])) {
        return { mode: 'server', tab: segments[1] };
    }
    return null;
}

export function buildCreatePath(mode: CreateModeRoute, tab: CreateTabRoute = 'general'): string {
    if (mode === 'proxy') return '/manager/servers/create/proxy';
    return `/manager/servers/create/${tab}`;
}

export function parseAccountTab(value?: string): AccountTabRoute | null {
    if (!value) return 'profile';
    return isOneOf(ACCOUNT_TABS, value) ? value : null;
}

export function buildAccountTabPath(tab: AccountTabRoute): string {
    return `/account/${tab}`;
}
