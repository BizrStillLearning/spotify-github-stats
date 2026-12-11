// ListenBrainz (https://listenbrainz.org) data source.
// Public listening data is readable without any API key or paid account, and a
// Spotify account can be linked at https://listenbrainz.org/settings/music-services/details/
import {
    AlbumItem,
    FETCH_TIMEOUT_MS,
    TrackItem,
    imageToBase64,
    normalizeText,
    timeAgoFromUts,
} from './lastfm';

const API_BASE = 'https://api.listenbrainz.org/1';
const DEFAULT_USERNAME = 'kaizer86';

function resolveUsername(username?: string | null): string {
    return (username || process.env.LISTENBRAINZ_USERNAME || DEFAULT_USERNAME).trim() || DEFAULT_USERNAME;
}
const TRACK_CACHE_TTL_MS = 30_000;
const ALBUM_CACHE_TTL_MS = 300_000;

interface LbTrackMetadata {
    track_name: string;
    artist_name: string;
    release_name?: string;
    additional_info?: { release_mbid?: string };
    mbid_mapping?: { caa_id?: number; caa_release_mbid?: string; release_mbid?: string };
}

interface LbListen {
    listened_at?: number;
    playing_now?: boolean;
    track_metadata: LbTrackMetadata;
}

interface LbReleaseGroup {
    release_group_name: string;
    release_group_mbid?: string;
    artist_name: string;
    listen_count: number;
    caa_id?: number;
    caa_release_mbid?: string;
}

class ListenBrainzError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(`ListenBrainz ${status}: ${message}`);
        this.status = status;
    }
}

async function callApi<T>(path: string): Promise<T | null> {
    const res = await fetch(`${API_BASE}${path}`, {
        headers: { 'User-Agent': 'spotify-github-stats/2.0', Accept: 'application/json' },
        cache: 'no-store',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    // 204 = stats not computed yet for this range.
    if (res.status === 204) return null;
    if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new ListenBrainzError(res.status, body?.error || res.statusText);
    }
    return (await res.json()) as T;
}

function coverArtUrl(caaReleaseMbid?: string, caaId?: number, fallbackReleaseMbid?: string): string | null {
    if (caaReleaseMbid && caaId) {
        return `https://coverartarchive.org/release/${caaReleaseMbid}/${caaId}-250.jpg`;
    }
    const mbid = caaReleaseMbid || fallbackReleaseMbid;
    return mbid ? `https://coverartarchive.org/release/${mbid}/front-250` : null;
}

async function listenToTrack(listen: LbListen, isPlaying: boolean): Promise<TrackItem> {
    const meta = listen.track_metadata;
    const mapping = meta.mbid_mapping;
    return {
        title: normalizeText(meta.track_name) || 'Unknown Track',
        artist: normalizeText(meta.artist_name) || 'Unknown Artist',
        album: normalizeText(meta.release_name),
        albumArtBase64: await imageToBase64(
            coverArtUrl(mapping?.caa_release_mbid, mapping?.caa_id, mapping?.release_mbid || meta.additional_info?.release_mbid)
        ),
        isPlaying,
        timeAgo: isPlaying ? 'Playing now' : timeAgoFromUts(String(listen.listened_at ?? '')),
    };
}

// --- tiny per-user cache with in-flight de-duplication and stale fallback ----

interface CacheEntry<T> {
    data: T[];
    expiresAt: number;
}

function createCachedLoader<T>(label: string, ttlMs: number, load: (user: string) => Promise<T[]>) {
    const cache = new Map<string, CacheEntry<T>>();
    const inflight = new Map<string, Promise<T[]>>();

    return async (user: string): Promise<T[]> => {
        const key = user.toLowerCase();
        const cached = cache.get(key);
        if (cached && cached.expiresAt > Date.now()) return cached.data;

        let pending = inflight.get(key);
        if (!pending) {
            pending = load(user)
                .catch((err) => {
                    console.error(`[ListenBrainz] ${label} failed for ${user}:`, err instanceof Error ? err.message : err);
                    return [] as T[];
                })
                .finally(() => inflight.delete(key));
            inflight.set(key, pending);
        }

        const data = await pending;
        if (data.length > 0) {
            cache.set(key, { data, expiresAt: Date.now() + ttlMs });
            return data;
        }
        return cached?.data ?? [];
    };
}

const RECENT_LIMIT = 5;
const ALBUM_LIMIT = 6;

const loadRecent = createCachedLoader<TrackItem>('listens', TRACK_CACHE_TTL_MS, async (user) => {
    const u = encodeURIComponent(user);
    const [nowData, listenData] = await Promise.all([
        callApi<{ payload: { listens: LbListen[] } }>(`/user/${u}/playing-now`).catch(() => null),
        callApi<{ payload: { listens: LbListen[] } }>(`/user/${u}/listens?count=${RECENT_LIMIT}`),
    ]);

    const playing = nowData?.payload.listens?.[0];
    const listens = listenData?.payload.listens ?? [];

    const items: Array<Promise<TrackItem>> = [];
    if (playing) items.push(listenToTrack(playing, true));
    for (const listen of listens) {
        if (items.length >= RECENT_LIMIT) break;
        // Skip the history entry that duplicates the track currently playing.
        if (
            playing &&
            items.length === 1 &&
            listen.track_metadata.track_name === playing.track_metadata.track_name &&
            listen.track_metadata.artist_name === playing.track_metadata.artist_name
        ) {
            continue;
        }
        items.push(listenToTrack(listen, false));
    }
    return Promise.all(items);
});

const loadAlbums = createCachedLoader<AlbumItem>('release-groups', ALBUM_CACHE_TTL_MS, async (user) => {
    const u = encodeURIComponent(user);
    let groups: LbReleaseGroup[] = [];
    // Stats are computed periodically; short ranges may be empty (HTTP 204).
    for (const range of ['week', 'month', 'all_time']) {
        const data = await callApi<{ payload: { release_groups: LbReleaseGroup[] } }>(
            `/stats/user/${u}/release-groups?range=${range}&count=${ALBUM_LIMIT}`
        );
        groups = data?.payload.release_groups ?? [];
        if (groups.length > 0) break;
    }

    return Promise.all(
        groups.slice(0, ALBUM_LIMIT).map(async (g) => ({
            title: normalizeText(g.release_group_name),
            artist: normalizeText(g.artist_name) || 'Unknown Artist',
            albumArtBase64: await imageToBase64(coverArtUrl(g.caa_release_mbid, g.caa_id)),
            url: g.release_group_mbid
                ? `https://listenbrainz.org/album/${g.release_group_mbid}/`
                : `https://listenbrainz.org/user/${u}/stats/`,
            scrobbles: `${g.listen_count} plays`,
        }))
    );
});

export async function getRecentTracks(username?: string | null, limit = 5): Promise<TrackItem[]> {
    return (await loadRecent(resolveUsername(username))).slice(0, limit);
}

export async function getNowPlaying(username?: string | null): Promise<TrackItem> {
    const [track] = await getRecentTracks(username, 1);
    return (
        track || {
            title: 'Not Playing',
            artist: 'ListenBrainz',
            album: '',
            albumArtBase64: null,
            isPlaying: false,
            timeAgo: 'NOT PLAYING',
        }
    );
}

export async function getTopAlbums(username?: string | null, limit = 6): Promise<AlbumItem[]> {
    return (await loadAlbums(resolveUsername(username))).slice(0, limit);
}
