import { NextRequest, NextResponse } from 'next/server';
import { SOURCE_LABELS, getProvider, resolveSource } from '../../lib/music';
import { renderSvg, renderErrorSvg } from '../../lib/render';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
// Cover lookups can be slow on a cold start; leave room beyond the 10 s default.
export const maxDuration = 30;

const CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=30';
// An empty card (no data yet, or the source was unreachable) must not stick in the CDN/GitHub cache.
const EMPTY_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=30';

export async function GET(request: NextRequest) {
    const searchParams = request.nextUrl.searchParams;
    const user = searchParams.get('user');
    const theme = searchParams.get('theme') || 'synthwave';
    const showBorder = searchParams.get('border') !== 'false';
    const source = resolveSource(searchParams.get('source'));

    let svg: string;
    let cacheControl: string;
    try {
        const tracks = await getProvider(source).getRecentTracks(user, 6);
        svg = renderSvg(tracks, theme, showBorder);
        cacheControl = tracks.length > 0 ? CACHE_CONTROL : EMPTY_CACHE_CONTROL;
    } catch (err) {
        console.error('[recent] render failed:', err);
        svg = renderErrorSvg('Recent tracks are unavailable right now.', theme, showBorder, 420, 428, SOURCE_LABELS[source]);
        cacheControl = 'no-store';
    }

    return new NextResponse(svg, {
        headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': cacheControl,
        },
    });
}
