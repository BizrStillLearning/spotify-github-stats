import { NextRequest, NextResponse } from 'next/server';
import { SOURCE_LABELS, getProvider, resolveSource } from '../../lib/music';
import { renderTopArtistsSvg, renderErrorSvg } from '../../lib/render';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const CACHE_CONTROL = 'public, s-maxage=3600, stale-while-revalidate=600';

export async function GET(request: NextRequest) {
    const searchParams = request.nextUrl.searchParams;
    const user = searchParams.get('user');
    const theme = searchParams.get('theme') || 'synthwave';
    const showBorder = searchParams.get('border') !== 'false';
    const source = resolveSource(searchParams.get('source'));

    let svg: string;
    try {
        const artists = await getProvider(source).getTopArtists(user, 6);
        svg = renderTopArtistsSvg(artists, theme, showBorder);
    } catch (err) {
        console.error('[top-artists] render failed:', err);
        svg = renderErrorSvg('Top artists are unavailable right now.', theme, showBorder, 688, 188, SOURCE_LABELS[source]);
    }

    return new NextResponse(svg, {
        headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': CACHE_CONTROL,
        },
    });
}
