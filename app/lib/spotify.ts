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
}

interface SpotifyImage {
    url: string;
    height?: number | null;
    width?: number | null;
}

interface SpotifyArtist {
    name: string;
}

interface SpotifyAlbum {
    id: string;
    name: string;
    images?: SpotifyImage[];
    artists?: SpotifyArtist[];
    external_urls?: {
        spotify?: string;
    };
}

interface SpotifyTrack {
    name: string;
    artists?: SpotifyArtist[];
    album?: SpotifyAlbum;
}

interface SpotifyTokenResponse {
    access_token: string;
    token_type: string;
    expires_in: number;
    scope?: string;
}

const NOT_PLAYING_FALLBACK: TrackItem = {
    title: 'Not Playing',
    artist: 'Spotify',
    album: '',
    albumArtBase64: null,
    isPlaying: false,
    timeAgo: 'NOT PLAYING',
};

function formatRelativeTime(isoTimestamp?: string): string {
    if (!isoTimestamp) return '1m ago';
    const timestampMs = Date.parse(isoTimestamp);
    if (Number.isNaN(timestampMs)) return '1m ago';

    const diffSec = Math.floor((Date.now() - timestampMs) / 1000);
    if (diffSec < 60) return '1m ago';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) return `${diffHours}h ago`;
    const diffDays = Math.floor(diffHours / 24);
    return `${diffDays}d ago`;
}

async function imageToBase64(imageUrl: string): Promise<string | null> {
    try {
        const response = await fetch(imageUrl);
        if (!response.ok) return null;
        const contentType = response.headers.get('content-type') || '';
        if (!contentType.startsWith('image/')) return null;
        const arrayBuffer = await response.arrayBuffer();
        return `data:${contentType};base64,${Buffer.from(arrayBuffer).toString('base64')}`;
    } catch {
        return null;
    }
}

function pickCoverUrl(images?: SpotifyImage[]): string | undefined {
    if (!images || images.length === 0) return undefined;
    // Prefer medium (300x300) image for fast Base64 encoding, fallback to first available
    return images[1]?.url || images[0]?.url;
}

function formatArtists(artists?: SpotifyArtist[]): string {
    if (!artists || artists.length === 0) return 'Unknown Artist';
    return artists.map((a) => a.name).filter(Boolean).join(', ') || 'Unknown Artist';
}

export function getMissingSpotifyCredentials(): string[] {
    const missing: string[] = [];
    if (!process.env.SPOTIFY_CLIENT_ID) missing.push('SPOTIFY_CLIENT_ID');
    if (!process.env.SPOTIFY_CLIENT_SECRET) missing.push('SPOTIFY_CLIENT_SECRET');
    if (!process.env.SPOTIFY_REFRESH_TOKEN) missing.push('SPOTIFY_REFRESH_TOKEN');
    return missing;
}

export function hasSpotifyCredentials(): boolean {
    return getMissingSpotifyCredentials().length === 0;
}

export async function getSpotifyAccessToken(): Promise<string> {
    const missing = getMissingSpotifyCredentials();
    if (missing.length > 0) {
        throw new Error(`Missing Spotify credentials: ${missing.join(', ')}`);
    }

    const clientId = process.env.SPOTIFY_CLIENT_ID!;
    const clientSecret = process.env.SPOTIFY_CLIENT_SECRET!;
    const refreshToken = process.env.SPOTIFY_REFRESH_TOKEN!;

    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const response = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${basicAuth}`,
        },
        body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
        }),
        cache: 'no-store',
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Spotify token refresh failed (${response.status}): ${errorText}`);
    }

    const data = (await response.json()) as SpotifyTokenResponse;
    return data.access_token;
}

export async function getRecentTracks(limit = 5): Promise<TrackItem[]> {
    const missing = getMissingSpotifyCredentials();
    if (missing.length > 0) {
        console.warn(`[Spotify] Missing env vars in .env.local: ${missing.join(', ')}`);
        return [];
    }

    try {
        const accessToken = await getSpotifyAccessToken();
        const url = `https://api.spotify.com/v1/me/player/recently-played?limit=${limit}`;

        const res = await fetch(url, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
            },
            cache: 'no-store',
        });

        if (!res.ok) {
            const errBody = await res.text();
            console.error('[Spotify] Fetch recently-played failed:', res.status, res.statusText, errBody);
            return [];
        }

        const data = (await res.json()) as {
            items?: Array<{ track?: SpotifyTrack; played_at?: string }>;
        };
        const items = data?.items;
        if (!Array.isArray(items) || items.length === 0) return [];

        return await Promise.all(
            items.slice(0, limit).map(async (item) => {
                const track = item.track;
                const coverUrl = pickCoverUrl(track?.album?.images);
                const albumArtBase64 = coverUrl ? await imageToBase64(coverUrl) : null;

                return {
                    title: track?.name || 'Unknown Track',
                    artist: formatArtists(track?.artists),
                    album: track?.album?.name || 'Unknown Album',
                    albumArtBase64,
                    isPlaying: false,
                    timeAgo: formatRelativeTime(item.played_at),
                };
            })
        );
    } catch (err) {
        console.error('[Spotify Error getRecentTracks]', err);
        return [];
    }
}

export async function getNowPlaying(): Promise<TrackItem> {
    const missing = getMissingSpotifyCredentials();
    if (missing.length > 0) {
        console.warn(`[Spotify] Missing env vars in .env.local: ${missing.join(', ')}`);
        return NOT_PLAYING_FALLBACK;
    }

    try {
        const accessToken = await getSpotifyAccessToken();
        const url = 'https://api.spotify.com/v1/me/player/currently-playing';

        const res = await fetch(url, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
            },
            cache: 'no-store',
        });

        // 204 No Content when nothing is currently playing
        if (res.status === 204) {
            const recent = await getRecentTracks(1);
            return recent[0] || NOT_PLAYING_FALLBACK;
        }

        if (!res.ok) {
            const errBody = await res.text();
            console.error('[Spotify] Fetch currently-playing failed:', res.status, res.statusText, errBody);
            const recent = await getRecentTracks(1);
            return recent[0] || NOT_PLAYING_FALLBACK;
        }

        const rawText = await res.text();
        if (!rawText) {
            const recent = await getRecentTracks(1);
            return recent[0] || NOT_PLAYING_FALLBACK;
        }

        const data = JSON.parse(rawText) as {
            is_playing?: boolean;
            item?: SpotifyTrack | null;
        };

        if (!data?.item) {
            const recent = await getRecentTracks(1);
            return recent[0] || NOT_PLAYING_FALLBACK;
        }

        const track = data.item;
        const isPlaying = Boolean(data.is_playing);
        const coverUrl = pickCoverUrl(track.album?.images);
        const albumArtBase64 = coverUrl ? await imageToBase64(coverUrl) : null;

        return {
            title: track.name || 'Unknown Track',
            artist: formatArtists(track.artists),
            album: track.album?.name || 'Unknown Album',
            albumArtBase64,
            isPlaying,
            timeAgo: isPlaying ? 'Playing now' : 'Paused',
        };
    } catch (err) {
        console.error('[Spotify Error getNowPlaying]', err);
        return NOT_PLAYING_FALLBACK;
    }
}

export async function getTopAlbums(limit = 6): Promise<AlbumItem[]> {
    const missing = getMissingSpotifyCredentials();
    if (missing.length > 0) {
        console.warn(`[Spotify] Missing env vars in .env.local: ${missing.join(', ')}`);
        return [];
    }

    try {
        const accessToken = await getSpotifyAccessToken();
        const url = 'https://api.spotify.com/v1/me/top/tracks?time_range=short_term&limit=30';

        const res = await fetch(url, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
            },
            cache: 'no-store',
        });

        if (!res.ok) {
            const errBody = await res.text();
            console.error('[Spotify] Fetch top/tracks failed:', res.status, res.statusText, errBody);
            return [];
        }

        const data = (await res.json()) as {
            items?: SpotifyTrack[];
        };
        const items = data?.items;
        if (!Array.isArray(items) || items.length === 0) return [];

        const uniqueAlbums = new Map<string, SpotifyAlbum>();
        for (const track of items) {
            const album = track.album;
            if (!album?.id || uniqueAlbums.has(album.id)) continue;
            uniqueAlbums.set(album.id, album);
            if (uniqueAlbums.size >= limit) break;
        }

        return await Promise.all(
            Array.from(uniqueAlbums.values()).map(async (album) => {
                const coverUrl = pickCoverUrl(album.images);
                const albumArtBase64 = coverUrl ? await imageToBase64(coverUrl) : null;

                return {
                    title: album.name || 'Unknown Album',
                    artist: formatArtists(album.artists),
                    albumArtBase64,
                    url: album.external_urls?.spotify || 'https://open.spotify.com',
                };
            })
        );
    } catch (err) {
        console.error('[Spotify Error getTopAlbums]', err);
        return [];
    }
}
