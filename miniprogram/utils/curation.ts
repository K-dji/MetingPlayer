/**
 * 首页「精选歌单」的编排。
 *
 * 为什么不用写死的歌单号：
 *   首页顶部三张榜单卡和「精选歌单」以前用的是同一批网易云歌单 id
 *   （热歌榜 / 新歌榜 / 飙升榜 / 原创榜），于是同一个榜单在页面上出现两遍，
 *   「精选」两个字名不副实。公共 Meting 实例只认歌单 id，随手编一个 id
 *   只会返回空数组，所以换成「让 GLM 编主题 + 用搜索取歌」：
 *   模型负责起名字、写一句话介绍、给一个能直接搜到的关键词，
 *   播放时按关键词去搜歌，搜到什么就播什么，不依赖任何固定歌单号。
 *
 * 三条兜底，保证这块永远有内容：
 *   1. 24 小时内的结果直接读缓存，不重复调模型；
 *   2. 模型没开 / 没网 / 输出不是合法 JSON → 用内置的 6 份备选；
 *   3. 关键词搜不到歌 → 逐个换音源再搜，仍然没有就提示用户换一组。
 */

import { chatText, extractJson } from './ai';
import { isRecord } from './request';
import { getSettings, readCurationCache, writeCurationCache } from './storage';
import { cardCoverStyle } from './view';

export interface CuratedPlaylist {
  /** 列表渲染用的稳定 key */
  key: string;
  name: string;
  /** 一句话介绍 */
  meta: string;
  /** 封面上的单字 */
  glyph: string;
  /** 播放时拿去搜索的关键词 */
  keyword: string;
  coverStyle: string;
  /** 是否由模型现编（false = 内置备选） */
  ai: boolean;
}

/** 允许模型挑选的配色。给固定几档，避免模型编出刺眼或不可读的颜色 */
const TONES: Record<string, readonly [string, string]> = {
  mint: ['#4a9075', '#1f5745'],
  ocean: ['#3f7d96', '#1d4050'],
  violet: ['#7d5f93', '#463257'],
  amber: ['#9a6b4a', '#5a3a24'],
  rose: ['#9c5a5a', '#5a2c2c'],
  slate: ['#4f6f9c', '#263a58'],
};

const TONE_KEYS = Object.keys(TONES);

/** 缓存多久算过期：一天换一次，首页不至于每次都长得一样，也不会白烧调用 */
const CURATION_TTL = 24 * 60 * 60 * 1000;
/** 用户主动点「换一组」时，至少隔这么久才真的再问一次模型 */
const FORCE_MIN_GAP = 30 * 1000;

/** 首页显示几张歌单卡：两列网格，4 张 = 两行，和榜单区块的高度更协调 */
const MAX_ITEMS = 4;

/**
 * 内置备选歌单。
 *
 * 关键词都写成「风格 + 场景」这种组合，比单个大词更容易搜出成组的结果；
 * 名字刻意避开榜单名，免得又和上面重复。
 */
const FALLBACK_ITEMS: readonly { name: string; meta: string; glyph: string; keyword: string; tone: string }[] = [
  { name: '深夜电台', meta: '一个人听歌的时候', glyph: '夜', keyword: '深夜 华语 慢歌', tone: 'violet' },
  { name: '通勤节拍', meta: '地铁上的鼓点', glyph: '通', keyword: '通勤 电子 节奏', tone: 'ocean' },
  { name: '华语老歌', meta: '爸妈也会跟着唱', glyph: '旧', keyword: '华语 经典 老歌', tone: 'amber' },
  { name: '书房纯音乐', meta: '专注，不被打扰', glyph: '静', keyword: '纯音乐 钢琴 学习', tone: 'mint' },
];

const SYSTEM_PROMPT = [
  '你是「Meting Player」的首页歌单编辑，负责给一个音乐小程序编排 4 个「精选歌单」。',
  '每个歌单要能被直接搜索出来，所以关键词必须具体、常见、能搜到歌。',
  '规则：',
  '1. name：中文歌单名，2~6 个汉字，有画面感，不要出现「精选」「推荐」「榜单」「必听」这类空话；',
  '2. meta：一句话介绍，不超过 12 个汉字，写场景或情绪，不要重复 name；',
  '3. glyph：封面上的单字，1 个汉字，从 name 里取最有代表性的字；',
  '4. keyword：搜索关键词，2~4 个词用空格分隔，只能写风格 / 语种 / 情绪 / 场景 / 年代，',
  '   不要写歌手名（会搜出同一歌手的全部歌，歌单就散了），也不要写英文句子；',
  '5. tone：配色，只能从 mint / ocean / violet / amber / rose / slate 里选，4 个歌单不要重复；',
  '6. 4 个歌单的主题要互相区分（例如：深夜、通勤、怀旧、专注）；',
  '7. 不要和这些榜单重名：新歌榜、热歌榜、飙升榜、原创榜；',
  '8. 只输出 JSON，不要 markdown 代码块，不要任何多余文字。',
  '输出格式：',
  '{"playlists":[{"name":"深夜电台","meta":"一个人听歌的时候","glyph":"夜","keyword":"深夜 华语 慢歌","tone":"violet"}]}',
].join('\n');

/** 取第一个汉字，避免模型给出「AI」这种两三个字符的 glyph */
function firstGlyph(text: string, fallback: string): string {
  const chars = Array.from(text.trim());
  const han = chars.find((char) => /[\u4e00-\u9fa5]/.test(char));
  return han ?? (chars[0] ?? fallback);
}

function toneStyle(tone: string, seed: string): string {
  const keys = TONE_KEYS;
  const picked = keys[hashOf(seed) % keys.length] || 'mint';
  const pair = TONES[tone] || TONES[picked] || TONES.mint;
  return cardCoverStyle(pair[0], pair[1]);
}

function hashOf(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 9973;
  return hash;
}

/** 把任意来源的条目洗成可渲染的歌单卡，字段不合格就丢掉 */
function normalizeItem(raw: unknown, index: number, ai: boolean): CuratedPlaylist | null {
  if (!isRecord(raw)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 12) : '';
  const keyword = typeof raw.keyword === 'string' ? raw.keyword.replace(/\s+/g, ' ').trim() : '';
  if (!name || !keyword) return null;

  const meta = typeof raw.meta === 'string' ? raw.meta.trim().slice(0, 16) : '';
  const glyph = typeof raw.glyph === 'string' ? raw.glyph : '';
  const tone = typeof raw.tone === 'string' ? raw.tone.trim().toLowerCase() : '';

  return {
    key: `${ai ? 'ai' : 'local'}-${index}-${name}`,
    name,
    meta: meta || 'AI 编排',
    glyph: firstGlyph(glyph || name, '♪'),
    keyword,
    coverStyle: toneStyle(tone, name),
    ai,
  };
}

/** 内置备选，同步返回，页面首屏立刻能画出来 */
export function fallbackCuration(): CuratedPlaylist[] {
  return FALLBACK_ITEMS.map((item, index) => normalizeItem(item, index, false)).filter(
    (item): item is CuratedPlaylist => item !== null,
  );
}

export interface CurationResult {
  list: CuratedPlaylist[];
  /** 这批是不是模型现编的 */
  ai: boolean;
}

/**
 * 取首页精选歌单。
 *
 * 有缓存（24 小时内）就直接用；否则问一次 GLM。任何失败都退回内置备选，
 * 页面永远拿得到 6 张卡，不会出现空白的「精选歌单」区块。
 */
export async function loadCuratedPlaylists(force = false): Promise<CurationResult> {
  const cached = readCurationCache();
  if (cached) {
    const fresh = Date.now() - cached.at < CURATION_TTL;
    // 「换一组」：缓存太新就先不打扰模型，直接给现有的，避免连点烧调用
    const tooSoon = Date.now() - cached.at < FORCE_MIN_GAP;
    if (fresh && (!force || tooSoon)) {
      const list = cached.list
        .map((item, index) => normalizeItem(item, index, cached.ai))
        .filter((item): item is CuratedPlaylist => item !== null)
        .slice(0, MAX_ITEMS);
      if (list.length > 0) return { list, ai: cached.ai };
    }
  }

  if (!getSettings().aiEnabled) return { list: fallbackCuration(), ai: false };

  try {
    const content = await chatText(
      SYSTEM_PROMPT,
      '请编排 4 个今天的精选歌单，覆盖不同场景与情绪。',
      0.8,
    );
    const parsed: unknown = JSON.parse(extractJson(content));
    const rawList = isRecord(parsed) && Array.isArray(parsed.playlists) ? parsed.playlists : [];
    const list = rawList
      .map((item, index) => normalizeItem(item, index, true))
      .filter((item): item is CuratedPlaylist => item !== null)
      .slice(0, MAX_ITEMS);
    if (list.length < 2) throw new Error('模型给的歌单太少');
    writeCurationCache({ at: Date.now(), ai: true, list: rawList.slice(0, MAX_ITEMS) });
    return { list, ai: true };
  } catch (error) {
    console.warn('[curation] 模型编排失败，改用内置歌单', error);
    // 失败也写一次缓存：30 秒内不再重复打模型，避免「点一次换一组就卡三秒」
    writeCurationCache({
      at: Date.now(),
      ai: false,
      list: FALLBACK_ITEMS.map((item) => ({ ...item })),
    });
    return { list: fallbackCuration(), ai: false };
  }
}
