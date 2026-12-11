import { NextRequest, NextResponse } from 'next/server';
import { SOURCE_LABELS, getProvider, resolveSource } from '../../lib/music';
import { renderNowPlayingSvg, renderErrorSvg } from '../../lib/render';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// No caching: GitHub Camo and the CDN refetch on every view so the card follows the player.
const CACHE_CONTROL = 'no-cache, no-store, must-revalidate, max-age=0';

export async function GET(request: NextRequest) {
    const searchParams = request.nextUrl.searchParams;
    const user = searchParams.get('user');
    const theme = searchParams.get('theme') || 'synthwave';
    const showBorder = searchParams.get('border') !== 'false';
    const source = resolveSource(searchParams.get('source'));

    let svg: string;
    try {
        const currentTrack = await getProvider(source).getNowPlaying(user);
        svg = renderNowPlayingSvg(currentTrack, theme, showBorder, SOURCE_LABELS[source]);
    } catch (err) {
        console.error('[now-playing] render failed:', err);
        svg = renderErrorSvg('Not Playing — music data is unavailable right now.', theme, showBorder, 688, 84, SOURCE_LABELS[source]);
    }

    return new NextResponse(svg, {
        headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': CACHE_CONTROL,
        },
    });
}
