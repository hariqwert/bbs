# JFO Live TV Integration Guide (`AGENTS.md`)

Instructions for AI coding agents integrating **JFO** (1,000+ JioTV+ ClearKey DASH channels) into the Stalker Pro 2.0 / `consumet.html` system.

---

## 1. Architecture Overview

1. **Catalog Source (`1,006` channels, `14` categories)**
   - Public JSON worker: `https://jiotvplus-channel.cdn-dtv.workers.dev/`
   - Returns `{ code: 200, count, data: [...] }` with `contentId`, `extId`, `name`, `genres`, `language`, `thumbnail`, `currentProgram`.
   - **Important**: Does *not* include stream URLs, ClearKeys, or `__hdnea__` tokens.
2. **On-Demand Stream & ClearKey Resolver**
   - Upstream SSR page: `https://dtvworld.in/live-tv/channel/live/<contentId>`
   - Extract `mpdUrl`, `clearkeyLicense`, `keys[]`, `keyMap`, `cookie` (`__hdnea__=...`), and `channelName` from Next.js `self.__next_f` RSC chunks.
3. **CRITICAL: IPv4 + Segment Token Rules**
   - **Force IPv4 (`family: 4`)** in Node `https.get` when fetching `jiotvplus-channel.cdn-dtv.workers.dev`, `dtvworld.in`, and `jiotvpllive.cdn.jio.com` (prevents IPv6 `ECONNABORTED` timeouts on Cloudflare/Akamai).
   - **Do NOT put `?__hdnea__=...` in `<BaseURL>`**: URL resolution strips query strings from `<BaseURL>` when resolving relative `<SegmentTemplate>` paths, causing `403` (`Shaka Error 1001`) on `.dash` segments. Keep `<BaseURL>` clean and append `?__hdnea__=...` directly to every `media="..."` and `initialization="..."` attribute.
   - **Pass multi-key ClearKeys**: Send both `key_id` + `key` and comma-separated `&clearkey=kid1:key1,kid2:key2,...` in `playUrl` for multi-track video/audio decryption in `play_consumet.php`.

---

## 2. Step-by-Step Integration

### Step 1: Copy Service File
Place `src/services/jfoService.ts` from this repo into `src/services/jfoService.ts` of your target project.

Exported functions:
- `getJfoChannels(forceRefresh?: boolean)` — fetches & caches the catalog (10 min TTL).
- `resolveJfoChannel(channelId: string)` — resolves `mpdUrl`, ClearKeys, `__hdnea__` cookie, and `playUrl` (5 min TTL).
- `getJfoRewrittenManifest(channelId: string)` — fetches upstream `.mpd` with `Referer: https://www.jiotv.com/`, rewrites `<BaseURL>`, attaches `?__hdnea__=...` to `media`/`initialization` attributes, and ensures W3C ClearKey `ContentProtection` (`urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b`).

### Step 2: Mount Express Routes in `server.ts`
Import from `./src/services/jfoService`:
```ts
import { getJfoChannels, resolveJfoChannel, getJfoRewrittenManifest } from './src/services/jfoService';
```

Add endpoints alongside your Live TV routes:
```ts
app.get('/api/jfo/channels', async (req: Request, res: Response) => {
    try {
        const force = req.query.refresh === '1' || req.query.force === 'true';
        const data = await getJfoChannels(force);
        res.json({
            status: 'success',
            success: true,
            count: data.channels.length,
            updatedAt: new Date(data.updatedAt).toISOString(),
            categories: data.categories,
            channels: data.channels
        });
    } catch (err: any) {
        res.status(500).json({ status: 'error', success: false, message: err?.message || 'Failed to fetch JFO catalog', channels: [] });
    }
});

app.get('/api/jfo/resolve/:id', async (req: Request, res: Response) => {
    try {
        const data = await resolveJfoChannel(req.params.id as string);
        if (!data.success) return res.status(404).json(data);
        res.json(data);
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message || 'Failed to resolve JFO channel' });
    }
});

app.get(['/api/jfo/manifest/:id', '/api/jfo/manifest/:id.mpd'], async (req: Request, res: Response) => {
    try {
        const rawId = (req.params.id as string || '').replace(/\.mpd$/i, '');
        const result = await getJfoRewrittenManifest(rawId);
        if (!result || !result.manifest) return res.status(404).send('JFO Manifest not found or upstream unavailable');
        res.setHeader('Content-Type', result.contentType || 'application/dash+xml');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        return res.send(result.manifest);
    } catch {
        res.status(500).send('Error generating JFO manifest');
    }
});
```

### Step 3: Wire UI in `consumet.html`
1. Add the **JFO** tab button in the Live TV source switcher:
   ```html
   <button type="button" onclick="switchLiveTvCatalog('jfo')" id="btn-livetv-src-jfo" class="px-3 py-1.5 rounded-lg text-xs font-medium transition-all text-neutral-300 hover:text-white hover:bg-white/[0.06] shrink-0">
       JFO
   </button>
   ```
2. Add state & loaders:
   - `window.jfoAllChannels = []`, `window.jfoCategoriesList = []`, `window.jfoActiveCategory = 'all'`
   - `loadJfoCatalog(force)` fetching `/api/jfo/channels`
   - `window.playJfoChannel(channelId, channelName)` fetching `/api/jfo/resolve/${channelId}` and calling `openLiveNowEventDirect(data.playUrl, 'livetv')`
3. Handle `source === 'jfo'` in `switchLiveTvCatalog`, `renderLiveTvCategoryPills`, `filterLiveTvCategory`, and `renderLiveTvChannelsGrid` (using `playJfoChannel(...)` as the card click action).

---

## 3. Verification Checklist
1. `getJfoChannels(true)` returns ~1,006 channels across ~14 categories.
2. `resolveJfoChannel('301229')` returns `success: true`, `mpdUrl`, `keys.length > 0`, and `playUrl` pointing to `/play_consumet.php?...&type=dash`.
3. `getJfoRewrittenManifest('301229')` returns `application/dash+xml` where `initialization="..."` / `media="..."` URLs contain `__hdnea__=` and return HTTP `200` when fetched with `Referer: https://www.jiotv.com/`.
