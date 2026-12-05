import { NextRequest, NextResponse } from 'next/server';
import { getRecentTracks } from '../../lib/spotify';
import { renderSvg } from '../../lib/render';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(request: NextRequest) {
    const searchParams = request.nextUrl.searchParams;
    // Keep ?user= accepted for backward compatibility with existing README URLs
    void searchParams.get('user');
    const theme = searchParams.get('theme') || 'synthwave';
    const showBorder = searchParams.get('border') !== 'false';

    const tracks = await getRecentTracks(5);
    const svg = renderSvg(tracks, theme, showBorder);

    return new NextResponse(svg, {
        headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=30',
        },
    });
}
