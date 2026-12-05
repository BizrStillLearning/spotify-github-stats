import { NextRequest, NextResponse } from 'next/server';
import { getTopAlbums } from '../../lib/spotify';
import { renderAlbumGridSvg } from '../../lib/render';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(request: NextRequest) {
    const searchParams = request.nextUrl.searchParams;
    // Keep ?user= accepted for backward compatibility with existing README URLs
    void searchParams.get('user');
    const theme = searchParams.get('theme') || 'synthwave';
    const showBorder = searchParams.get('border') !== 'false';

    const albums = await getTopAlbums(6);
    const svg = renderAlbumGridSvg(albums, theme, showBorder);

    return new NextResponse(svg, {
        headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=600',
        },
    });
}