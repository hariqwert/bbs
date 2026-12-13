import https from 'https';
import zlib from 'zlib';

export interface JfoChannel {
    id: string;
    channel_id: string;
    extId: string;
    name: string;
    title: string;
    category: string;
    group: string;
    language: string;
    logo: string;
    source: 'jfo';
    manifest_url: string;
    isLive: boolean;
    currentProgram?: string;
}

export interface JfoResolvedChannel {
    success: boolean;
    channelId: string;
    channelName: string;
    mpdUrl: string;
    keyId: string;
    key: string;
    keys: string[];
    keyMap: Record<string, string>;
    cookie: string;
    manifestUrl: string;
    playUrl: string;
    error?: string;
}

const CATALOG_URL = 'https://jiotvplus-channel.cdn-dtv.workers.dev/';
const CATALOG_TTL_MS = 10 * 60 * 1000;
const RESOLVE_TTL_MS = 5 * 60 * 1000;

let catalogCache: {
    channels: JfoChannel[];
    categories: Array<{ name: string; count: number }>;
    updatedAt: number;
} | null = null;
let pendingCatalog: Promise<typeof catalogCache> | null = null;

const resolveCache = new Map<string, { data: JfoResolvedChannel; expiresAt: number }>();

function fetchIPv4(targetUrl: string, headers: Record<string, string> = {}, timeoutMs = 10000): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const req = https.get(targetUrl, {
            family: 4,
            timeout: timeoutMs,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
                'Accept-Encoding': 'gzip, deflate',
                ...headers
            }
        }, (res) => {
            if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                const nextUrl = new URL(res.headers.location, targetUrl).toString();
                return fetchIPv4(nextUrl, headers, timeoutMs).then(resolve, reject);
            }
            const enc = (res.headers['content-encoding'] || '').toLowerCase();
            let stream: NodeJS.ReadableStream = res;
            if (enc.includes('gzip')) stream = res.pipe(zlib.createGunzip());
            else if (enc.includes('deflate')) stream = res.pipe(zlib.createInflate());
            let body = '';
            stream.on('data', (chunk) => { body += chunk.toString('utf8'); });
            stream.on('end', () => resolve({ status: res.statusCode || 0, body }));
            stream.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error(`Timeout after ${timeoutMs}ms`)));
        req.on('error', reject);
    });
}

export async function getJfoChannels(forceRefresh = false): Promise<{
    channels: JfoChannel[];
    categories: Array<{ name: string; count: number }>;
    updatedAt: number;
}> {
    const now = Date.now();
    if (!forceRefresh && catalogCache && (now - catalogCache.updatedAt < CATALOG_TTL_MS)) {
        return catalogCache;
    }
    if (pendingCatalog) {
        const res = await pendingCatalog;
        return res || { channels: [], categories: [], updatedAt: now };
    }

    pendingCatalog = (async () => {
        const { status, body } = await fetchIPv4(CATALOG_URL, { 'Accept': 'application/json' }, 12000);
        if (status !== 200) throw new Error(`JFO catalog returned HTTP ${status}`);
        const parsed = JSON.parse(body);
        const list: any[] = Array.isArray(parsed?.data) ? parsed.data : [];

        const catMap = new Map<string, number>();
        const channels: JfoChannel[] = [];

        for (const item of list) {
            const id = String(item?.contentId || '').trim();
            const name = String(item?.name || '').trim();
            if (!id || !name) continue;
            const genres: string[] = Array.isArray(item?.genres) ? item.genres : [];
            const category = (genres[0] || 'General').trim() || 'General';
            catMap.set(category, (catMap.get(category) || 0) + 1);

            channels.push({
                id,
                channel_id: id,
                extId: String(item?.extId || ''),
                name,
                title: name,
                category,
                group: category,
                language: String(item?.language || ''),
                logo: String(item?.thumbnail || item?.stillFallback || item?.still || ''),
                source: 'jfo',
                manifest_url: `/api/jfo/manifest/${encodeURIComponent(id)}.mpd`,
                isLive: true,
                currentProgram: item?.currentProgram?.title ? String(item.currentProgram.title) : ''
            });
        }

        const categories = Array.from(catMap.entries())
            .map(([name, count]) => ({ name, count }))
            .sort((a, b) => b.count - a.count);

        catalogCache = { channels, categories, updatedAt: Date.now() };
        console.log(`[JfoService] Synced ${channels.length} channels across ${categories.length} categories.`);
        return catalogCache;
    })();

    try {
        const res = await pendingCatalog;
        return res || { channels: [], categories: [], updatedAt: Date.now() };
    } finally {
        pendingCatalog = null;
    }
}

function unescapeNextChunk(raw: string): string {
    return raw
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
}

export async function resolveJfoChannel(channelId: string): Promise<JfoResolvedChannel> {
    const cleanId = String(channelId || '').replace(/\.mpd$/i, '').trim();
    if (!cleanId) {
        return {
            success: false, channelId: '', channelName: '', mpdUrl: '', keyId: '', key: '',
            keys: [], keyMap: {}, cookie: '', manifestUrl: '', playUrl: '', error: 'Missing channel ID'
        };
    }

    const cached = resolveCache.get(cleanId);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
    }

    const pageUrl = `https://dtvworld.in/live-tv/channel/live/${encodeURIComponent(cleanId)}`;
    const { status, body } = await fetchIPv4(pageUrl, { 'Accept': 'text/html' }, 10000);
    if (status !== 200 || !body.includes('mpdUrl')) {
        return {
            success: false, channelId: cleanId, channelName: '', mpdUrl: '', keyId: '', key: '',
            keys: [], keyMap: {}, cookie: '', manifestUrl: '', playUrl: '', error: `Upstream returned HTTP ${status}`
        };
    }

    const pushes = [...body.matchAll(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g)].map(m => unescapeNextChunk(m[1])).join('');
    const mpdMatch = pushes.match(/"mpdUrl":"([^"]+)"/);
    const mpdUrl = mpdMatch ? mpdMatch[1] : '';
    const ckLicenseMatch = pushes.match(/"clearkeyLicense":"([^"]*)"/);
    const clearkeyLicense = ckLicenseMatch ? ckLicenseMatch[1] : '';
    const cookieMatch = pushes.match(/"cookie":"([^"]*)"/);
    const rawCookie = cookieMatch ? cookieMatch[1] : '';
    const cookie = rawCookie ? (rawCookie.startsWith('__hdnea__=') ? rawCookie : `__hdnea__=${rawCookie}`) : '';
    const nameMatch = pushes.match(/"channelName":"([^"]*)"/);
    const channelName = nameMatch ? nameMatch[1] : `Channel ${cleanId}`;

    let keys: string[] = [];
    const keysMatch = pushes.match(/"keys":(\[[^\]]*\])/);
    if (keysMatch) {
        try { keys = JSON.parse(keysMatch[1]); } catch {}
    }

    let keyMap: Record<string, string> = {};
    const keyMapMatch = pushes.match(/"keyMap":(\{[^}]*\})/);
    if (keyMapMatch) {
        try { keyMap = JSON.parse(keyMapMatch[1]); } catch {}
    }

    let keyId = '';
    let key = '';
    const firstPair = Object.entries(keyMap)[0] || (keys[0] ? keys[0].split(':') : (clearkeyLicense ? clearkeyLicense.split(':') : []));
    if (firstPair && firstPair.length >= 2) {
        keyId = String(firstPair[0]).trim().replace(/-/g, '').toLowerCase();
        key = String(firstPair[1]).trim().toLowerCase();
    }

    if (!mpdUrl) {
        return {
            success: false, channelId: cleanId, channelName, mpdUrl: '', keyId, key,
            keys, keyMap, cookie, manifestUrl: '', playUrl: '', error: 'No MPD stream URL found for channel'
        };
    }

    const isHls = mpdUrl.includes('.m3u8');
    const manifestUrl = `/api/jfo/manifest/${encodeURIComponent(cleanId)}.${isHls ? 'm3u8' : 'mpd'}`;
    const allKeyPairs = Object.keys(keyMap).length > 0
        ? Object.entries(keyMap).map(([k, v]) => `${String(k).replace(/-/g, '').toLowerCase()}:${String(v).toLowerCase()}`)
        : (keys.length > 0 ? keys : (keyId && key ? [`${keyId}:${key}`] : []));
    const drmQuery = (!isHls && keyId && key) ? `&key_id=${encodeURIComponent(keyId)}&key=${encodeURIComponent(key)}` : '';
    const ckQuery = (!isHls && allKeyPairs.length > 0) ? `&clearkey=${encodeURIComponent(allKeyPairs.join(','))}` : '';
    const tokQuery = cookie ? `&token=${encodeURIComponent(cookie)}` : '';
    const playUrl = `/play_consumet.php?channel_id=jfo-${encodeURIComponent(cleanId)}&url=${encodeURIComponent(manifestUrl)}${drmQuery}${ckQuery}${tokQuery}&name=${encodeURIComponent(channelName)}&source=jfo&type=${isHls ? 'hls' : 'dash'}`;

    const resolved: JfoResolvedChannel = {
        success: true,
        channelId: cleanId,
        channelName,
        mpdUrl,
        keyId,
        key,
        keys,
        keyMap,
        cookie,
        manifestUrl,
        playUrl
    };

    resolveCache.set(cleanId, { data: resolved, expiresAt: Date.now() + RESOLVE_TTL_MS });
    return resolved;
}

function rewriteJfoHlsPlaylist(body: string, baseUrl: string, cookie: string, channelId: string): string {
    const appendTok = (u: string) => {
        if (!cookie || u.includes('__hdnea__=')) return u;
        return `${u}${u.includes('?') ? '&' : '?'}${cookie}`;
    };
    const toTarget = (rawUri: string) => {
        const abs = rawUri.startsWith('http') ? rawUri : new URL(rawUri, baseUrl).toString();
        const authed = appendTok(abs);
        if (/\.m3u8(\?|$)/i.test(abs)) {
            return `/api/jfo/proxy?id=${encodeURIComponent(channelId)}&url=${encodeURIComponent(authed)}`;
        }
        return authed;
    };

    return body.split(/\r?\n/).map((line) => {
        const t = line.trim();
        if (!t) return line;
        if (t.startsWith('#')) {
            return line.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${toTarget(uri)}"`);
        }
        return toTarget(t);
    }).join('\n');
}

export async function proxyJfoUrl(channelId: string, targetUrl: string): Promise<{ status: number; contentType: string; body?: string; redirectUrl?: string } | null> {
    const resolved = await resolveJfoChannel(channelId);
    const cookie = resolved.cookie || '';
    const sep = targetUrl.includes('?') ? '&' : '?';
    const authedUrl = (cookie && !targetUrl.includes('__hdnea__=')) ? `${targetUrl}${sep}${cookie}` : targetUrl;
    try {
        const { status, body } = await fetchIPv4(authedUrl, {
            'Referer': 'https://www.jiotv.com/',
            'Origin': 'https://www.jiotv.com',
            'Cookie': cookie,
            'User-Agent': 'Mozilla/5.0 (Linux; Android 11; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'
        }, 10000);
        if (status < 200 || status >= 400 || !body) {
            return { status: 302, contentType: 'application/vnd.apple.mpegurl', redirectUrl: authedUrl };
        }
        const rewritten = rewriteJfoHlsPlaylist(body, authedUrl, cookie, channelId);
        return { status: 200, contentType: 'application/vnd.apple.mpegurl', body: rewritten };
    } catch {
        return { status: 302, contentType: 'application/vnd.apple.mpegurl', redirectUrl: authedUrl };
    }
}

export async function getJfoRewrittenManifest(channelId: string): Promise<{ manifest?: string; contentType?: string; redirectUrl?: string } | null> {
    const resolved = await resolveJfoChannel(channelId);
    if (!resolved.success || !resolved.mpdUrl) return null;

    const sep = resolved.mpdUrl.includes('?') ? '&' : '?';
    const authedMpdUrl = resolved.cookie && !resolved.mpdUrl.includes('__hdnea__=')
        ? `${resolved.mpdUrl}${sep}${resolved.cookie}`
        : resolved.mpdUrl;

    try {
        const { status, body } = await fetchIPv4(authedMpdUrl, {
            'Referer': 'https://www.jiotv.com/',
            'Origin': 'https://www.jiotv.com',
            'Cookie': resolved.cookie,
            'User-Agent': 'Mozilla/5.0 (Linux; Android 11; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'
        }, 10000);

        if (status < 200 || status >= 400 || !body) {
            return { redirectUrl: authedMpdUrl };
        }

        if (resolved.mpdUrl.includes('.m3u8')) {
            return {
                manifest: rewriteJfoHlsPlaylist(body, authedMpdUrl, resolved.cookie, resolved.channelId),
                contentType: 'application/vnd.apple.mpegurl'
            };
        }

        const baseDir = resolved.mpdUrl.substring(0, resolved.mpdUrl.lastIndexOf('/') + 1);
        const xmlCookie = resolved.cookie ? resolved.cookie.replace(/&/g, '&amp;') : '';
        let manifest = body;

        if (/<BaseURL>/i.test(manifest)) {
            manifest = manifest.replace(/<BaseURL>([^<]+)<\/BaseURL>/gi, (_, inner) => {
                const trimmed = inner.trim();
                const abs = trimmed.startsWith('http') ? trimmed : new URL(trimmed, baseDir).toString();
                return `<BaseURL>${abs.split('?')[0]}</BaseURL>`;
            });
        } else {
            manifest = manifest.replace(/<MPD([^>]*)>/i, `<MPD$1>\n  <BaseURL>${baseDir}</BaseURL>`);
        }

        if (xmlCookie) {
            manifest = manifest.replace(/\b(media|initialization)="([^"]+)"/gi, (_, attr, val) => {
                if (val.includes('__hdnea__=')) return `${attr}="${val}"`;
                const sep2 = val.includes('?') ? '&amp;' : '?';
                return `${attr}="${val}${sep2}${xmlCookie}"`;
            });
        }

        if (!manifest.includes('1077efec-c0b2-4d02-ace3-3c1e52e2fb4b') && resolved.keyId) {
            manifest = manifest.replace(
                /<AdaptationSet([^>]*)>/gi,
                `<AdaptationSet$1>\n      <ContentProtection schemeIdUri="urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b"/>`
            );
        }

        return { manifest, contentType: 'application/dash+xml' };
    } catch {
        return { redirectUrl: authedMpdUrl };
    }
}
