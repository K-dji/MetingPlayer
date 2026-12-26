import { AI_CONFIG, AUDIO_PROXY_TEMPLATE, DEFAULT_API_TEMPLATE, SEARCH_CACHE_TTL } from '../config/env';
import { isPlatformKey } from './platforms';
import { isRecord } from './request';
import type {
  HistoryEntry,
  PlatformKey,
  PlayMode,
  Quality,
  Settings,
  Song,
  ThemeMode,
} from './types';

const KEYS = {
  settings: 'mp.settings.v1',
  history: 'mp.history.v1',
  searchHistory: 'mp.searchHistory.v1',
  cache: 'mp.searchCache.v1',
  aiCache: 'mp.aiCache.v1',
  curation: 'mp.curation.v1',
} as const;

/**
 * 收藏真正的存储键（v3），由 services/favorites.ts 负责读写。
 *
 * 以前 storage.ts 自己也有一套 favorites（v1）读写函数，但界面早就改成
 * 走 services/favorites.ts 的 v3 了，于是「清空所有数据」清的是 v1 这个空键，
 * 收藏其实一条没删。这里把 v3 相关的键显式列出来，重置时一起清掉。
 */
const FAVORITES_KEYS: readonly string[] = [
  'mp.favorites.v3',
  'mp.favorites.pending.v1',
  'mp.favorites.migrated.v1',
];

const MAX_HISTORY = 30;
const MAX_SEARCH_HISTORY = 10;
const MAX_CACHE_ENTRIES = 24;
const MAX_AI_CACHE = 20;

/** 设置结构版本：2 = 默认音源改酷狗；3 = 接口地址换成还活着的实例 */
const SETTINGS_SCHEMA = 3;

/**
 * 已经确认死掉的接口域名。
 *
 * 0.4.0 之前把它们写进默认设置，老用户本地存着这些地址，
 * 不改掉的话升级后依然一次都请求不成功（这也是「为什么失败了」的主因）。
 */
const DEAD_API_HOSTS: readonly string[] = [
  'api.i-meto.com',
  'api.injahow.cn',
  'meting.qjqq.cn',
];

function isDeadApiTemplate(template: string): boolean {
  const text = template.trim().toLowerCase();
  return DEAD_API_HOSTS.some((host) => text.indexOf(host) >= 0);
}

export const DEFAULT_SETTINGS: Settings = {
  apiTemplate: DEFAULT_API_TEMPLATE,
  // 酷狗免费曲目多，作为默认首选；解析不出来时播放器会自动回落到原音源
  defaultSource: 'kugou',
  quality: '320',
  autoNext: true,
  playMode: 'loop',
  theme: 'system',
  aiEnabled: true,
  aiApiKey: AI_CONFIG.apiKey,
  useDemoData: false,
  audioProxy: AUDIO_PROXY_TEMPLATE,
  sourceVersion: SETTINGS_SCHEMA,
};

function readRaw(key: string): unknown {
  try {
    return wx.getStorageSync(key) as unknown;
  } catch (error) {
    console.warn('[storage] read failed', key, error);
    return undefined;
  }
}

function writeRaw(key: string, value: unknown): void {
  try {
    wx.setStorageSync(key, value);
  } catch (error) {
    console.warn('[storage] write failed', key, error);
  }
}

function removeRaw(key: string): void {
  try {
    wx.removeStorageSync(key);
  } catch (error) {
    console.warn('[storage] remove failed', key, error);
  }
}

function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark';
}

function isPlayMode(value: unknown): value is PlayMode {
  return (
    value === 'order' ||
    value === 'loop' ||
    value === 'single' ||
    value === 'shuffle'
  );
}

function isQuality(value: unknown): value is Quality {
  return value === '128' || value === '320' || value === '999';
}

export function isSong(value: unknown): value is Song {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.artist === 'string' &&
    isPlatformKey(value.source)
  );
}

/** 把本地缓存里的脏数据补全为合法 Song */
function coerceSong(value: unknown): Song | null {
  if (!isSong(value)) return null;
  return {
    id: value.id,
    name: value.name,
    artist: value.artist,
    album: typeof value.album === 'string' ? value.album : '',
    cover: typeof value.cover === 'string' ? value.cover : '',
    url: typeof value.url === 'string' ? value.url : '',
    lyricUrl: typeof value.lyricUrl === 'string' ? value.lyricUrl : '',
    source: value.source,
    duration: typeof value.duration === 'number' ? value.duration : 0,
  };
}

function normalizeSettings(raw: unknown): Settings {
  if (!isRecord(raw)) return { ...DEFAULT_SETTINGS };

  const legacyVersion = typeof raw.sourceVersion === 'number' ? raw.sourceVersion : 1;
  let defaultSource: PlatformKey = isPlatformKey(raw.defaultSource)
    ? raw.defaultSource
    : DEFAULT_SETTINGS.defaultSource;

  // 一次性迁移：v0.2 的默认音源是网易云，绝大多数人从没手动改过这个值。
  // 不迁移的话，「默认改为酷狗」对老用户完全不生效。
  if (legacyVersion < SETTINGS_SCHEMA && defaultSource === 'netease') {
    defaultSource = DEFAULT_SETTINGS.defaultSource;
  }

  let apiTemplate =
    typeof raw.apiTemplate === 'string' && raw.apiTemplate.indexOf('{') >= 0
      ? raw.apiTemplate
      : DEFAULT_SETTINGS.apiTemplate;

  // v3 迁移：本地还存着已经死掉的实例地址（i-meto / injahow / qjqq）时直接换成
  // 现在能用的默认地址，否则升级完照样一次请求都发不出去。
  if (isDeadApiTemplate(apiTemplate)) {
    apiTemplate = DEFAULT_SETTINGS.apiTemplate;
  }

  return {
    apiTemplate,
    defaultSource,
    quality: isQuality(raw.quality) ? raw.quality : DEFAULT_SETTINGS.quality,
    autoNext:
      typeof raw.autoNext === 'boolean' ? raw.autoNext : DEFAULT_SETTINGS.autoNext,
    playMode: isPlayMode(raw.playMode) ? raw.playMode : DEFAULT_SETTINGS.playMode,
    theme: isThemeMode(raw.theme) ? raw.theme : DEFAULT_SETTINGS.theme,
    aiEnabled:
      typeof raw.aiEnabled === 'boolean' ? raw.aiEnabled : DEFAULT_SETTINGS.aiEnabled,
    aiApiKey:
      typeof raw.aiApiKey === 'string' && raw.aiApiKey.length > 0
        ? raw.aiApiKey
        : DEFAULT_SETTINGS.aiApiKey,
    useDemoData:
      typeof raw.useDemoData === 'boolean'
        ? raw.useDemoData
        : DEFAULT_SETTINGS.useDemoData,
    audioProxy:
      typeof raw.audioProxy === 'string' && raw.audioProxy.trim().indexOf('http') === 0
        ? raw.audioProxy.trim()
        : DEFAULT_SETTINGS.audioProxy,
    sourceVersion: SETTINGS_SCHEMA,
  };
}

let settingsCache: Settings | null = null;

export function getSettings(): Settings {
  if (settingsCache) return settingsCache;
  settingsCache = normalizeSettings(readRaw(KEYS.settings));
  return settingsCache;
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const next: Settings = { ...getSettings(), ...patch };
  settingsCache = next;
  writeRaw(KEYS.settings, next);
  return next;
}

export function resetSettings(): Settings {
  settingsCache = { ...DEFAULT_SETTINGS };
  writeRaw(KEYS.settings, settingsCache);
  return settingsCache;
}

export function getHistory(): HistoryEntry[] {
  const raw = readRaw(KEYS.history);
  if (!Array.isArray(raw)) return [];
  const list: HistoryEntry[] = [];
  raw.forEach((item) => {
    if (!isRecord(item)) return;
    const song = coerceSong(item.song);
    if (!song) return;
    list.push({
      song,
      playedAt: typeof item.playedAt === 'number' ? item.playedAt : 0,
    });
  });
  return list;
}

export function pushHistory(song: Song): void {
  const rest = getHistory().filter(
    (item) => !(item.song.id === song.id && item.song.source === song.source),
  );
  const next: HistoryEntry[] = [{ song, playedAt: Date.now() }, ...rest].slice(
    0,
    MAX_HISTORY,
  );
  writeRaw(KEYS.history, next);
}

export function clearHistory(): void {
  removeRaw(KEYS.history);
}

/**
 * 收藏不在这里实现。
 *
 * 收藏的唯一真相是 services/favorites.ts 里的 mp.favorites.v3。
 * storage.ts 以前留着一套 v1 的读写函数，界面早就不用了 ——
 * 两套实现并存只会让人误以为「清空收藏」清干净了，实际一条没动。
 * 这里只保留一个清空入口，键名与 services/favorites.ts 保持一致。
 */
export function clearFavorites(): void {
  FAVORITES_KEYS.forEach(removeRaw);
}

export function getSearchHistory(): string[] {
  const raw = readRaw(KEYS.searchHistory);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string' && item.length > 0)
    .slice(0, MAX_SEARCH_HISTORY);
}

export function pushSearchHistory(keyword: string): void {
  const text = keyword.trim();
  if (!text) return;
  const rest = getSearchHistory().filter((item) => item !== text);
  writeRaw(KEYS.searchHistory, [text, ...rest].slice(0, MAX_SEARCH_HISTORY));
}

export function clearSearchHistory(): void {
  removeRaw(KEYS.searchHistory);
}

export function clearSearchCache(): void {
  removeRaw(KEYS.cache);
}

interface CacheEntry {
  key: string;
  at: number;
  songs: Song[];
}

function readCacheEntries(): CacheEntry[] {
  const raw = readRaw(KEYS.cache);
  if (!Array.isArray(raw)) return [];
  const entries: CacheEntry[] = [];
  raw.forEach((item) => {
    if (!isRecord(item) || typeof item.key !== 'string') return;
    if (!Array.isArray(item.songs)) return;
    const songs = item.songs
      .map((song) => coerceSong(song))
      .filter((song): song is Song => song !== null);
    entries.push({
      key: item.key,
      at: typeof item.at === 'number' ? item.at : 0,
      songs,
    });
  });
  return entries;
}

export function searchCacheKey(
  keyword: string,
  source: string,
  page: number,
): string {
  return `${source}|${keyword.trim().toLowerCase()}|${page}`;
}

export function readSearchCache(key: string): Song[] | null {
  const hit = readCacheEntries().find((item) => item.key === key);
  if (!hit) return null;
  if (Date.now() - hit.at > SEARCH_CACHE_TTL) return null;
  return hit.songs;
}

export function writeSearchCache(key: string, songs: Song[]): void {
  const entries = readCacheEntries().filter((item) => item.key !== key);
  entries.unshift({ key, at: Date.now(), songs });
  writeRaw(KEYS.cache, entries.slice(0, MAX_CACHE_ENTRIES));
}

export interface AiCacheEntry {
  intent: { keyword: string; source: string; reason: string; keywords?: string[] };
  at: number;
}

export function readAiCache(text: string): AiCacheEntry | null {
  const raw = readRaw(KEYS.aiCache);
  if (!isRecord(raw)) return null;
  const hit = raw[text];
  if (!isRecord(hit) || !isRecord(hit.intent)) return null;
  if (typeof hit.at !== 'number' || Date.now() - hit.at > 24 * 60 * 60 * 1000) {
    return null;
  }
  const intent = hit.intent;
  if (typeof intent.keyword !== 'string' || typeof intent.source !== 'string') {
    return null;
  }
  // 老缓存里没有 keywords 字段，读出来补成空数组，由调用方用 keyword 兜底
  const keywords = Array.isArray(intent.keywords)
    ? intent.keywords.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    intent: {
      keyword: intent.keyword,
      source: intent.source,
      reason: typeof intent.reason === 'string' ? intent.reason : '',
      keywords,
    },
    at: hit.at,
  };
}

export function writeAiCache(text: string, entry: AiCacheEntry): void {
  const raw = readRaw(KEYS.aiCache);
  const map: Record<string, unknown> = isRecord(raw) ? { ...raw } : {};
  map[text] = entry;
  const keys = Object.keys(map).slice(-MAX_AI_CACHE);
  const trimmed: Record<string, unknown> = {};
  keys.forEach((key) => {
    trimmed[key] = map[key];
  });
  writeRaw(KEYS.aiCache, trimmed);
}

/* ------------------------------ 精选歌单缓存 ------------------------------ */

/** 首页「精选歌单」是 GLM 现编的，编一次缓存起来，别每次进首页都调模型 */
export interface CurationCache {
  at: number;
  /** 这批是不是模型真的答上来了（false = 用的内置备选） */
  ai: boolean;
  /** 模型原始输出，读的时候再校验一次，避免脏数据把页面搞崩 */
  list: unknown[];
}

export function readCurationCache(): CurationCache | null {
  const raw = readRaw(KEYS.curation);
  if (!isRecord(raw)) return null;
  if (typeof raw.at !== 'number') return null;
  if (!Array.isArray(raw.list) || raw.list.length === 0) return null;
  return {
    at: raw.at,
    ai: raw.ai === true,
    list: raw.list,
  };
}

export function writeCurationCache(entry: CurationCache): void {
  writeRaw(KEYS.curation, entry);
}

export function clearCurationCache(): void {
  removeRaw(KEYS.curation);
}

export function clearAllData(): void {
  Object.values(KEYS).forEach((key) => removeRaw(key));
  settingsCache = null;
}

export function getStorageUsageKB(): number {
  try {
    return wx.getStorageInfoSync().currentSize;
  } catch (error) {
    console.warn('[storage] usage failed', error);
    return 0;
  }
}
