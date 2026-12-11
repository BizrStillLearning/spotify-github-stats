import * as lastfm from './lastfm';
import * as listenbrainz from './listenbrainz';

export type MusicSource = 'listenbrainz' | 'lastfm';

export const SOURCE_LABELS: Record<MusicSource, string> = {
    listenbrainz: 'LISTENBRAINZ',
    lastfm: 'LAST.FM',
};

/** `?source=` wins, then the MUSIC_SOURCE env var, then ListenBrainz (needs no API key). */
export function resolveSource(param?: string | null): MusicSource {
    const value = (param || process.env.MUSIC_SOURCE || '').trim().toLowerCase();
    return value === 'lastfm' ? 'lastfm' : 'listenbrainz';
}

export function getProvider(source: MusicSource) {
    return source === 'lastfm' ? lastfm : listenbrainz;
}
