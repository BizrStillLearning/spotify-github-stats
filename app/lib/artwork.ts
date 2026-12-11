// Artwork fallback via Deezer's public search API (no key, no account).
// Used when the primary source has no cover (e.g. listens without a MusicBrainz match)
// and for artist pictures, which neither ListenBrainz nor Last.fm provide.

const DEEZER_API = 'https://api.deezer.com';
const LOOKUP_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const cache = new Map<string, { url: string | null; expiresAt: number }>();

interface DeezerSearch<T> {
    data?: T[];
}

function clean(value: string): string {
    // Strip "feat." credits and bracketed edition notes that hurt search matching.
    return value
        .replace(/\s*[([][^)\]]*(feat\.?|ft\.|remaster|deluxe|edition|version)[^)\]]*[)\]]/gi, '')
        .replace(/\s+(feat\.?|ft\.)\s+.*$/i, '')
        .trim();
}

async function lookup<T>(key: string, path: string, pick: (item: T) => string | undefined): Promise<string | null> {
    const hit = cache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.url;

    let url: string | null = null;
    try {
        const res = await fetch(`${DEEZER_API}${path}`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        });
        if (res.ok) {
            const body = (await res.json()) as DeezerSearch<T>;
            const first = body.data?.[0];
            url = (first && pick(first)) || null;
        }
    } catch {
        url = null;
    }
    cache.set(key, { url, expiresAt: Date.now() + CACHE_TTL_MS });
    return url;
}

export function findAlbumCover(artist: string, album: string): Promise<string | null> {
    const q = `${clean(artist)} ${clean(album)}`.trim();
    if (!q) return Promise.resolve(null);
    return lookup<{ cover_big?: string; cover_medium?: string }>(
        `album:${q.toLowerCase()}`,
        `/search/album?limit=1&q=${encodeURIComponent(q)}`,
        (a) => a.cover_medium || a.cover_big
    );
}

export function findTrackCover(artist: string, title: string): Promise<string | null> {
    const q = `${clean(artist)} ${clean(title)}`.trim();
    if (!q) return Promise.resolve(null);
    return lookup<{ album?: { cover_big?: string; cover_medium?: string } }>(
        `track:${q.toLowerCase()}`,
        `/search/track?limit=1&q=${encodeURIComponent(q)}`,
        (t) => t.album?.cover_medium || t.album?.cover_big
    );
}

export function findArtistImage(artist: string): Promise<string | null> {
    const q = clean(artist);
    if (!q) return Promise.resolve(null);
    return lookup<{ picture_big?: string; picture_medium?: string }>(
        `artist:${q.toLowerCase()}`,
        `/search/artist?limit=1&q=${encodeURIComponent(q)}`,
        (a) => {
            const pic = a.picture_medium || a.picture_big;
            // Deezer's generic silhouette has an empty image hash: "/images/artist//".
            return pic && !pic.includes('/artist//') ? pic : undefined;
        }
    );
}
