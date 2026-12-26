import {
  API_ENDPOINTS,
  AUDIO_HOST_HINTS,
  DEFAULT_API_TEMPLATE,
  KUGOU_SAME_HOST_STREAM,
  SEARCH_PAGE_SIZE,
} from '../config/env';
import type { ApiEndpoint } from '../config/env';
import { demoSearch, demoSongs } from './demo';
import { normalizeArtist, normalizeTitle } from './duration';
import { resolveViaItunes } from './fallback-sources';
import { getPlatform } from './platforms';
import {
  asNumber,
  asString,
  isRecord,
  isThrottleError,
  pickString,
  RequestError,
  request,
} from './request';
import {
  getSettings,
  readSearchCache,
  searchCacheKey,
  writeSearchCache,
} from './storage';
import type { PlatformKey, Quality, Song } from './types';

export type MetingType =
  | 'search'
  | 'song'
  | 'url'
  | 'pic'
  | 'lrc'
  | 'playlist'
  | 'album'
  | 'artist';

interface MetingQuery {
  server: string;
  type: MetingType;
  id: string;
  page?: number;
  quality?: string;
  /** Meting 的 type=url 需要签名，从搜索结果里的指针上取 */
  auth?: string;
}

/**
 * 解析出来的一个可播放候选。
 *
 * 两种形态：
 *  - 直接型：url 就是能塞给播放器的地址（Meting 的 302 或直链）
 *  - 延迟型：url 为空，需要调用 resolve() 换一次网络请求才能拿到地址。
 *    iTunes 返回 JSON，必须先取一次再播，放在这里是为了
 *    「前面几条都失败才去问」——正常播放不会被它们拖慢。
 */
export interface UrlCandidate {
  url: string;
  via: string;
  resolve?: () => Promise<string>;
  /** 只有 30 秒试听，界面上要如实标出来 */
  trial?: boolean;
}

/** 按模板拼出接口地址，模板里没有的占位符会保持原样 */
function buildUrl(
  template: string,
  query: MetingQuery,
  qualityFallback = '320',
): string {
  let url = template.trim() || DEFAULT_API_TEMPLATE;
  url = url
    .replace(/\{server\}/g, encodeURIComponent(query.server))
    .replace(/\{type\}/g, encodeURIComponent(query.type))
    .replace(/\{id\}/g, encodeURIComponent(query.id));

  if (url.indexOf('{quality}') >= 0) {
    url = url.replace(/\{quality\}/g, encodeURIComponent(query.quality ?? qualityFallback));
  }
  if (query.auth) {
    url = url.replace(/\{auth\}/g, encodeURIComponent(query.auth));
    if (url.indexOf('auth=') < 0) {
      url += `${url.indexOf('?') >= 0 ? '&' : '?'}auth=${encodeURIComponent(query.auth)}`;
    }
  }
  if (query.page && query.page > 1) {
    url += `${url.indexOf('?') >= 0 ? '&' : '?'}page=${query.page}`;
  }
  return url;
}

/** 支持 https 的 CDN，只有这些才把 http 提升成 https */
const HTTPS_HOSTS: readonly string[] = [
  'api.kfjie.me',
  'met.liiiu.cn',
  'music.126.net',
  'music.126.com',
  'qqmusic.qq.com',
  'kugou.com',
  'kgimg.com',
  'kuwo.cn',
] as const;

/* -------------------------------------------------------------------------- */
/* 实例能力表                                                                  */
/* -------------------------------------------------------------------------- */

/** 找到某个模板对应的实例描述；用户自己填的地址会返回 null */
export function endpointOf(template: string): ApiEndpoint | null {
  const key = template.trim();
  return API_ENDPOINTS.find((item) => item.template.trim() === key) ?? null;
}

/** 这个实例能不能处理这个 server（没写 servers 就是全能） */
function servesServer(endpoint: ApiEndpoint | null, server: string): boolean {
  if (!endpoint) return true;
  if (!endpoint.servers) return true;
  return endpoint.servers.indexOf(server) >= 0;
}

/**
 * 排出一条「按顺序尝试」的模板列表。
 *
 * 第一位永远是用户设置的地址（可能已经被改成别的实例），
 * 后面按 API_ENDPOINTS 的顺序补齐真正支持该能力的实例。
 *
 * 这样即便本地还存着 0.4.0 时代那个已经死掉的 api.i-meto.com，
 * 第一次请求失败后也会自动切到 kfjie，不需要用户手动去设置页改。
 */
function templateOrder(
  primary: string,
  server: string,
  capability: 'search' | 'stream',
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: string): void => {
    const text = value.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    out.push(text);
  };

  push(primary);
  API_ENDPOINTS.forEach((item) => {
    if (capability === 'search' && !item.search) return;
    if (capability === 'stream' && !item.stream) return;
    if (!servesServer(item, server)) return;
    push(item.template);
  });
  return out;
}

const AUDIO_EXT = /\.(mp3|m4a|aac|flac|wav|ogg|opus)(\?|$)/i;

function hostOf(url: string): string {
  const match = url.match(/^https?:\/\/([^/?#]+)/i);
  return match && match[1] ? match[1].toLowerCase() : '';
}

function hostEndsWith(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

/** 判断一个地址是不是音频直达链接（而不是 HTML 页面 / 接口指针） */
export function isDirectAudio(url: string): boolean {
  if (!url) return false;
  if (AUDIO_EXT.test(url)) return true;
  // 没有扩展名但域名是已知音频 CDN，视为直达
  const host = hostOf(url);
  return AUDIO_HOST_HINTS.some((suffix) => hostEndsWith(host, suffix)) && url.indexOf('/meting/') < 0;
}

/**
 * 识别 Meting 的「签名指针」。
 *
 * type=url 返回的往往不是 mp3，而是
 *   https://api.i-meto.com/meting/api?server=netease&type=url&id=123&auth=xxx
 * 这个地址自己会 302 到真正的 CDN。把它当直链用是能播的，
 * 但一旦需要重新解析，就必须把 auth 带上，否则接口回 401。
 */
export function parseMetingPointer(
  value: string,
): { server: string; id: string; auth: string } | null {
  if (!value || value.indexOf('type=url') < 0) return null;
  const server = (value.match(/[?&]server=([^&#]+)/) ?? [])[1] ?? '';
  const id = (value.match(/[?&]id=([^&#]+)/) ?? [])[1] ?? '';
  const auth = (value.match(/[?&]auth=([^&#]+)/) ?? [])[1] ?? '';
  if (!id) return null;
  return {
    server: decodeURIComponent(server),
    id: decodeURIComponent(id),
    auth: decodeURIComponent(auth),
  };
}

function normalizeUrl(value: string): string {
  if (!value) return '';
  let url = value.trim();
  if (url.indexOf('//') === 0) url = `https:${url}`;

  // 去掉默认端口。met.liiiu.cn 的歌单接口会把地址写成
  // https://met.liiiu.cn:443/meting/api?... 带端口的域名在小程序后台
  // 配不进合法域名（后台只认纯域名），也会让 white-list 校验直接不通过。
  url = url
    .replace(/^(https:\/\/[^/?#]+):443(?=[/?#]|$)/i, '$1')
    .replace(/^(http:\/\/[^/?#]+):80(?=[/?#]|$)/i, '$1');

  if (url.indexOf('http://') !== 0) return url;
  // 只有确认支持 https 的 CDN 才升级协议：
  // 咪咕之类的 CDN 只认 http，硬升成 https 会直接 404。
  const host = hostOf(url);
  const upgradable = HTTPS_HOSTS.some((suffix) => hostEndsWith(host, suffix));
  return upgradable ? `https://${url.slice(7)}` : url;
}

function extractIdFromUrl(url: string): string {
  if (!url) return '';
  const queryMatch = url.match(/[?&]id=([^&#]+)/);
  if (queryMatch && queryMatch[1]) {
    const value = decodeURIComponent(queryMatch[1]);
    return value === 'undefined' ? '' : value;
  }
  const pathMatch = url.match(/\/song\/(\d+)/);
  if (pathMatch && pathMatch[1]) return pathMatch[1];
  return '';
}

/** 兼容不同 Meting 部署的字段命名，统一成 Song */
export function normalizeSong(raw: unknown, source: PlatformKey): Song | null {
  if (!isRecord(raw)) return null;

  const name = pickString(raw, ['name', 'title', 'song', 'songname']).trim();
  if (!name) return null;

  const artistValue = raw.artist ?? raw.author ?? raw.singer ?? raw.artists;
  let artist = '';
  if (Array.isArray(artistValue)) {
    artist = artistValue
      .map((item) => (isRecord(item) ? pickString(item, ['name']) : asString(item)))
      .filter((item) => item.length > 0)
      .join(' / ');
  } else {
    artist = asString(artistValue);
  }

  let duration = asNumber(raw.duration ?? raw.interval ?? raw.time ?? 0);
  if (duration > 10000) duration = Math.round(duration / 1000);

  const url = normalizeUrl(pickString(raw, ['url', 'link', 'src', 'play_url']));
  const cover = normalizeUrl(
    pickString(raw, ['pic', 'cover', 'picture', 'img', 'album_pic']),
  );
  const lyricUrl = normalizeUrl(
    pickString(raw, ['lrc', 'lyric', 'lyrics', 'lyric_url']),
  );

  const idRaw = asString(raw.id ?? raw.song_id ?? raw.songid ?? raw.rid ?? raw.hash);
  const id = idRaw && idRaw !== 'undefined' ? idRaw : extractIdFromUrl(url) || '';
  // 酷我等音源在部分实例上会返回 id 为 undefined 的脏数据，这类条目直接丢掉，
  // 否则用户点进去只会看到「无法获取播放地址」。
  if (!id) return null;

  return {
    id,
    name,
    artist: artist.trim() || '未知歌手',
    album: pickString(raw, ['album', 'albumname', 'albumName']).trim(),
    cover,
    url,
    lyricUrl,
    source,
    duration: Math.max(0, Math.round(duration)),
  };
}

function parsePayload(payload: unknown): unknown {
  if (typeof payload !== 'string') return payload;
  const text = payload.trim();
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      console.warn('[meting] json parse failed', error);
      return payload;
    }
  }
  return payload;
}

function unwrapList(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (isRecord(payload)) {
    const keys = ['data', 'result', 'songs', 'list'];
    for (const key of keys) {
      const value = payload[key];
      if (Array.isArray(value)) return value;
      if (isRecord(value) && Array.isArray(value.songs)) return value.songs;
    }
  }
  return [];
}

export interface SearchOptions {
  keyword: string;
  source: PlatformKey;
  page?: number;
  /** 忽略缓存，下拉刷新时使用 */
  force?: boolean;
}

/** 被限流时的退避等待时间（毫秒），依次递增 */
const THROTTLE_BACKOFF = [900, 2200] as const;

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 用某一个模板搜一次。失败就抛，交给上层换实例。
 *
 * 被限流（429 / 503 / 服务器说「太频繁」）时先等一会儿再试，
 * 最多补两次。公共实例的限流大多是「短时间打太快」，
 * 等一两秒往往就恢复了，比立刻换实例更容易拿到结果。
 */
async function searchWith(
  template: string,
  server: string,
  keyword: string,
  source: PlatformKey,
  page: number,
  quality: string,
): Promise<Song[]> {
  const url = buildUrl(
    template,
    { server, type: 'search', id: keyword, page, quality },
    quality,
  );

  let lastError: unknown = null;
  for (let attempt = 0; attempt <= THROTTLE_BACKOFF.length; attempt += 1) {
    try {
      const raw = parsePayload(await request<unknown>({ url, timeout: 8000 }));
      if (typeof raw === 'string') {
        throw new RequestError(raw.slice(0, 60) || '接口返回异常', 0, raw);
      }
      return unwrapList(raw)
        .map((item) => normalizeSong(item, source))
        .filter((item): item is Song => item !== null)
        .slice(0, SEARCH_PAGE_SIZE);
    } catch (error) {
      lastError = error;
      const delay = THROTTLE_BACKOFF[attempt];
      if (!isThrottleError(error) || delay === undefined) break;
      console.info('[meting] 搜索被限流，等待后重试', template, delay);
      await sleep(delay);
    }
  }
  throw lastError instanceof Error ? lastError : new RequestError('搜索失败', 0);
}

/**
 * 搜索歌曲。
 * - 开启离线演示时直接返回内置音轨
 * - 命中缓存（10 分钟内）不发请求
 * - 主实例失败 / 空结果时自动换下一个实例重试（0.5.0 新增）
 */
export async function searchSongs(options: SearchOptions): Promise<Song[]> {
  const keyword = options.keyword.trim();
  const page = options.page ?? 1;
  if (!keyword) return [];

  const settings = getSettings();
  if (settings.useDemoData) return demoSearch(keyword, options.source);

  const cacheKey = searchCacheKey(keyword, options.source, page);
  if (!options.force && page === 1) {
    const cached = readSearchCache(cacheKey);
    if (cached) return cached;
  }

  const server = getPlatform(options.source).server;
  const templates = templateOrder(settings.apiTemplate, server, 'search');
  let lastError: unknown = null;
  let anyAnswered = false;

  for (let i = 0; i < templates.length; i += 1) {
    const template = templates[i];
    if (!template) continue;
    try {
      const songs = await searchWith(
        template,
        server,
        keyword,
        options.source,
        page,
        settings.quality,
      );
      anyAnswered = true;
      if (songs.length > 0) {
        if (page === 1) writeSearchCache(cacheKey, songs);
        if (i > 0) console.info('[meting] 搜索已切到备用实例', template);
        return songs;
      }
      // 返回空列表也算「这家没给我结果」，继续问下一家
    } catch (error) {
      lastError = error;
      console.warn('[meting] 搜索实例失败', template, error);
    }
  }

  // 有实例正常应答（只是没搜到）→ 返回空数组，界面显示「无结果」；
  // 全都打不通 → 抛异常，界面才能提示「检查网络 / 域名白名单」。
  if (!anyAnswered && lastError) {
    throw lastError instanceof Error ? lastError : new RequestError('搜索失败', 0);
  }
  return [];
}

/* -------------------------------------------------------------------------- */
/* 播放地址解析                                                                */
/* -------------------------------------------------------------------------- */

/** 中转模板套用：没有 {url} 占位符时把地址拼在末尾 */
export function applyAudioProxy(template: string, url: string): string {
  const base = template.trim();
  if (!base || url.indexOf('http') !== 0) return url;
  if (base.indexOf('{url}') >= 0) return base.replace(/\{url\}/g, encodeURIComponent(url));
  return base.indexOf('?') >= 0
    ? `${base}&url=${encodeURIComponent(url)}`
    : `${base}?url=${encodeURIComponent(url)}`;
}

interface CandidateCacheEntry {
  at: number;
  list: UrlCandidate[];
}

const candidateCache = new Map<string, CandidateCacheEntry>();
/**
 * 候选地址在内存里留多久。
 *
 * 0.7.3：放宽到 90 分钟。后台连播期间完全吃**进后台前**备好的存量，
 * 备得越早、听得越久，就越需要长一点的保质期。Meting 的音频直链
 * 一般几小时内有效，90 分钟是安全的折中 —— 真失效了，
 * 播放器的 onError 会作废它并走换源兜底，不会卡死。
 */
const CANDIDATE_TTL = 90 * 60 * 1000;

function cacheKeyOf(song: Song): string {
  return `${song.source}|${song.id}`;
}

function dedupe(list: UrlCandidate[]): UrlCandidate[] {
  const seen = new Set<string>();
  const out: UrlCandidate[] = [];
  list.forEach((item) => {
    // 延迟型候选没有 url，靠 via 去重
    if (!item.url) {
      if (seen.has(`lazy:${item.via}`)) return;
      seen.add(`lazy:${item.via}`);
      out.push(item);
      return;
    }
    if (item.url.indexOf('http') !== 0) return;
    if (seen.has(item.url)) return;
    seen.add(item.url);
    out.push(item);
  });
  return out;
}

/**
 * 按优先级列出「这首歌可能能播的地址」。
 *
 * 顺序（0.5.0 按实测重排）：
 *  1. 搜索结果里自带的签名指针（最快，一次 302 就到音频）
 *  2. 酷狗同源流 —— kfjie 的酷狗直链 302 到自家 /music/stream，
 *     音频全程不离开 api.kfjie.me，只需一个 downloadFile 域名
 *  3. 用指针里的 auth 重新调 type=url（指针过期后仍有机会拿到新地址）
 *  4. 逐个问备用实例（会按 servers 能力过滤，不拿酷狗 id 去问只认网易的实例）
 *  5. iTunes 30 秒试听（最后一层，保证至少有声音）
 *
 * 已删除的两层：
 *  - 网易云外链 music.163.com/song/media/outer/url：实测 302 到 /404，早就废了
 *  - GD 音乐台：常驻 503，偶尔 200 但 url 恒为空字符串，纯属浪费时间
 *
 * 只对「酷狗」这类同源音频做 HEAD 预探。网易云的直链会跳到 m7xx.music.126.net，
 * 那个域名不在 request 白名单里，预探必然失败，白白多等 2.5 秒 —— 交给播放器
 * 自己报错再换下一条反而更快。
 */
export async function resolveCandidates(song: Song): Promise<UrlCandidate[]> {
  const settings = getSettings();
  const cacheKey = cacheKeyOf(song);
  const hit = candidateCache.get(cacheKey);
  if (hit && Date.now() - hit.at < CANDIDATE_TTL && hit.list.length > 0) {
    return hit.list;
  }

  const server = getPlatform(song.source).server;
  // 0.7.0：播放器换成背景音频后，两个平台都解不了 flac
  // （BackgroundAudioManager 只支持 m4a / aac / mp3 / wav），
  // 所以选「超高」时统一按 320 解析，避免拿到 flac 直接放不出来。
  const quality: Quality = settings.quality === '999' ? '320' : settings.quality;
  const pointer = parseMetingPointer(song.url);
  const auth = pointer ? pointer.auth : '';
  const raw: UrlCandidate[] = [];

  if (song.url && song.url.indexOf('http') === 0) {
    raw.push({
      url: song.url,
      via: pointer ? '搜索结果（签名指针）' : '搜索结果（直链）',
    });
  }

  // 酷狗专用：把地址钉在同一台机器上，避免 302 到 kgimg / kugou 这些常变域名
  if (song.source === 'kugou' && auth && song.id) {
    raw.push({
      url: KUGOU_SAME_HOST_STREAM.replace('{id}', encodeURIComponent(song.id)).replace(
        '{auth}',
        encodeURIComponent(auth),
      ),
      via: '酷狗同源流',
    });
  }

  if (auth) {
    raw.push({
      url: buildUrl(
        settings.apiTemplate,
        { server, type: 'url', id: song.id, quality, auth },
        quality,
      ),
      via: '带 auth 重新解析',
    });
  }

  // 备用实例：按 servers 能力过滤；需要签名的实例不带 auth 必然 401，直接跳过
  const streams = templateOrder(settings.apiTemplate, server, 'stream').slice(1);
  streams.forEach((template, index) => {
    const endpoint = endpointOf(template);
    if (endpoint && endpoint.needAuth && !auth) return;
    raw.push({
      url: buildUrl(
        template,
        { server, type: 'url', id: song.id, quality, auth: auth || undefined },
        quality,
      ),
      via: `备用实例 ${index + 1}（${endpoint ? endpoint.label : '自定义'}）`,
    });
  });

  // 最后一层：iTunes 30 秒试听。到这一步已经没有任何完整音源了，
  // 与其弹「没有音源」，不如让用户听到 30 秒确认是不是这首。
  raw.push({
    url: '',
    via: 'iTunes 30 秒试听',
    trial: true,
    resolve: async () => {
      const trial = await resolveViaItunes(song);
      return trial ? trial.url : '';
    },
  });

  // 提速关键：不再在解析阶段做 HEAD 预探。
  // 以前这里会先探一次首个候选（最长 2.2 秒），探完才开始播放，
  // 用户感受到的就是「点了歌要等好几秒」。现在直接把候选交给播放器，
  // 地址坏了播放器会立刻报错并自动换下一条，比预探更快也更准。
  const ordered: UrlCandidate[] = dedupe(raw);

  if (ordered.length === 0) {
    throw new RequestError('这首歌暂时没有可用的音源（多为版权限制）', 404);
  }

  candidateCache.set(cacheKey, { at: Date.now(), list: ordered });
  return ordered;
}

/** 播放前兜底解析：返回最高优先级的地址，保留给老调用方与诊断页 */
export async function resolveSongUrl(song: Song): Promise<string> {
  const settings = getSettings();
  if (settings.useDemoData && !song.url) {
    throw new RequestError('演示音轨地址缺失', 0);
  }
  const list = await resolveCandidates(song);
  const first = list[0];
  if (!first) throw new RequestError('无法获取播放地址，可能受版权限制', 0);
  // 延迟型候选（iTunes 试听）要先换一次请求才拿得到地址
  let url = first.url;
  if (!url && first.resolve) url = await first.resolve();
  if (!url) throw new RequestError('无法获取播放地址，可能受版权限制', 0);
  return applyAudioProxy(settings.audioProxy, url);
}

/** 清掉某首歌的候选缓存，播放失败重试时调用 */
export function invalidateCandidates(song: Song): void {
  candidateCache.delete(cacheKeyOf(song));
}

/* -------------------------------------------------------------------------- */
/* 预加载                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 正在预加载中的歌曲，避免同一首歌被重复解析。
 * 列表预热和「下一首预热」可能同时点到同一首，这里做一次去重。
 */
const preloading = new Map<string, Promise<void>>();

/** 这首歌的候选地址是否已经备好（缓存命中且未过期） */
export function isCandidateReady(song: Song): boolean {
  const hit = candidateCache.get(cacheKeyOf(song));
  return !!hit && Date.now() - hit.at < CANDIDATE_TTL && hit.list.length > 0;
}

/**
 * 同步取一份已经备好的候选地址，**不发任何请求**。
 *
 * 后台自动续播必须靠它：小程序切到后台后随时会被挂起，
 * 任何一次 `await` 网络请求都可能永远等不到结果，
 * 而「下一首预热」早就把地址放在这个内存缓存里了 —— 必须优先用它。
 */
export function peekCandidates(song: Song): UrlCandidate[] | null {
  const hit = candidateCache.get(cacheKeyOf(song));
  if (!hit) return null;
  if (hit.list.length === 0) return null;
  if (Date.now() - hit.at >= CANDIDATE_TTL) return null;
  return hit.list;
}

/**
 * 不管过期不过期，内存里有就先拿出来。
 *
 * 只给「后台自动连播」用：那时候发不出新的解析请求，
 * 一个可能过期的地址，比一片安静强得多 —— 地址真失效了，
 * 播放器的 onError 会把它作废并换下一个候选。
 */
export function peekCandidatesLoose(song: Song): UrlCandidate[] | null {
  const hit = candidateCache.get(cacheKeyOf(song));
  if (!hit || hit.list.length === 0) return null;
  return hit.list;
}

/**
 * 提前把一首歌的播放地址解析好，但不播放。
 *
 * 只做「解析地址」这件纯网络准备，结果写进 candidateCache，
 * 用户真正点歌时 resolveCandidates 直接命中缓存，省掉一次网络往返。
 * 不创建音频、不出声，所以不会打扰用户。
 *
 * 已经备好或正在解析中的歌会直接跳过，不会重复发请求。
 */
export function preloadCandidates(song: Song): Promise<void> {
  if (isCandidateReady(song)) return Promise.resolve();

  const key = cacheKeyOf(song);
  const running = preloading.get(key);
  if (running) return running;

  const task = resolveCandidates(song)
    .then(() => undefined)
    .catch((error) => {
      // 预加载失败不打扰用户：真正点歌时会再走一遍完整解析
      console.warn('[meting] 预加载失败', song.source, song.id, error);
    })
    .finally(() => {
      preloading.delete(key);
    });

  preloading.set(key, task);
  return task;
}

/**
 * 批量预热一个列表的前若干首。
 *
 * 串行执行而不是并发：公共 Meting 实例对并发请求不友好，
 * 一次打太多反而整体变慢，还会把音源健康度打坏。
 * 每首之间留一点间隔，让正在播放的请求优先。
 */
/** 每首预热之间歇多久（毫秒）；复用文件顶部的 sleep() */
const PRELOAD_GAP_MS = 300;

export async function preloadList(
  songs: readonly Song[],
  limit: number,
  shouldContinue?: () => boolean,
): Promise<void> {
  const targets = songs.slice(0, Math.max(0, limit));
  for (let i = 0; i < targets.length; i += 1) {
    if (shouldContinue && !shouldContinue()) return;
    // 已经备好（或正在备）的歌直接跳过，别把时间浪费在重复解析上
    if (isCandidateReady(targets[i])) continue;
    await preloadCandidates(targets[i]);
    // 0.7.4：预热整个队列后请求量变大，每首之间歇一下，
    // 把网络让给正在播的歌，也避免公共 Meting 实例被并发打爆。
    if (i < targets.length - 1) await sleep(PRELOAD_GAP_MS);
  }
}

/** 供设置页做连通性测试 */
export interface ApiTestResult {
  count: number;
  /** 真正应答的实例模板（可能不是用户填的那个 —— 说明主实例又挂了） */
  template: string;
  label: string;
}

export async function testApi(
  apiTemplate: string,
  source: PlatformKey,
): Promise<ApiTestResult> {
  const server = getPlatform(source).server;
  const templates = templateOrder(apiTemplate, server, 'search');
  let lastError: unknown = null;

  for (let i = 0; i < templates.length; i += 1) {
    const template = templates[i];
    if (!template) continue;
    try {
      const url = buildUrl(template, {
        server,
        type: 'search',
        id: 'test',
        quality: getSettings().quality,
      });
      const raw = parsePayload(await request<unknown>({ url, timeout: 10000 }));
      if (typeof raw === 'string') {
        lastError = new RequestError(raw.slice(0, 60) || '接口返回异常', 0, raw);
        continue;
      }
      const endpoint = endpointOf(template);
      return {
        count: unwrapList(raw).length,
        template,
        label: endpoint ? endpoint.label : '自定义',
      };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new RequestError('接口连接失败', 0);
}

const PLAYLIST_TTL = 10 * 60 * 1000;

/**
 * 首页「换一批」用的整榜缓存。
 *
 * 榜单接口一次就能返回 200 首，但首页只显示 6 首。以前每次刷新都只取前 6 首，
 * 于是不管刷新多少次，看到的永远是同一批歌 —— 用户会以为「刷新没生效」。
 * 现在把整榜存下来，刷新时从里面换一段显示，既不用重复请求接口，
 * 又能真的换出新歌。
 */
const fullListCache = new Map<string, { at: number; songs: Song[] }>();
const FULL_LIST_TTL = 30 * 60 * 1000;

/** 取整榜（尽量多），失败时退回 limit 条 */
async function fetchFullList(
  source: PlatformKey,
  id: string,
  force: boolean,
): Promise<Song[]> {
  const cacheKey = `${source}|${id}`;
  const hit = fullListCache.get(cacheKey);
  if (!force && hit && Date.now() - hit.at < FULL_LIST_TTL && hit.songs.length > 0) {
    return hit.songs;
  }
  const songs = await fetchPlaylist(source, id, 200, force);
  if (songs.length > 0) {
    fullListCache.set(cacheKey, { at: Date.now(), songs });
  }
  return songs;
}

/**
 * 从榜单里取一段「这一轮要显示的歌」。
 *
 * offset 每次刷新递增，于是同一份榜单能轮着显示不同的歌；
 * 取到末尾就绕回开头，保证永远有内容。
 */
export async function fetchPlaylistSlice(
  source: PlatformKey,
  id: string,
  limit: number,
  offset: number,
  force = false,
): Promise<Song[]> {
  const all = await fetchFullList(source, id, force);
  if (all.length === 0) return [];
  if (all.length <= limit) return all.slice(0, limit);
  const start = ((offset % all.length) + all.length) % all.length;
  const out: Song[] = [];
  for (let i = 0; i < limit; i += 1) {
    const song = all[(start + i) % all.length];
    if (song) out.push(song);
  }
  return out;
}

/** 清掉整榜缓存（设置页重置 / 手动刷新全部时用） */
export function clearPlaylistCache(): void {
  playlistCache.clear();
  fullListCache.clear();
}

interface PlaylistCacheEntry {
  at: number;
  songs: Song[];
}

const playlistCache = new Map<string, PlaylistCacheEntry>();

/**
 * 拉取歌单 / 榜单曲目。
 * 网易云榜单 id 在 Meting 里与歌单 id 通用，首页直接用它们做「排行榜」。
 *
 * force = true 表示「用户主动刷新」：跳过内存缓存、跳过全局排队，
 * 保证每次刷新都真的去问一次接口，而不是把上次的结果原样再显示一遍。
 */
export async function fetchPlaylist(
  source: PlatformKey,
  id: string,
  limit = 30,
  force = false,
): Promise<Song[]> {
  const settings = getSettings();
  if (settings.useDemoData) return demoSongs(source).slice(0, limit);

  const cacheKey = `${source}|${id}|${limit}`;
  const hit = playlistCache.get(cacheKey);
  if (!force && hit && Date.now() - hit.at < PLAYLIST_TTL) return hit.songs;

  const server = getPlatform(source).server;
  const templates = templateOrder(settings.apiTemplate, server, 'search');
  let songs: Song[] = [];
  let lastError: unknown = null;

  for (let i = 0; i < templates.length; i += 1) {
    const template = templates[i];
    if (!template) continue;
    try {
      const url = buildUrl(template, {
        server,
        type: 'playlist',
        id,
        quality: settings.quality,
      });
      const raw = parsePayload(
        await request<unknown>({ url, timeout: 15000, immediate: force }),
      );
      if (typeof raw === 'string') {
        console.warn('[meting] 歌单实例返回文本', template, raw.slice(0, 40));
        continue;
      }
      songs = unwrapList(raw)
        .map((item) => normalizeSong(item, source))
        .filter((item): item is Song => item !== null)
        .slice(0, limit);
      if (songs.length > 0) break;
    } catch (error) {
      lastError = error;
      // 被限流时先歇一下再问下一家，避免「越限流越猛打」
      if (isThrottleError(error)) await sleep(THROTTLE_BACKOFF[0]);
    }
  }

  if (songs.length === 0 && lastError) {
    throw lastError instanceof Error ? lastError : new RequestError('歌单加载失败', 0);
  }
  if (songs.length > 0) {
    playlistCache.set(cacheKey, { at: Date.now(), songs });
  }
  return songs;
}

/** 一首歌的「同一首歌」指纹：歌名 + 歌手，忽略大小写与空白 */
function songSignature(song: Song): string {
  return `${song.name}|${song.artist}`.toLowerCase().replace(/\s+/g, '');
}

/**
 * 多音源搜索：全部音源时并发查询几家，按「歌名 + 歌手」去重后轮询合并，
 * 让结果里各家平台交替出现，而不是一家霸屏。
 *
 * 翻页去重（0.6.0 修复）：
 * 公共 Meting 实例对 page 参数支持很差，很多实例翻页时返回的还是第一页内容，
 * 于是「加载更多」出来的和上面一模一样。这里做两件事：
 *   1. exclude 传入上一页已经显示过的歌曲指纹，跨页去重；
 *   2. 如果这一页去重后一首新的都没有，说明实例没真正翻页，
 *      就换用「关键词 + 页码偏移」的方式再试一次，尽量拿到新内容。
 */
export async function searchAcrossSources(
  keyword: string,
  sources: readonly PlatformKey[],
  page = 1,
  force = false,
  exclude?: readonly string[],
): Promise<Song[]> {
  const text = keyword.trim();
  if (!text || sources.length === 0) return [];
  const first = sources[0];
  if (!first) return [];

  const seen = new Set<string>(exclude ?? []);

  const merge = (lists: Song[][]): Song[] => {
    const merged: Song[] = [];
    const longest = lists.reduce((max, list) => Math.max(max, list.length), 0);
    for (let i = 0; i < longest; i += 1) {
      for (const list of lists) {
        const song = list[i];
        if (!song) continue;
        const signature = songSignature(song);
        if (seen.has(signature)) continue;
        seen.add(signature);
        merged.push(song);
        if (merged.length >= SEARCH_PAGE_SIZE) return merged;
      }
    }
    return merged;
  };

  const queryAll = async (targetPage: number): Promise<Song[]> => {
    let failed = 0;
    let lastError: unknown = null;
    const lists: Song[][] = [];
    // 串行而不是并发：同时问 3 家公共实例，最容易被一起限流。
    // 一家一家问，配合 request 里的全局间隔，成功率反而更高。
    for (const source of sources) {
      try {
        lists.push(
          await searchSongs({ keyword: text, source, page: targetPage, force }),
        );
      } catch (error) {
        failed += 1;
        lastError = error;
        lists.push([]);
      }
    }
    if (failed === sources.length) {
      throw lastError instanceof Error ? lastError : new RequestError('搜索失败', 0);
    }
    return merge(lists);
  };

  const result = await queryAll(page);
  if (result.length > 0 || page === 1) return result;

  // 这一页全是重复的：实例很可能没真正翻页。
  // 用「关键词 + 页码」当新关键词再搜一次，多数实例会给出不同的结果集。
  console.info('[meting] 翻页无新内容，改用关键词偏移重试', page);
  const shifted = `${text} ${page}`;
  let failed = 0;
  let lastError: unknown = null;
  const lists: Song[][] = [];
  for (const source of sources) {
    try {
      lists.push(
        await searchSongs({ keyword: shifted, source, page: 1, force: true }),
      );
    } catch (error) {
      failed += 1;
      lastError = error;
      lists.push([]);
    }
  }
  if (failed === sources.length) {
    throw lastError instanceof Error ? lastError : new RequestError('搜索失败', 0);
  }
  return merge(lists);
}

/* -------------------------------------------------------------------------- */
/* 跨音源匹配                                                                  */
/* -------------------------------------------------------------------------- */

export interface CrossSourceMatch {
  song: Song;
  /** 歌手是否完全一致（否则只是部分重合，可信度低一些） */
  exactArtist: boolean;
}

/** 两个歌手名是否指向同一个人：相等，或一方是另一方的完整片段 */
function artistMatches(a: string, b: string): { hit: boolean; exact: boolean } {
  const left = normalizeArtist(a);
  const right = normalizeArtist(b);
  if (!left || !right) return { hit: false, exact: false };
  if (left === right) return { hit: true, exact: true };
  // 「周杰伦」vs「周杰伦/杨瑞代」这类合作曲
  if (left.indexOf(right) >= 0 || right.indexOf(left) >= 0) return { hit: true, exact: false };
  return { hit: false, exact: false };
}

/**
 * 在其它音源上找「同一首歌」。
 *
 * 用途：原音源解析不出直链时，把这首歌拿到还能用的音源上
 * 找同名同歌手的版本接着播，而不是直接告诉用户「没有音源」。
 *
 * 匹配条件必须同时满足，否则宁可不换 —— 换错歌比放不出来更难受：
 *   1. 歌名归一化后完全相等（去掉 (Live)、- 版本后缀这类噪声）
 *   2. 歌手归一化后完全相等；找不到完全一致的，才退一步接受「一方包含另一方」
 *
 * 0.6.0 收紧：以前歌手「有交集」也算命中，于是「周杰伦」的歌可能匹配到
 * 「周杰伦 / 杨瑞代」的合唱版，甚至同名不同人的翻唱，用户听到的就不是那一首。
 *
 * 0.7.1 放宽（只放宽歌手，歌名仍然严格）：
 *   完全一致优先，但不再「不一致就放弃」。因为各平台歌手写法差异很大
 *   （「许嵩」/「许嵩/某某」/「许嵩 & 某某」），严格相等会让很多歌
 *   明明在别的平台有免费完整版却匹配不上，只能播原音源的 30 秒片段。
 *   歌名归一化后必须完全相等，所以不会换到别的歌上。
 *
 * 只查传入的第一个平台：跨源换源是失败后的补救，不值得为它串行打好几次接口。
 */
export async function findCrossSourceMatch(
  song: Song,
  candidates: readonly PlatformKey[],
): Promise<CrossSourceMatch | null> {
  // 0.8.0 修正：以前只查第一个平台，于是「自动找完整版」只能试一家，
  // 那家没有就放弃。现在按传入顺序挨个试，第一个有结果就返回。
  // 调用方负责控制顺序（把最可能给完整版的音源排前面），
  // 并且每次只传一个平台时行为与以前完全一致。
  for (const target of candidates) {
    if (target === song.source) continue;
    const hit = await matchOnSource(song, target);
    if (hit) return hit;
  }
  return null;
}

/** 在单个音源上找同名同歌手的版本 */
async function matchOnSource(song: Song, target: PlatformKey): Promise<CrossSourceMatch | null> {
  const title = song.name.trim();
  if (!title) return null;
  const wantedTitle = normalizeTitle(title);
  if (!wantedTitle) return null;

  // 0.7.2 修正：跨源搜索必须 force，不能吃搜索缓存。
  // 以前这里走的是普通 searchSongs，会命中 10 分钟内的搜索缓存 ——
  // 而缓存里存的正是「用户自己搜过的那一页结果」，往往只有 30 秒试听版，
  // 于是跨源匹配永远在旧结果里打转，酷狗那个免费完整版根本没被请求过。
  // 现在强制重新请求，并且「干净歌名」搜不到时再用原歌名补搜一次。
  const cleanTitle = title.replace(/[（(][^（）()]{0,30}[）)]/g, '').trim() || title;
  const keywords = cleanTitle === title ? [title] : [cleanTitle, title];

  let list: Song[] = [];
  for (const keyword of keywords) {
    try {
      const found = await searchSongs({ keyword, source: target, force: true });
      if (found.length > 0) {
        list = found;
        break;
      }
    } catch (error) {
      console.warn('[meting] 跨源搜索失败', target, keyword, error);
    }
  }
  if (list.length === 0) return null;

  // 歌手只是部分重合的候选先记下来，等完全一致的都找过再退而求其次
  let partial: CrossSourceMatch | null = null;

  for (const item of list) {
    if (normalizeTitle(item.name) !== wantedTitle) continue;
    const match = artistMatches(item.artist, song.artist);
    // 歌手完全一致最可信，直接采用
    if (match.exact) return { song: item, exactArtist: true };
    // 歌手只是部分重合（合作曲、带后缀写法）也接受，但排在完全一致之后。
    // 以前这里直接跳过，于是「天龙八部之宿敌」这类歌在酷狗上明明有免费完整版，
    // 却因为歌手名写法不同（如「许嵩」vs「许嵩/某某」）永远匹配不上，
    // 结果只能播原音源那个 30 秒片段。歌名仍然要求完全相等，不会换错歌。
    if (match.hit) {
      partial = { song: item, exactArtist: false };
      break;
    }
  }

  return partial;
}
