/** Local pixel-art Minecraft Education Edition join-code icon assets in /public/edu-icons/. */
const ICON_SLUGS: Record<string, string> = {
    book: 'book',
    balloon: 'balloon',
    rail: 'rail',
    alex: 'alex',
    cookie: 'cookie',
    fish: 'fish',
    agent: 'agent',
    cake: 'cake',
    pickaxe: 'pickaxe',
    'water bucket': 'water-bucket',
    steve: 'steve',
    apple: 'apple',
    carrot: 'carrot',
    panda: 'panda',
    sign: 'sign',
    potion: 'potion',
    map: 'map',
    llama: 'llama',
};

const FALLBACK_ICONS: Record<string, string> = {
    book: '📖', balloon: '🎈', rail: '🛤️', alex: '👩', cookie: '🍪', fish: '🐟', agent: '🤖', cake: '🎂',
    pickaxe: '⛏️', 'water bucket': '🪣', steve: '🧑', apple: '🍎', carrot: '🥕', panda: '🐼', sign: '🪧',
    potion: '🧪', map: '🗺️', llama: '🦙',
};

export function eduIconSrc(name: string): string | null {
    const slug = ICON_SLUGS[name.trim().toLowerCase()];
    return slug ? `/edu-icons/${slug}.svg` : null;
}

export function eduIcon(name: string): string {
    return FALLBACK_ICONS[name.trim().toLowerCase()] ?? '🟩';
}
