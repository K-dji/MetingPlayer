/**
 * 时长实测库。
 *
 * Meting 的 search / song / playlist 三个接口返回的字段只有
 * `title / author / url / pic / lrc`，**没有任何时长字段**，四家音源都一样。
 * 所以时长只有一个可靠来源：播放器真正加载音频后拿到的 `duration`。
 *
 * 这里把每次实测到的时长按「歌名 + 歌手」归一化后落盘。
 * 同一首歌在多个音源都播过时，就能横向对比：
 *   - 几家都是 04:32 → 同一版本，换源安全
 *   - 某家 02:15       → 明显是另一版本（live / 剪辑 / 纯音乐），不能当作同一首
 *
 * 这也是跨音源换源时最后的兜底校验：换源后时长对不上，就说明换错了。
 */
import type { PlatformKey, Song } from './types';

const STORAGE_KEY = 'mp.durations.v1';
/** 最多记多少首，超了就丢弃最早写入的 */
const MAX_ENTRIES = 400;
/**
 * 两个音源时长差多少秒以内算同一版本。
 *
 * 0.8.0 修正：从 6 秒放宽到 12 秒。
 * 原因：时长库里的「基准」常常来自网易云（搜索源），而网易云返回的时长
 * 是它自己转码后的版本，和酷狗 / QQ 的原版经常差 5~10 秒（前奏静音、
 * 结尾淡出、转码裁切都会造成差异）。按 6 秒判断，同一首歌会被误判成
 * 「不是同一版本」，于是播放页反复提示「差 N 秒，可能不是同一版本」，
 * 用户以为换源换错了。
 *
 * 12 秒以内一律视为同一版本；超过 12 秒才提示，而且提示语改成
 * 「版本可能不同」这种温和说法，不再报具体秒数吓人。
 */
export const SAME_VERSION_TOLERANCE = 12;

/**
 * 超过这个差值才认为「真的不是同一版本」。
 *
 * 12~30 秒之间属于「可能是剪辑 / 加速版」，只做温和提示；
 * 超过 30 秒基本就是另一首歌的另一个版本（live、纯音乐、串烧），
 * 这时才值得明确提醒用户。
 */
export const VERSION_WARN_TOLERANCE = 30;
/**
 * 低于这个秒数一律视为「片段」而不是整首歌。
 *
 * 很多音源对无版权 / 需付费的歌只返回一段 30 秒试听，量出来就是 30 秒。
 * 这种时长既不能记进时长库（会把整首歌显示成 30 秒），
 * 也不能参与「谁最长」的比较（否则完整版反而被它比下去）。
 */
export const MIN_FULL_DURATION = 45;

/**
 * 低于这个秒数就提示用户「可能不是完整版」。
 *
 * 和 MIN_FULL_DURATION 分开是有意的：
 *   - MIN_FULL_DURATION（45 秒）是「记账门槛」，低于它的时长一律不写进时长库；
 *   - SHORT_MUSIC_HINT（40 秒）是「提示门槛」，只要量到的时长不到 40 秒，
 *     就说明这多半是一段试听 / 剪辑片段，界面上要提醒用户手动换源试试。
 * 提示门槛比记账门槛低一点，是为了让 40~45 秒这种「刚好卡在边界」的片段
 * 也能被提示到，而不是悄悄当成正常歌曲。
 */
export const SHORT_MUSIC_HINT = 40;

/**
 * 片段提示文案：用户要求的原话。
 *
 * 播放页的提示条（player.wxml 的 short-bar）直接写这句，
 * 这里保留一份给需要 toast / 日志的地方复用，避免各处写法不一致。
 */
export const SHORT_MUSIC_TIP = '该音乐可能不是完整版，建议手动尝试切换';

type DurationMap = Partial<Record<PlatformKey, number>>;
type DurationStore = Record<string, DurationMap>;

/**
 * 归一化歌曲标识：去掉版本括注与多余符号。
 *
 * 「晴天 (Live)」和「晴天」要能对上，否则同一首歌在不同音源会被当成两首，
 * 时长对比永远没有基准、跨源匹配也永远失败。
 *
 * 只处理括号，不碰「 - 」：`Love-Story`、`A-B-C` 这类歌名里的连字符是名字的一部分，
 * 按「 - 后缀」截断会把它们毁掉，得不偿失。
 */
export function normalizeTitle(name: string): string {
  return String(name || '')
    .replace(/[（(][^（）()]{0,30}[）)]/g, '')
    .replace(/[\s·•・,，。.!！?？'"“”‘’()（）[\]【】]/g, '')
    .toLowerCase()
    .trim();
}

/** 归一化歌手：取第一个歌手名，避免「A / B」和「A」对不上 */
export function normalizeArtist(artist: string): string {
  const first = String(artist || '')
    .split(/\s*[/、,&]\s*/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)[0];
  return (first ?? '').replace(/[\s·•・,，。.!！?？'"“”‘’()（）]/g, '').toLowerCase();
}

/** 时长库的键：歌名 + 歌手，任一为空时退化为只剩歌名 */
export function songDurationKey(name: string, artist: string): string {
  const title = normalizeTitle(name);
  const singer = normalizeArtist(artist);
  if (!title) return '';
  return singer ? `${title}|${singer}` : title;
}

function readStore(): DurationStore {
  try {
    const raw = wx.getStorageSync(STORAGE_KEY) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as DurationStore;
    }
  } catch (error) {
    console.warn('[duration] 读取失败', error);
  }
  return {};
}

function writeStore(store: DurationStore): void {
  try {
    const keys = Object.keys(store);
    if (keys.length > MAX_ENTRIES) {
      // 依赖对象键的插入顺序，丢掉最早的一批
      const trimmed: DurationStore = {};
      keys.slice(keys.length - MAX_ENTRIES).forEach((key) => {
        const value = store[key];
        if (value) trimmed[key] = value;
      });
      wx.setStorageSync(STORAGE_KEY, trimmed);
      return;
    }
    wx.setStorageSync(STORAGE_KEY, store);
  } catch (error) {
    console.warn('[duration] 写入失败', error);
  }
}

/**
 * 记录一次实测时长。
 *
 * 只在时长明显不合理时丢弃（< 20 秒通常是广告或加载失败，
 * > 30 分钟基本是整张专辑或被当成播客），其余都按音源分别存。
 *
 * 0.7.0 修正：同一音源**只保留最长的那次**。
 * 以前是「后测到的覆盖先测到的」，于是「我不难过」这种歌会出问题：
 * 某个音源先返回一段 30 秒的片段（试听 / 剪辑版），记成 30 秒；
 * 之后在酷狗上量到完整的 4 分多钟，却因为「同一音源」被覆盖规则
 * 或者「差值 ≤ 1 秒才跳过」的判断弄丢，列表里就一直显示 30 秒。
 * 现在只要新测到的更长就更新，短的一律不覆盖 —— 长的那次才是整首歌。
 */
export function recordDuration(song: Song, seconds: number): boolean {
  if (!Number.isFinite(seconds) || seconds < 20 || seconds > 1800) return false;
  // 片段时长（试听 / 剪辑版）一律不记：它会把整首歌的时长带偏，
  // 让列表显示成 30 秒，也让「谁最长」的比较失去意义。
  if (seconds < MIN_FULL_DURATION) return false;
  const key = songDurationKey(song.name, song.artist);
  if (!key) return false;

  const store = readStore();
  const entry = store[key] ?? {};
  const rounded = Math.round(seconds);
  const previous = entry[song.source];

  // 已经记过更长的时长：说明那次才是完整版本，短的不覆盖
  if (typeof previous === 'number' && previous >= rounded) return false;

  entry[song.source] = rounded;
  store[key] = entry;
  writeStore(store);
  return true;
}

/** 取这首歌已记录的各音源时长 */
export function getRecordedDurations(song: Song): DurationMap {
  const key = songDurationKey(song.name, song.artist);
  if (!key) return {};
  const store = readStore();
  return { ...(store[key] ?? {}) };
}

/**
 * 这首歌最可信的已知时长。
 *
 * 优先级：自己音源实测 > 任意音源实测 > 接口给的（通常为 0）。
 * 列表里没有接口时长时用它回填，用户就不至于看到一排「--:--」。
 *
 * 0.7.0 修正：多个音源都有记录时取**最长**的那个，而不是平均值。
 * 平均值会把「30 秒片段 + 4 分半完整版」算成 2 分半，列表里显示一个
 * 谁都不对的时长；取最长则一定是整首歌的长度，也符合「选最完整版本」的思路。
 */
export function bestKnownDuration(song: Song): number {
  const map = getRecordedDurations(song);
  const own = map[song.source];
  const values = Object.values(map).filter(
    (item): item is number => typeof item === 'number' && item > 0,
  );
  const longest = values.length > 0 ? Math.round(Math.max(...values)) : 0;

  // 接口给的时长优先，但「明显是片段」的除外：
  // 有些音源对无版权的歌只返回 30 秒试听，接口就把 30 秒当成了整首歌时长。
  // 这时如果实测到过更长的完整版，就以实测为准，否则列表会一直显示 30 秒。
  if (song.duration > 0) {
    if (song.duration >= MIN_FULL_DURATION) return song.duration;
    if (longest > song.duration) return longest;
    return song.duration;
  }
  if (typeof own === 'number' && own > 0) return own;
  return longest;
}

export interface DurationComparison {
  /** 是否有其它音源的记录可比 */
  comparable: boolean;
  /** 与当前音源时长最接近的其它音源 */
  otherSource: PlatformKey | null;
  otherDuration: number;
  /** 差值（秒，绝对值） */
  diff: number;
  /** 是否判定为同一版本 */
  sameVersion: boolean;
  /**
   * 差异等级：
   *   - 'same'  差值在容差内，就是同一版本，什么都不用说
   *   - 'minor' 差值 12~30 秒，多半是转码 / 剪辑差异，只做温和提示
   *   - 'major' 差值超过 30 秒，基本是另一个版本，值得明确提醒
   */
  level: 'same' | 'minor' | 'major';
}

/**
 * 把「刚测到的时长」和「其它音源的历史时长」比一比。
 *
 * 用于换源之后的自检：如果换到的音源时长和原来的差了十几秒，
 * 那多半不是同一版本，应该提示用户而不是闷头往下播。
 *
 * 0.8.0 修正：不再只给一个「是 / 不是同一版本」的布尔值。
 * 因为网易云（搜索源）和酷狗这类音源的时长天然会差几秒，
 * 一刀切地判「不是同一版本」会让用户以为换源失败。
 * 现在分成 same / minor / major 三档，只有 major 才值得明确提醒。
 */
export function compareWithRecorded(song: Song, seconds: number): DurationComparison {
  const map = getRecordedDurations(song);
  let best: { source: PlatformKey; duration: number; diff: number } | null = null;

  // 用 for...of 而不是 forEach：闭包里赋值会让 TS 把 best 收窄成 never
  for (const source of Object.keys(map) as PlatformKey[]) {
    if (source === song.source) continue;
    const duration = map[source];
    if (typeof duration !== 'number' || duration <= 0) continue;
    const diff = Math.abs(duration - seconds);
    if (best === null || diff < best.diff) best = { source, duration, diff };
  }

  if (!best) {
    return {
      comparable: false,
      otherSource: null,
      otherDuration: 0,
      diff: 0,
      sameVersion: true,
      level: 'same',
    };
  }

  const level: DurationComparison['level'] =
    best.diff <= SAME_VERSION_TOLERANCE
      ? 'same'
      : best.diff <= VERSION_WARN_TOLERANCE
        ? 'minor'
        : 'major';

  return {
    comparable: true,
    otherSource: best.source,
    otherDuration: best.duration,
    diff: best.diff,
    sameVersion: level === 'same',
    level,
  };
}

/** 清空时长库（设置页「重置」时用） */
export function clearDurations(): void {
  try {
    wx.removeStorageSync(STORAGE_KEY);
  } catch (error) {
    console.warn('[duration] 清理失败', error);
  }
}

/**
 * 清掉某首歌的时长记录（重新探测前调用）。
 *
 * 为什么需要它：时长库以前可能已经存了「30 秒」这种片段时长，
 * 而 recordDuration 现在只保留更长的值 —— 旧记录比新测到的短时会被更新，
 * 但如果旧记录恰好更长（比如误测成整张专辑），就会一直压着正确值。
 * 重新探测前先清掉这首歌的记录，保证这次量到的就是准的。
 */
export function clearSongDuration(song: Song): void {
  const key = songDurationKey(song.name, song.artist);
  if (!key) return;
  const store = readStore();
  if (!store[key]) return;
  delete store[key];
  writeStore(store);
}
