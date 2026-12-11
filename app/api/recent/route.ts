import { NextRequest, NextResponse } from 'next/server';
import { getRecentTracks } from '../../lib/lastfm';
import { renderSvg, renderErrorSvg } from '../../lib/render';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=30';

export async function GET(request: NextRequest) {
    const searchParams = request.nextUrl.searchParams;
    const user = searchParams.get('user');
    const theme = searchParams.get('theme') || 'synthwave';
    const showBorder = searchParams.get('border') !== 'false';

    let svg: string;
    try {
        const tracks = await getRecentTracks(user, 5);
        svg = renderSvg(tracks, theme, showBorder);
    } catch (err) {
        console.error('[recent] render failed:', err);
        svg = renderErrorSvg('Recent tracks are unavailable right now.', theme, showBorder, 420, 428);
    }

    return new NextResponse(svg, {
        headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': CACHE_CONTROL,
        },
    });
}
