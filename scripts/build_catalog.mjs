/**
 * VTEEN Git-Native Catalog & Version Builder (Zero-Dependency Node.js)
 * - Validates all JSON files in data/ and data/series/*.json
 * - Rebuilds data/catalog.json from data/series/*.json
 * - Computes deterministic content hashes in data/version.json so browsers/CDNs
 *   only re-fetch modified shards and cache unchanged shards at 0ms.
 * - Optionally migrates legacy monolithic data/movies.json if present.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const SERIES_DIR = path.join(DATA_DIR, 'series');
const LEGACY_MOVIES_PATH = path.join(DATA_DIR, 'movies.json');
const CATALOG_PATH = path.join(DATA_DIR, 'catalog.json');
const VERSION_PATH = path.join(DATA_DIR, 'version.json');

function shortHash(content) {
    return crypto.createHash('sha1').update(content).digest('hex').slice(0, 8);
}

function writeJsonIfChanged(filePath, data) {
    const next = JSON.stringify(data, null, 2) + '\n';
    if (fs.existsSync(filePath)) {
        const cur = fs.readFileSync(filePath, 'utf8');
        if (cur === next) return false;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, next, 'utf8');
    return true;
}

function slugify(str) {
    let s = String(str || '').trim().toLowerCase();
    s = s.replace(/(à|á|ạ|ả|ã|â|ầ|ấ|ậ|ẩ|ẫ|ă|ằ|ắ|ặ|ẳ|ẵ)/g, 'a');
    s = s.replace(/(è|é|ẹ|ẻ|ẽ|ê|ề|ế|ệ|ể|ễ)/g, 'e');
    s = s.replace(/(ì|í|ị|ỉ|ĩ)/g, 'i');
    s = s.replace(/(ò|ó|ọ|ỏ|õ|ô|ồ|ố|ộ|ổ|ỗ|ơ|ờ|ớ|ợ|ở|ỡ)/g, 'o');
    s = s.replace(/(ù|ú|ụ|ủ|ũ|ư|ừ|ứ|ự|ử|ữ)/g, 'u');
    s = s.replace(/(ỳ|ý|ỵ|ỷ|ỹ)/g, 'y');
    s = s.replace(/(đ)/g, 'd');
    s = s.replace(/[^a-z0-9-\s]/g, '');
    s = s.replace(/([\s-]+)/g, '-');
    return s.replace(/^-+|-+$/g, '');
}

function migrateLegacyMoviesIfPresent() {
    if (!fs.existsSync(LEGACY_MOVIES_PATH)) return false;
    const raw = JSON.parse(fs.readFileSync(LEGACY_MOVIES_PATH, 'utf8'));
    if (!Array.isArray(raw) || raw.length === 0) return false;

    fs.mkdirSync(SERIES_DIR, { recursive: true });
    const groups = new Map();

    for (const row of raw) {
        const seriesName = String(row.series_name || row.title || '').trim();
        if (!seriesName) continue;
        const slug = String(row.slug || slugify(seriesName)).trim();
        if (!groups.has(slug)) {
            groups.set(slug, {
                slug,
                series_name: seriesName,
                poster: String(row.poster || '').trim(),
                type: String(row.type || 'series').trim() || 'series',
                description: String(row.description || '').trim(),
                updated_at: String(row.added_at || '').trim(),
                episodes: []
            });
        }
        const g = groups.get(slug);
        if (!g.poster && row.poster) g.poster = String(row.poster).trim();
        if (!g.description && row.description) g.description = String(row.description).trim();
        if (row.added_at && String(row.added_at) > g.updated_at) {
            g.updated_at = String(row.added_at).trim();
        }
        g.episodes.push({
            id: Number(row.id) || 0,
            episode: parseInt(row.episode, 10) || 1,
            title: String(row.title || `Tập ${row.episode || 1}`).trim(),
            embed_link: String(row.embed_link || '').trim(),
            embed_link_2: String(row.embed_link_2 || '').trim()
        });
    }

    let totalWrittenEps = 0;
    for (const [slug, seriesObj] of groups) {
        seriesObj.episodes.sort((a, b) => a.episode - b.episode || a.id - b.id);
        totalWrittenEps += seriesObj.episodes.length;
        writeJsonIfChanged(path.join(SERIES_DIR, `${slug}.json`), seriesObj);
    }

    console.log(`[migrate] Converted ${raw.length} rows -> ${groups.size} series (${totalWrittenEps} episodes).`);
    fs.unlinkSync(LEGACY_MOVIES_PATH);
    console.log('[migrate] Removed monolithic data/movies.json.');
    return true;
}

function buildCatalogAndVersions() {
    fs.mkdirSync(SERIES_DIR, { recursive: true });
    const files = fs.readdirSync(SERIES_DIR).filter(f => f.endsWith('.json')).sort();
    const catalog = [];
    const seriesHashes = {};
    let maxEpisodeId = 0;
    let totalEpisodes = 0;

    for (const file of files) {
        const fullPath = path.join(SERIES_DIR, file);
        const text = fs.readFileSync(fullPath, 'utf8');
        const data = JSON.parse(text);
        const slug = String(data.slug || file.replace(/\.json$/, '')).trim();
        const episodes = Array.isArray(data.episodes) ? data.episodes : [];
        let latestEp = 0;
        for (const ep of episodes) {
            const epNum = parseInt(ep.episode, 10) || 1;
            if (epNum > latestEp) latestEp = epNum;
            if ((Number(ep.id) || 0) > maxEpisodeId) maxEpisodeId = Number(ep.id);
        }
        totalEpisodes += episodes.length;
        seriesHashes[slug] = shortHash(text);

        catalog.push({
            slug,
            display_name: String(data.series_name || slug).trim(),
            poster: String(data.poster || '').trim(),
            type: String(data.type || 'series').trim() || 'series',
            total_eps: episodes.length,
            latest_ep: latestEp || episodes.length || 1,
            updated_at: String(data.updated_at || '').trim()
        });
    }

    catalog.sort((a, b) => a.display_name.localeCompare(b.display_name, 'vi'));
    writeJsonIfChanged(CATALOG_PATH, catalog);

    const catalogText = fs.readFileSync(CATALOG_PATH, 'utf8');
    const imagesText = fs.existsSync(path.join(DATA_DIR, 'images.json'))
        ? fs.readFileSync(path.join(DATA_DIR, 'images.json'), 'utf8')
        : '[]';
    const driveText = fs.existsSync(path.join(DATA_DIR, 'drive.json'))
        ? fs.readFileSync(path.join(DATA_DIR, 'drive.json'), 'utf8')
        : '[]';
    const postersText = fs.existsSync(path.join(DATA_DIR, 'posters.json'))
        ? fs.readFileSync(path.join(DATA_DIR, 'posters.json'), 'utf8')
        : '[]';

    // Validate other JSON files
    for (const jf of ['images.json', 'drive.json', 'posters.json', 'users.json', 'drive_config.json', 'youtube_default.json']) {
        const p = path.join(DATA_DIR, jf);
        if (fs.existsSync(p)) JSON.parse(fs.readFileSync(p, 'utf8'));
    }

    const versionObj = {
        schema: 2,
        max_id: maxEpisodeId,
        catalog: shortHash(catalogText),
        images: shortHash(imagesText),
        drive: shortHash(driveText),
        posters: shortHash(postersText),
        series: seriesHashes
    };
    writeJsonIfChanged(VERSION_PATH, versionObj);

    console.log(`[catalog] ${catalog.length} series | ${totalEpisodes} episodes | max_id=${maxEpisodeId} | catalog=${(Buffer.byteLength(catalogText) / 1024).toFixed(2)} KB`);
}

function validateFrontendSyntax() {
    const jsFiles = ['assets/js/vteen-core.js', 'assets/js/universe-stream.js', 'assets/js/global.js'];
    for (const f of jsFiles) {
        const p = path.join(ROOT, f);
        if (fs.existsSync(p)) {
            new vm.Script(fs.readFileSync(p, 'utf8'), { filename: f });
        }
    }
    const htmlDirs = ['', 'admin', 'driver', 'tube'];
    let scriptBlocks = 0;
    for (const d of htmlDirs) {
        const dirPath = path.join(ROOT, d);
        if (!fs.existsSync(dirPath)) continue;
        for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
            const rel = d ? `${d}/${entry.name}` : entry.name;
            const html = fs.readFileSync(path.join(dirPath, entry.name), 'utf8');
            const matches = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
            matches.forEach((m, idx) => {
                new vm.Script(m[1], { filename: `${rel}#script${idx}` });
                scriptBlocks++;
            });
        }
    }
    console.log(`[syntax] Validated ${jsFiles.length} JS files and ${scriptBlocks} inline HTML script blocks.`);
}

migrateLegacyMoviesIfPresent();
buildCatalogAndVersions();
validateFrontendSyntax();
