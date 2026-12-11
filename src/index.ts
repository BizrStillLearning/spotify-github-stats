import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { getProvider, resolveSource } from '@/app/lib/music.js';
import { renderSvg, renderAlbumGridSvg } from '@/app/lib/render.js';

async function main() {
    const username = process.env.LASTFM_USERNAME || 'Bizr86';
    const { getRecentTracks, getTopAlbums } = getProvider(resolveSource());

    const outputDir = path.resolve(process.cwd(), 'dist');
    await fs.mkdir(outputDir, { recursive: true });

    const tracksPath = path.join(outputDir, 'spotify-stats.svg');
    console.log(`1. Mengambil riwayat trek publik untuk ${username}...`);
    const tracks = await getRecentTracks(username, 6);
    console.log(`   -> Berhasil cache ${tracks.length} trek.`);
    const tracksSvg = renderSvg(tracks);
    await fs.writeFile(tracksPath, tracksSvg, 'utf-8');

    const albumsPath = path.join(outputDir, 'top-albums.svg');
    console.log(`2. Mengambil top albums publik untuk ${username}...`);
    const albums = await getTopAlbums(username, 6);
    console.log(`   -> Berhasil cache ${albums.length} album.`);
    const albumsSvg = renderAlbumGridSvg(albums);
    await fs.writeFile(albumsPath, albumsSvg, 'utf-8');

    console.log('Selesai! Seluruh SVG berhasil di-cache ke folder dist.');
}

main().catch((err) => {
    console.error('Terjadi kegagalan pipeline:', err);
    process.exit(1);
});
