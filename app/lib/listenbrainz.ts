// ListenBrainz (https://listenbrainz.org) data source.
// Public listening data is readable without any API key or paid account, and a
// Spotify account can be linked at https://listenbrainz.org/settings/music-services/details/
import { findAlbumCover, findTrackCover } from './artwork';
import {
    AlbumItem,
    ArtistItem,
    FETCH_TIMEOUT_MS,
    TrackItem,
    imageWithFallback,
    normalizeText,
    timeAgoFromUts,
    withArtistImages,
} from './lastfm';

const API_BASE = 'https://api.listenbrainz.org/1';
const DEFAULT_USERNAME = 'kaizer86';

const NOW_PLAYING_TTL_MS = 5_000;
const TRACK_CACHE_TTL_MS = 30_000;
const STATS_CACHE_TTL_MS = 300_000;

const RECENT_LIMIT = 6;
const TOP_LIMIT = 6;
/** Listens scanned to build top albums/artists when ListenBrainz has not computed stats yet. */
const HISTORY_SCAN_COUNT = 1000;
/** ListenBrainz stats ranges, shortest first. */
const STAT_RANGES = ['week', 'month', 'all_time'];

function resolveUsername(username?: string | null): string {
    return (username || process.env.LISTENBRAINZ_USERNAME || DEFAULT_USERNAME).trim() || DEFAULT_USERNAME;
}

interface LbTrackMetadata {
    track_name: string;
    artist_name: string;
    release_name?: string;
    additional_info?: { release_mbid?: string };
    mbid_mapping?: { caa_id?: number; caa_release_mbid?: string; release_mbid?: string };
}

interface LbListen {
    listened_at?: number;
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

interface LbArtist {
    artist_name: string;
    artist_mbid?: string;
    listen_count: number;
}

type ListensResponse = { payload: { listens: LbListen[] } };

class ListenBrainzError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(`ListenBrainz ${status}: ${message}`);
        this.status = status;
    }
}

/** Longest wait we accept for ListenBrainz's rate-limit window (30 requests / 10 s per IP). */
const MAX_RATE_LIMIT_WAIT_S = 5;

async function callApi<T>(path: string, retry = true): Promise<T | null> {
    const res = await fetch(`${API_BASE}${path}`, {
        headers: { 'User-Agent': 'spotify-github-stats/2.0', Accept: 'application/json' },
        cache: 'no-store',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    // Hosting IPs are shared, so the per-IP limit can be hit by others: wait for the window once.
    if (res.status === 429 && retry) {
        const waitS = Number(res.headers.get('X-RateLimit-Reset-In')) || 1;
        if (waitS <= MAX_RATE_LIMIT_WAIT_S) {
            await new Promise((resolve) => setTimeout(resolve, waitS * 1000 + 100));
            return callApi<T>(path, false);
        }
    }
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
    const title = normalizeText(meta.track_name) || 'Unknown Track';
    const artist = normalizeText(meta.artist_name) || 'Unknown Artist';
    const album = normalizeText(meta.release_name);
    return {
        title,
        artist,
        album,
        // Cover Art Archive first; Deezer when the listen has no MusicBrainz match or no CAA image.
        albumArtBase64: await imageWithFallback(
            coverArtUrl(mapping?.caa_release_mbid, mapping?.caa_id, mapping?.release_mbid || meta.additional_info?.release_mbid),
            () => (album ? findAlbumCover(artist, album) : findTrackCover(artist, title))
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

function sameTrack(a: LbListen, b: LbListen): boolean {
    return (
        a.track_metadata.track_name === b.track_metadata.track_name &&
        a.track_metadata.artist_name === b.track_metadata.artist_name
    );
}

async function fetchPlayingNow(user: string): Promise<LbListen | null> {
    const data = await callApi<ListensResponse>(`/user/${encodeURIComponent(user)}/playing-now`).catch(() => null);
    return data?.payload.listens?.[0] ?? null;
}

async function fetchListens(user: string, count: number): Promise<LbListen[]> {
    const data = await callApi<ListensResponse>(`/user/${encodeURIComponent(user)}/listens?count=${count}`);
    return data?.payload.listens ?? [];
}

// Now playing: very short cache so the card follows the player almost in real time.
const loadNowPlaying = createCachedLoader<TrackItem>('playing-now', NOW_PLAYING_TTL_MS, async (user) => {
    const playing = await fetchPlayingNow(user);
    if (playing) return [await listenToTrack(playing, true)];
    const [last] = await fetchListens(user, 1);
    return last ? [await listenToTrack(last, false)] : [];
});

const loadRecent = createCachedLoader<TrackItem>('listens', TRACK_CACHE_TTL_MS, async (user) => {
    const [playing, listens] = await Promise.all([fetchPlayingNow(user), fetchListens(user, RECENT_LIMIT)]);

    const items: Array<Promise<TrackItem>> = [];
    if (playing) items.push(listenToTrack(playing, true));
    for (const listen of listens) {
        if (items.length >= RECENT_LIMIT) break;
        // Skip the history entry that duplicates the track currently playing.
        if (playing && items.length === 1 && sameTrack(listen, playing)) continue;
        items.push(listenToTrack(listen, false));
    }
    return Promise.all(items);
});

/** Group recent history by a key and rank by play count (used before stats exist). */
function rankHistory<T>(listens: LbListen[], keyOf: (l: LbListen) => string | null, limit: number) {
    const counts = new Map<string, { count: number; sample: LbListen }>();
    for (const listen of listens) {
        const key = keyOf(listen);
        if (!key) continue;
        const entry = counts.get(key);
        if (entry) entry.count += 1;
        else counts.set(key, { count: 1, sample: listen });
    }
    return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, limit);
}

/** Remembers stats results, including "not computed yet", so new accounts don't spend 3 requests per view. */
const statsMemo = new Map<string, { rows: unknown[]; expiresAt: number }>();
const STATS_MEMO_TTL_MS = 60 * 60 * 1000;

async function firstNonEmptyStats<T>(user: string, kind: 'release-groups' | 'artists', field: string): Promise<T[]> {
    const key = `${user.toLowerCase()}:${kind}`;
    const memo = statsMemo.get(key);
    if (memo && memo.expiresAt > Date.now()) return memo.rows as T[];

    const results = await Promise.all(
        STAT_RANGES.map((range) =>
            callApi<{ payload: Record<string, T[]> }>(
                `/stats/user/${encodeURIComponent(user)}/${kind}?range=${range}&count=${TOP_LIMIT}`
            )
        )
    );
    const rows = results.map((data) => data?.payload[field] ?? []).find((r) => r.length > 0) ?? [];
    statsMemo.set(key, { rows, expiresAt: Date.now() + STATS_MEMO_TTL_MS });
    return rows;
}

/** One history download shared by the top albums and top artists fallbacks. */
const historyMemo = new Map<string, { listens: Promise<LbListen[]>; expiresAt: number }>();

function fetchHistory(user: string): Promise<LbListen[]> {
    const key = user.toLowerCase();
    const memo = historyMemo.get(key);
    if (memo && memo.expiresAt > Date.now()) return memo.listens;

    const listens = fetchListens(user, HISTORY_SCAN_COUNT);
    historyMemo.set(key, { listens, expiresAt: Date.now() + STATS_CACHE_TTL_MS });
    listens.catch(() => historyMemo.delete(key));
    return listens;
}

const loadAlbums = createCachedLoader<AlbumItem>('top albums', STATS_CACHE_TTL_MS, async (user) => {
    const u = encodeURIComponent(user);
    const groups = await firstNonEmptyStats<LbReleaseGroup>(user, 'release-groups', 'release_groups');

    if (groups.length > 0) {
        return Promise.all(
            groups.slice(0, TOP_LIMIT).map(async (g) => {
                const title = normalizeText(g.release_group_name);
                const artist = normalizeText(g.artist_name) || 'Unknown Artist';
                return {
                    title,
                    artist,
                    albumArtBase64: await imageWithFallback(coverArtUrl(g.caa_release_mbid, g.caa_id), () =>
                        findAlbumCover(artist, title)
                    ),
                    url: g.release_group_mbid
                        ? `https://listenbrainz.org/album/${g.release_group_mbid}/`
                        : `https://listenbrainz.org/user/${u}/stats/`,
                    scrobbles: `${g.listen_count} plays`,
                };
            })
        );
    }

    // Stats not computed yet (new account): rank albums from the latest listens instead.
    const ranked = rankHistory(
        await fetchHistory(user),
        (l) => {
            const album = normalizeText(l.track_metadata.release_name);
            return album ? `${album.toLowerCase()}\u0000${normalizeText(l.track_metadata.artist_name).toLowerCase()}` : null;
        },
        TOP_LIMIT
    );
    return Promise.all(
        ranked.map(async ({ count, sample }) => {
            const track = await listenToTrack(sample, false);
            return {
                title: track.album,
                artist: track.artist,
                albumArtBase64: track.albumArtBase64,
                url: `https://listenbrainz.org/user/${u}/stats/`,
                scrobbles: `${count} plays`,
            };
        })
    );
});

const loadArtists = createCachedLoader<ArtistItem>('top artists', STATS_CACHE_TTL_MS, async (user) => {
    const u = encodeURIComponent(user);
    const artists = await firstNonEmptyStats<LbArtist>(user, 'artists', 'artists');

    if (artists.length > 0) {
        return withArtistImages(
            artists.slice(0, TOP_LIMIT).map((a) => ({
                name: normalizeText(a.artist_name),
                plays: `${a.listen_count} plays`,
                url: a.artist_mbid
                    ? `https://listenbrainz.org/artist/${a.artist_mbid}/`
                    : `https://listenbrainz.org/user/${u}/stats/`,
            }))
        );
    }

    const ranked = rankHistory(
        await fetchHistory(user),
        (l) => normalizeText(l.track_metadata.artist_name) || null,
        TOP_LIMIT
    );
    return withArtistImages(
        ranked.map(({ count, sample }) => ({
            name: normalizeText(sample.track_metadata.artist_name),
            plays: `${count} plays`,
            url: `https://listenbrainz.org/user/${u}/stats/`,
        }))
    );
});

export async function getRecentTracks(username?: string | null, limit = 6): Promise<TrackItem[]> {
    return (await loadRecent(resolveUsername(username))).slice(0, limit);
}

export async function getNowPlaying(username?: string | null): Promise<TrackItem> {
    const [track] = await loadNowPlaying(resolveUsername(username));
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

export async function getTopArtists(username?: string | null, limit = 6): Promise<ArtistItem[]> {
    return (await loadArtists(resolveUsername(username))).slice(0, limit);
}
