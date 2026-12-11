import * as cheerio from 'cheerio';
import { findAlbumCover, findArtistImage, findTrackCover } from './artwork';

export interface TrackItem {
    title: string;
    artist: string;
    album: string;
    albumArtBase64: string | null;
    isPlaying: boolean;
    timeAgo: string;
}

export interface AlbumItem {
    title: string;
    artist: string;
    albumArtBase64: string | null;
    url: string;
    scrobbles?: string;
}

export interface ArtistItem {
    name: string;
    imageBase64: string | null;
    url: string;
    plays: string;
}

const DEFAULT_USERNAME = 'Bizr86';

const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const FETCH_TIMEOUT_MS = 8_000;

const SCRAPE_HEADERS: HeadersInit = {
    'User-Agent': USER_AGENT,
    'Accept-Language': 'en-US,en;q=0.9',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
};

const PLACEHOLDER_HASHES = [
    '2a96cbd8b46e442fc41c2b86b821562f',
    'c6f59c1e5e7240a4c0d427abd71f3dbb',
    '4128a6eb29f94943c9d206c08e625904',
];

const NOT_PLAYING_FALLBACK: TrackItem = {
    title: 'Not Playing',
    artist: 'Last.fm',
    album: '',
    albumArtBase64: null,
    isPlaying: false,
    timeAgo: 'NOT PLAYING',
};

interface CacheEntry<T> {
    data: T;
    expiresAt: number;
}

const trackCache = new Map<string, CacheEntry<TrackItem[]>>();
const albumCache = new Map<string, CacheEntry<AlbumItem[]>>();
const inflightTracks = new Map<string, Promise<TrackItem[]>>();
const inflightAlbums = new Map<string, Promise<AlbumItem[]>>();
const artistCache = new Map<string, CacheEntry<ArtistItem[]>>();
const inflightArtists = new Map<string, Promise<ArtistItem[]>>();

const TRACK_CACHE_TTL_MS = 30_000;
const ALBUM_CACHE_TTL_MS = 300_000;

export function resolveUsername(username?: string | null): string {
    return (username || process.env.LASTFM_USERNAME || DEFAULT_USERNAME).trim() || DEFAULT_USERNAME;
}

export function normalizeText(value?: string): string {
    return (value || '').replace(/\s+/g, ' ').trim();
}

function upgradeLastFmImageUrl(rawUrl?: string): string | null {
    if (!rawUrl) return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;

    if (PLACEHOLDER_HASHES.some((hash) => trimmed.includes(hash))) {
        return null;
    }

    // Upgrade Last.fm CDN thumbnail sizes (e.g. /64s/, /174s/, /avatar170s/) to /300x300/
    if (trimmed.includes('lastfm.freetls.fastly.net/i/u/')) {
        return trimmed.replace(/(\/i\/u\/)(?:34s|64s|174s|avatar70s|avatar170s)\//, '$1300x300/');
    }

    return trimmed;
}

export async function imageToBase64(imageUrl: string | null): Promise<string | null> {
    if (!imageUrl) return null;
    try {
        const response = await fetch(imageUrl, {
            headers: { 'User-Agent': USER_AGENT },
            cache: 'no-store',
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        const contentType = response.headers.get('content-type') || '';
        if (!contentType.startsWith('image/')) return null;
        const arrayBuffer = await response.arrayBuffer();
        return `data:${contentType};base64,${Buffer.from(arrayBuffer).toString('base64')}`;
    } catch {
        return null;
    }
}

/** Base64 of the primary image, or of the fallback lookup (Deezer) when that is missing or fails. */
export async function imageWithFallback(
    primaryUrl: string | null,
    fallback: () => Promise<string | null>
): Promise<string | null> {
    return (await imageToBase64(primaryUrl)) ?? (await imageToBase64(await fallback()));
}

async function fetchHtml(url: string): Promise<{ html: string | null; status: number }> {
    try {
        const res = await fetch(url, {
            headers: SCRAPE_HEADERS,
            cache: 'no-store',
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
            console.error('[LastFM Scrape] Failed request', {
                url,
                status: res.status,
                statusText: res.statusText,
            });
            return { html: null, status: res.status };
        }
        const html = await res.text();
        // A real Last.fm user page is hundreds of KB; a tiny body is an interstitial / block page.
        if (!html.includes('chartlist') && !html.includes('grid-items')) {
            console.warn(`[LastFM Scrape] ${url} returned no chart markup (${html.length} bytes)`);
        }
        return { html, status: res.status };
    } catch (err) {
        console.error('[LastFM Scrape] Error fetching request', { url, err });
        return { html: null, status: 0 };
    }
}

function parseChartlistTracks(html: string, limit: number): Array<{
    title: string;
    artist: string;
    coverUrl: string | null;
    isPlaying: boolean;
    timeAgo: string;
}> {
    const $ = cheerio.load(html);
    const items: Array<{
        title: string;
        artist: string;
        coverUrl: string | null;
        isPlaying: boolean;
        timeAgo: string;
    }> = [];

    $('.chartlist .chartlist-row').each((_, el) => {
        if (items.length >= limit) return false;

        const row = $(el);
        const title = normalizeText(row.find('.chartlist-name a').first().text());
        const artist = normalizeText(row.find('.chartlist-artist a').first().text());
        if (!title || !artist) return;

        const rawTimestamp = normalizeText(row.find('.chartlist-timestamp').first().text());
        const isPlaying =
            row.hasClass('chartlist-row--now-scrobbling') ||
            rawTimestamp.toLowerCase().includes('scrobbling now');

        const imgEl = row.find('.chartlist-image img').first();
        const rawImg = imgEl.attr('src') || imgEl.attr('data-src');
        const coverUrl = upgradeLastFmImageUrl(rawImg);

        items.push({
            title,
            artist,
            coverUrl,
            isPlaying,
            timeAgo: isPlaying ? 'Playing now' : rawTimestamp || 'Recently',
        });
    });

    return items;
}

// ---------------------------------------------------------------------------
// Official Last.fm API (primary source). A free API key from
// https://www.last.fm/api/account/create is enough — no Pro subscription needed.
// ---------------------------------------------------------------------------

const API_BASE = 'https://ws.audioscrobbler.com/2.0/';

interface ApiImage { size: string; '#text': string }

interface ApiRecentTrack {
    name: string;
    artist: { '#text'?: string; name?: string };
    album?: { '#text'?: string };
    image?: ApiImage[];
    date?: { uts: string; '#text': string };
    '@attr'?: { nowplaying?: string };
}

interface ApiTopAlbum {
    name: string;
    playcount: string;
    url: string;
    artist: { name: string };
    image?: ApiImage[];
}

class LastFmApiError extends Error {
    readonly code: number | string;

    constructor(code: number | string, message: string) {
        super(`Last.fm API error ${code}: ${message}`);
        this.code = code;
    }
}

function getApiKey(): string | null {
    return process.env.LASTFM_API_KEY?.trim() || null;
}

async function callApi<T>(params: Record<string, string>): Promise<T> {
    const apiKey = getApiKey();
    if (!apiKey) throw new LastFmApiError('no_key', 'LASTFM_API_KEY is not set');

    const url = `${API_BASE}?${new URLSearchParams({ ...params, api_key: apiKey, format: 'json' })}`;
    const res = await fetch(url, {
        headers: { 'User-Agent': 'spotify-github-stats/2.0' },
        cache: 'no-store',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as (T & { error?: number; message?: string }) | null;
    if (!body) throw new LastFmApiError(res.status, res.statusText || 'invalid JSON');
    if (body.error) throw new LastFmApiError(body.error, body.message || 'unknown error');
    if (!res.ok) throw new LastFmApiError(res.status, res.statusText);
    return body;
}

function pickImage(images?: ApiImage[]): string | null {
    if (!images?.length) return null;
    const bySize = (size: string) => images.find((i) => i.size === size)?.['#text'];
    return upgradeLastFmImageUrl(bySize('extralarge') || bySize('large') || bySize('medium') || images[images.length - 1]['#text']);
}

export function timeAgoFromUts(uts?: string): string {
    const ts = Number(uts);
    if (!ts) return 'Recently';
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
    const units: Array<[number, string]> = [[86400 * 365, 'year'], [86400 * 30, 'month'], [86400 * 7, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']];
    for (const [sec, name] of units) {
        const n = Math.floor(diff / sec);
        if (n >= 1) return `${n} ${name}${n > 1 ? 's' : ''} ago`;
    }
    return 'Just now';
}

function toArray<T>(value: T | T[] | undefined): T[] {
    if (!value) return [];
    return Array.isArray(value) ? value : [value];
}

async function apiUserTracks(targetUser: string, limit: number): Promise<TrackItem[]> {
    const data = await callApi<{ recenttracks?: { track?: ApiRecentTrack | ApiRecentTrack[] } }>({
        method: 'user.getrecenttracks',
        user: targetUser,
        limit: String(limit),
    });
    // When a track is playing, Last.fm returns it in addition to `limit` items.
    const tracks = toArray(data.recenttracks?.track).slice(0, limit);
    return Promise.all(
        tracks.map(async (t) => {
            const isPlaying = t['@attr']?.nowplaying === 'true';
            return {
                title: normalizeText(t.name),
                artist: normalizeText(t.artist?.['#text'] || t.artist?.name) || 'Unknown Artist',
                album: normalizeText(t.album?.['#text']),
                albumArtBase64: await imageWithFallback(pickImage(t.image), () =>
                    t.album?.['#text']
                        ? findAlbumCover(t.artist?.['#text'] || '', t.album['#text'])
                        : findTrackCover(t.artist?.['#text'] || '', t.name)
                ),
                isPlaying,
                timeAgo: isPlaying ? 'Playing now' : timeAgoFromUts(t.date?.uts),
            };
        })
    );
}

async function apiUserAlbums(targetUser: string, limit: number): Promise<AlbumItem[]> {
    let albums: ApiTopAlbum[] = [];
    for (const period of ['7day', '1month', 'overall']) {
        const data = await callApi<{ topalbums?: { album?: ApiTopAlbum | ApiTopAlbum[] } }>({
            method: 'user.gettopalbums',
            user: targetUser,
            period,
            limit: String(limit),
        });
        albums = toArray(data.topalbums?.album).slice(0, limit);
        if (albums.length > 0) break;
    }
    return Promise.all(
        albums.map(async (a) => ({
            title: normalizeText(a.name),
            artist: normalizeText(a.artist?.name) || 'Unknown Artist',
            albumArtBase64: await imageWithFallback(pickImage(a.image), () => findAlbumCover(a.artist?.name || '', a.name)),
            url: a.url,
            scrobbles: `${a.playcount} scrobbles`,
        }))
    );
}

/** API first; HTML scraping only as a fallback when no key is configured or the API fails. */
async function loadWithFallback<T>(
    label: string,
    fromApi: () => Promise<T[]>,
    fromScrape: () => Promise<T[]>
): Promise<T[]> {
    if (getApiKey()) {
        try {
            return await fromApi();
        } catch (err) {
            console.error(`[LastFM API] ${label} failed, falling back to scraping:`, err instanceof Error ? err.message : err);
        }
    } else {
        console.warn('[LastFM] LASTFM_API_KEY not set — using HTML scraping (often blocked with 406 on hosted servers)');
    }
    return fromScrape();
}

async function scrapeUserTracks(targetUser: string, limit: number): Promise<TrackItem[]> {
    const profileUrl = `https://www.last.fm/user/${encodeURIComponent(targetUser)}`;
    const libraryUrl = `https://www.last.fm/user/${encodeURIComponent(targetUser)}/library`;

    const firstRes = await fetchHtml(profileUrl);
    let parsed = firstRes.html ? parseChartlistTracks(firstRes.html, limit) : [];

    // Only try /library fallback if profile page wasn't rate-limited and yielded 0 rows
    if (parsed.length === 0 && firstRes.status !== 406 && firstRes.status !== 429) {
        const libRes = await fetchHtml(libraryUrl);
        parsed = libRes.html ? parseChartlistTracks(libRes.html, limit) : [];
    }

    if (parsed.length === 0) return [];

    return await Promise.all(
        parsed.map(async (item) => ({
            title: item.title,
            artist: item.artist,
            album: '',
            albumArtBase64: await imageWithFallback(item.coverUrl, () => findTrackCover(item.artist, item.title)),
            isPlaying: item.isPlaying,
            timeAgo: item.timeAgo,
        }))
    );
}

export async function getRecentTracks(username?: string | null, limit = 6): Promise<TrackItem[]> {
    const targetUser = resolveUsername(username);
    const cacheKey = targetUser.toLowerCase();

    const cached = trackCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.data.slice(0, limit);
    }

    let pending = inflightTracks.get(cacheKey);
    if (!pending) {
        pending = loadWithFallback(
            'getrecenttracks',
            () => apiUserTracks(targetUser, Math.max(limit, 6)),
            () => scrapeUserTracks(targetUser, Math.max(limit, 6))
        ).finally(() => {
            inflightTracks.delete(cacheKey);
        });
        inflightTracks.set(cacheKey, pending);
    }

    const tracks = await pending;
    if (tracks.length > 0) {
        trackCache.set(cacheKey, {
            data: tracks,
            expiresAt: Date.now() + TRACK_CACHE_TTL_MS,
        });
        return tracks.slice(0, limit);
    }

    // Scrape failed or was blocked: serve the last good result (if any) instead of an empty card.
    return (cached?.data ?? []).slice(0, limit);
}

export async function getNowPlaying(username?: string | null): Promise<TrackItem> {
    const tracks = await getRecentTracks(username, 1);
    return tracks[0] || NOT_PLAYING_FALLBACK;
}

function parseAlbumsFromHtml(html: string, targetUser: string, limit: number): Array<{
    title: string;
    artist: string;
    coverUrl: string | null;
    url: string;
    scrobbles?: string;
}> {
    const $ = cheerio.load(html);
    const albums: Array<{
        title: string;
        artist: string;
        coverUrl: string | null;
        url: string;
        scrobbles?: string;
    }> = [];

    // Primary layout on /library/albums: .grid-items-item
    $('.grid-items-item').each((_, el) => {
        if (albums.length >= limit) return false;

        const item = $(el);
        const titleLink = item.find('.grid-items-item-main-text a').first();
        const title = normalizeText(titleLink.text());
        if (!title) return;

        const artistLink = item.find('.grid-items-item-aux-block a').first();
        const artist = normalizeText(artistLink.text()) || 'Unknown Artist';
        const scrobbles = normalizeText(item.find('.grid-items-item-aux-text').last().text());

        const imgEl = item.find('.grid-items-cover-image img, img').first();
        const rawImg = imgEl.attr('src') || imgEl.attr('data-src');
        const coverUrl = upgradeLastFmImageUrl(rawImg);

        const href = titleLink.attr('href');
        const url = href
            ? href.startsWith('http')
                ? href
                : `https://www.last.fm${href}`
            : `https://www.last.fm/user/${encodeURIComponent(targetUser)}/library/albums`;

        albums.push({ title, artist, coverUrl, url, scrobbles });
    });

    if (albums.length > 0) return albums;

    // Fallback layout: .chartlist-row
    $('.chartlist .chartlist-row').each((_, el) => {
        if (albums.length >= limit) return false;

        const row = $(el);
        const titleLink = row.find('.chartlist-name a').first();
        const title = normalizeText(titleLink.text());
        if (!title) return;

        const artist = normalizeText(row.find('.chartlist-artist a').first().text()) || 'Unknown Artist';
        const scrobbles = normalizeText(row.find('.chartlist-count-bar-value').first().text());

        const imgEl = row.find('.chartlist-image img').first();
        const rawImg = imgEl.attr('src') || imgEl.attr('data-src');
        const coverUrl = upgradeLastFmImageUrl(rawImg);

        const href = titleLink.attr('href');
        const url = href
            ? href.startsWith('http')
                ? href
                : `https://www.last.fm${href}`
            : `https://www.last.fm/user/${encodeURIComponent(targetUser)}/library/albums`;

        albums.push({ title, artist, coverUrl, url, scrobbles });
    });

    return albums;
}

async function scrapeUserAlbums(targetUser: string, limit: number): Promise<AlbumItem[]> {
    const presets = ['LAST_7_DAYS', 'LAST_30_DAYS', 'ALL'];

    let parsedAlbums: Array<{
        title: string;
        artist: string;
        coverUrl: string | null;
        url: string;
        scrobbles?: string;
    }> = [];

    for (const preset of presets) {
        const url = `https://www.last.fm/user/${encodeURIComponent(targetUser)}/library/albums?date_preset=${preset}`;
        const { html, status } = await fetchHtml(url);
        if (status === 406 || status === 429) {
            break;
        }
        if (!html) continue;

        parsedAlbums = parseAlbumsFromHtml(html, targetUser, limit);
        if (parsedAlbums.length > 0) break;
    }

    if (parsedAlbums.length === 0) return [];

    return await Promise.all(
        parsedAlbums.map(async (album) => ({
            title: album.title,
            artist: album.artist,
            albumArtBase64: await imageWithFallback(album.coverUrl, () => findAlbumCover(album.artist, album.title)),
            url: album.url,
            scrobbles: album.scrobbles,
        }))
    );
}

export async function getTopAlbums(username?: string | null, limit = 6): Promise<AlbumItem[]> {
    const targetUser = resolveUsername(username);
    const cacheKey = targetUser.toLowerCase();

    const cached = albumCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.data.slice(0, limit);
    }

    let pending = inflightAlbums.get(cacheKey);
    if (!pending) {
        pending = loadWithFallback(
            'gettopalbums',
            () => apiUserAlbums(targetUser, Math.max(limit, 6)),
            () => scrapeUserAlbums(targetUser, Math.max(limit, 6))
        ).finally(() => {
            inflightAlbums.delete(cacheKey);
        });
        inflightAlbums.set(cacheKey, pending);
    }

    const albums = await pending;
    if (albums.length > 0) {
        albumCache.set(cacheKey, {
            data: albums,
            expiresAt: Date.now() + ALBUM_CACHE_TTL_MS,
        });
        return albums.slice(0, limit);
    }

    return (cached?.data ?? []).slice(0, limit);
}

// ---------------------------------------------------------------------------
// Top artists (Last.fm). Pictures come from Deezer: Last.fm no longer serves
// artist images (only a grey star placeholder).
// ---------------------------------------------------------------------------

interface ApiTopArtist {
    name: string;
    playcount: string;
    url: string;
}

async function apiUserArtists(targetUser: string, limit: number): Promise<Array<{ name: string; plays: string; url: string }>> {
    for (const period of ['7day', '1month', 'overall']) {
        const data = await callApi<{ topartists?: { artist?: ApiTopArtist | ApiTopArtist[] } }>({
            method: 'user.gettopartists',
            user: targetUser,
            period,
            limit: String(limit),
        });
        const artists = toArray(data.topartists?.artist).slice(0, limit);
        if (artists.length > 0) {
            return artists.map((a) => ({ name: normalizeText(a.name), plays: `${a.playcount} plays`, url: a.url }));
        }
    }
    return [];
}

async function scrapeUserArtists(targetUser: string, limit: number): Promise<Array<{ name: string; plays: string; url: string }>> {
    for (const preset of ['LAST_7_DAYS', 'LAST_30_DAYS', 'ALL']) {
        const { html, status } = await fetchHtml(
            `https://www.last.fm/user/${encodeURIComponent(targetUser)}/library/artists?date_preset=${preset}`
        );
        if (status === 406 || status === 429) break;
        if (!html) continue;

        const $ = cheerio.load(html);
        const artists: Array<{ name: string; plays: string; url: string }> = [];
        $('.chartlist .chartlist-row').each((_, el) => {
            if (artists.length >= limit) return false;
            const row = $(el);
            const link = row.find('.chartlist-name a').first();
            const name = normalizeText(link.text());
            if (!name) return;
            const href = link.attr('href') || '';
            artists.push({
                name,
                plays: normalizeText(row.find('.chartlist-count-bar-value').first().text()),
                url: href.startsWith('http') ? href : `https://www.last.fm${href}`,
            });
        });
        if (artists.length > 0) return artists;
    }
    return [];
}

export async function withArtistImages(
    artists: Array<{ name: string; plays: string; url: string }>
): Promise<ArtistItem[]> {
    return Promise.all(
        artists.map(async (a) => ({
            name: a.name,
            plays: a.plays,
            url: a.url,
            imageBase64: await imageToBase64(await findArtistImage(a.name)),
        }))
    );
}

export async function getTopArtists(username?: string | null, limit = 6): Promise<ArtistItem[]> {
    const targetUser = resolveUsername(username);
    const cacheKey = targetUser.toLowerCase();

    const cached = artistCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.data.slice(0, limit);

    let pending = inflightArtists.get(cacheKey);
    if (!pending) {
        pending = loadWithFallback(
            'gettopartists',
            async () => withArtistImages(await apiUserArtists(targetUser, Math.max(limit, 6))),
            async () => withArtistImages(await scrapeUserArtists(targetUser, Math.max(limit, 6)))
        ).finally(() => inflightArtists.delete(cacheKey));
        inflightArtists.set(cacheKey, pending);
    }

    const artists = await pending;
    if (artists.length > 0) {
        artistCache.set(cacheKey, { data: artists, expiresAt: Date.now() + ALBUM_CACHE_TTL_MS });
        return artists.slice(0, limit);
    }
    return (cached?.data ?? []).slice(0, limit);
}
