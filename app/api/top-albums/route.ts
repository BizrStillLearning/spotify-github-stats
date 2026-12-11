import { NextRequest, NextResponse } from 'next/server';
import { getTopAlbums } from '../../lib/lastfm';
import { renderAlbumGridSvg, renderErrorSvg } from '../../lib/render';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const CACHE_CONTROL = 'public, s-maxage=3600, stale-while-revalidate=600';

export async function GET(request: NextRequest) {
    const searchParams = request.nextUrl.searchParams;
    const user = searchParams.get('user');
    const theme = searchParams.get('theme') || 'synthwave';
    const showBorder = searchParams.get('border') !== 'false';

    let svg: string;
    try {
        const albums = await getTopAlbums(user, 6);
        svg = renderAlbumGridSvg(albums, theme, showBorder);
    } catch (err) {
        console.error('[top-albums] render failed:', err);
        svg = renderErrorSvg('Top albums are unavailable right now.', theme, showBorder, 254, 428);
    }

    return new NextResponse(svg, {
        headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': CACHE_CONTROL,
        },
    });
}
