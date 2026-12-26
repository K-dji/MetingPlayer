/**
 * 预热探测：搜索出结果后，后台悄悄把每首歌在多个平台上的版本都试一遍，
 * 量出真实时长，挑出「最长的那一版」（通常是最完整、没有被剪辑的版本），
 * 把它标记为「准备完毕」。用户点歌时直接播这一版，一点就响。
 *
 * 为什么必须真加载？
 *   Meting 的 search / song / playlist 接口只返回 title / author / url / pic / lrc，
 *   没有任何时长字段。所以时长只有一个可靠来源：真正加载音频后拿到的 duration。
 *   这也是「真加载检测」方案（用户选 A）的由来。
 *
 * 怎么做到「不打扰用户」？
 *   用一个独立的、静音的 InnerAudioContext 在后台加载，不播放出声。
 *   一次只探测一首（串行队列），探测完再下一首，避免抢当前播放的网络。
 *   用户点了哪首，那首就插队优先探测。
 */
import { applyAudioProxy, findCrossSourceMatch, resolveCandidates, type UrlCandidate } from './meting';
import { getSettings } from './storage';
import { MIN_FULL_DURATION, clearSongDuration, recordDuration } from './duration';
import { PLATFORMS } from './platforms';
import type { AudioContextCompat, PlatformKey, Song } from './types';

/** 单个候选最多等多久没量出时长就放弃（毫秒） */
const PROBE_TIMEOUT = 8000;
/**
 * 探测时最多试几个候选，避免一首歌拖太久。
 *
 * 0.7.2 从 4 提到 6：候选里前几条常常是「签名指针 / 同源流 / 带 auth 重解析」，
 * 它们指向的其实是同一个 30 秒试听文件，量出来全是片段被丢弃；
 * 真正的完整版往往排在后面的备用实例上。只试 4 条时经常还没轮到就放弃了，
 * 于是「酷狗明明有完整版却始终没被选到」。
 */
const MAX_PROBE_CANDIDATES = 6;

/** 一首歌探测出来的结果 */
export interface PrewarmResult {
  /** 这首歌的键（歌名 + 歌手归一化） */
  key: string;
  /** 探测到的最长版本 */
  best: {
    source: PlatformKey;
    url: string;
    via: string;
    duration: number;
  } | null;
  /** 各平台量到的时长，用于界面展示与对比 */
  durations: Partial<Record<PlatformKey, number>>;
  /** 是否已经探测完毕（false 表示还在排队 / 进行中） */
  ready: boolean;
}

/** 探测结果缓存：key -> 结果 */
const results = new Map<string, PrewarmResult>();
/** 正在探测中的任务：key -> Promise，避免同一首重复探测 */
const running = new Map<string, Promise<void>>();
/** 等待探测的队列（存歌曲，先进先出） */
const queue: Song[] = [];
/** 队列里已排队的键，避免重复入队 */
const queued = new Set<string>();
/** 当前是否有一个探测在跑 */
let probing = false;
/**
 * 播放器要求「先别探测」。
 *
 * 探测是真的把音频拉下来静音播一下：起播 / 缓冲期间它会和 BGM 抢带宽
 * 与音频会话，表现就是「点了歌要等很久」「明明在播还一直转圈」。
 * 播放器在 loading 或切后台时会把它置为 true，空闲了再恢复。
 */
let paused = false;
/** 探测结果更新的监听者（页面用它刷新列表里的时长） */
const listeners = new Set<() => void>();

/**
 * 订阅「探测结果有更新」。
 *
 * 为什么需要它：列表是先渲染、后探测的，探测完如果不通知页面，
 * 用户看到的还是接口给的旧时长（比如 30 秒试听），
 * 只有重新搜索才会变 —— 这正是「判断失效」看起来像没生效的原因。
 */
export function onPrewarmUpdate(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch (error) {
      console.warn('[prewarm] 通知更新失败', error);
    }
  });
}

/** 歌曲的稳定键：歌名 + 歌手归一化，跨音源也能对上同一首歌 */
function keyOf(song: Song): string {
  const title = String(song.name || '')
    .replace(/[（(][^（）()]{0,30}[）)]/g, '')
    .replace(/[\s·•・,，。.!！?？'"“”‘’()（）[\]【】]/g, '')
    .toLowerCase()
    .trim();
  const singer = String(song.artist || '')
    .split(/\s*[/、,&]\s*/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)[0] ?? '';
  const artist = singer.replace(/[\s·•・,，。.!！?？'"“”‘’()（）]/g, '').toLowerCase();
  if (!title) return '';
  return artist ? `${title}|${artist}` : title;
}

/** 取一首歌已探测好的结果（没有则返回 null） */
export function getPrewarmResult(song: Song): PrewarmResult | null {
  const key = keyOf(song);
  if (!key) return null;
  return results.get(key) ?? null;
}

/** 这首歌是否已经「准备完毕」（探测完成且找到了可用版本） */
export function isPrewarmed(song: Song): boolean {
  const hit = getPrewarmResult(song);
  return !!hit && hit.ready && !!hit.best;
}

/**
 * 用隐藏的音频对象量一个候选的真实时长。
 *
 * 不播放出声：只赋 src 让它加载，拿到 duration 就立刻销毁。
 * 超时或出错都返回 0，交给上层换下一个候选。
 *
 * 返回 0 的三种情况：加载失败、超时、量到的时长不足 MIN_FULL_DURATION
 * （30 秒试听片段）。片段一律当「没量到」，否则它会把整首歌的时长带偏。
 */
function probeCandidate(candidate: UrlCandidate): Promise<number> {
  return new Promise<number>((resolve) => {
    let settled = false;
    let audio: WechatMiniprogram.InnerAudioContext | null = null;

    const finish = (value: number): void => {
      if (settled) return;
      settled = true;
      try {
        if (audio) {
          audio.stop();
          audio.destroy();
        }
      } catch (error) {
        console.warn('[prewarm] 销毁探测音频失败', error);
      }
      audio = null;
      resolve(value);
    };

    const timer = setTimeout(() => finish(0), PROBE_TIMEOUT);

    const done = (value: number): void => {
      clearTimeout(timer);
      finish(value);
    };

    /** 只接受「整首歌」级别的时长，片段直接判为无效 */
    const accept = (seconds: number): boolean => {
      if (!Number.isFinite(seconds)) return false;
      if (seconds < MIN_FULL_DURATION) {
        console.info('[prewarm] 量到片段时长，忽略', candidate.via, seconds);
        return false;
      }
      return true;
    };

    try {
      audio = wx.createInnerAudioContext({ useWebAudioImplement: false });
      // 静音 + 不打断当前播放：探测只是「量一下」，不该发出声音
      audio.volume = 0;
      audio.obeyMuteSwitch = false;
      // mixWithOther 在新版 typings 里没声明，运行时却有，用宽松类型访问
      const compat = audio as WechatMiniprogram.InnerAudioContext & AudioContextCompat;
      if (typeof compat.mixWithOther === 'boolean') compat.mixWithOther = true;

      // 关键：微信的 InnerAudioContext 在「只赋 src 不播放」时，
      // duration 经常一直是 0，onTimeUpdate 也永远不会触发
      // （它只在真正播放时才回调）。以前探测只赋 src 不 play，
      // 于是量不到时长、超时返回 0，跨平台比对全部落空 ——
      // 这就是「明明酷狗有 4 分多钟的完整版，却始终没被选到」的根因。
      // 现在改成：静音状态下真的 play() 一下，让音频开始加载，
      // duration 才会被填上；量到就立刻 stop + destroy，用户听不到声音。
      const readDuration = (): number => (audio ? audio.duration : 0);

      const tryAccept = (): void => {
        const seconds = readDuration();
        if (accept(seconds)) done(seconds);
      };

      audio.onCanplay(tryAccept);
      audio.onTimeUpdate(tryAccept);
      // 有些机型只在元数据加载完 / 时长变化时才给出 duration。
      // 这两个回调在部分基础库上不存在，必须先判存在再挂，否则直接抛 TypeError，
      // 整个探测会当场失败（以前就是这样，探测永远返回 0）。
      if (typeof compat.onLoadedMetadata === 'function') {
        compat.onLoadedMetadata(tryAccept);
      }
      if (typeof compat.onDurationChange === 'function') {
        compat.onDurationChange(tryAccept);
      }
      audio.onError(() => done(0));

      const raw = candidate.url;
      if (!raw) {
        // 延迟型候选（iTunes 试听）需要先换一次请求，这里直接放弃，
        // 因为试听只有 30 秒，量出来也不是整首歌的时长。
        done(0);
        return;
      }
      audio.src = applyAudioProxy(getSettings().audioProxy, raw);
      // 静音播放：只为触发加载、拿到 duration，不会发出声音
      audio.play();
    } catch (error) {
      console.warn('[prewarm] 创建探测音频失败', error);
      done(0);
    }
  });
}

/**
 * 量一个「歌曲版本」的时长：解析它的候选地址，逐个真加载量时长，取最长的。
 *
 * 返回量到的最长时长与对应地址；量不到返回 null。
 *
 * 0.7.2 修正：时长记在**这个版本自己的音源**名下（song.source），
 * 而不是调用方传进来的原歌曲音源。以前跨源探测时把酷狗量到的 4 分多钟
 * 记到了原音源（比如网易云）名下，于是：
 *   1. 时长库里根本没有「酷狗」这一条，界面永远显示不出「酷狗 04:xx」；
 *   2. 原音源那条记录被写成了 4 分多钟，可它实际只有 30 秒试听，
 *      下次再比对时基准全错，跨源匹配也就跟着失效。
 * 现在每个版本各记各的，谁量到多少就记在谁名下。
 */
async function measureVersion(
  song: Song,
): Promise<{ source: PlatformKey; url: string; via: string; duration: number } | null> {
  let best: { source: PlatformKey; url: string; via: string; duration: number } | null = null;
  try {
    const candidates = await resolveCandidates(song);
    const limited = candidates.slice(0, MAX_PROBE_CANDIDATES);
    for (const candidate of limited) {
      // 播放器叫停了（正在起播 / 已切后台）：立刻收手，把网络和音频会话还回去。
      // 不检查的话，最坏要等这一个候选 8 秒超时才停，那几秒正好卡在起播上。
      if (paused) return best;
      const seconds = await probeCandidate(candidate);
      if (seconds <= 0) continue;
      // 记进时长库：列表里就能显示时长，跨源对比也有基准。
      // 记在 song.source 名下 —— 跨源探测时 song 已经是「那个平台的版本」，
      // 所以酷狗量到的 4 分多钟会记成「酷狗 04:xx」，界面才显示得出来。
      recordDuration(song, seconds);
      if (!best || seconds > best.duration) {
        best = {
          source: song.source,
          url: candidate.url,
          via: candidate.via,
          duration: Math.round(seconds),
        };
      }
    }
  } catch (error) {
    console.warn('[prewarm] 量版本失败', song.name, song.source, error);
  }
  return best;
}

/**
 * 探测一首歌：把它在各平台的版本都量一遍，挑出最长的那版。
 *
 * 先量它自己音源的版本，再跨到其它平台找同名同歌手的版本量一遍，
 * 全部比完取时长最长的 —— 那通常就是最完整、没有被剪辑的版本。
 * 结果写进缓存，标记为「准备完毕」。
 *
 * 0.7.0 修正（「我不难过」显示 30 秒的问题）：
 *   1. 探测前先清掉这首歌的旧时长记录，避免以前误记的 30 秒一直压着正确值；
 *   2. 片段时长（< 45 秒）在 probeCandidate 里就被丢弃，不参与比较；
 *   3. 跨平台比对不再只取前 3 个平台，而是把所有平台都试一遍 ——
 *      用户举的例子正是「网易云只有 30 秒、酷狗有 4 分多钟」，
 *      如果酷狗恰好排在比对范围之外，就永远发现不了那个完整版本。
 */
async function probeSong(song: Song): Promise<PrewarmResult | null> {
  const key = keyOf(song);
  const durations: Partial<Record<PlatformKey, number>> = {};
  // 用显式类型标注，避免闭包里赋值被 TS 收窄成 never
  let best: { source: PlatformKey; url: string; via: string; duration: number } | null = null;

  // 旧记录可能是片段时长，先清掉，保证这次量到的就是准的
  clearSongDuration(song);

  const consider = (
    hit: { source: PlatformKey; url: string; via: string; duration: number } | null,
  ): void => {
    if (!hit) return;
    durations[hit.source] = Math.max(durations[hit.source] ?? 0, hit.duration);
    if (best === null || hit.duration > best.duration) best = hit;
  };

  // 1. 自己音源的版本
  consider(await measureVersion(song));
  // 中途被播放打断：这次结果不完整，不入缓存，放回队列等空闲再量
  if (paused) return null;

  // 2. 其它平台的同名同歌手版本：全部试一遍，才能找到那个「完整版」
  const others = PLATFORMS.map((item) => item.key).filter((item) => item !== song.source);
  for (const target of others) {
    if (paused) return null;
    try {
      const matched = await findCrossSourceMatch(song, [target]);
      if (paused) return null;
      if (!matched) continue;
      // 歌名 / 歌手仍用原歌曲的，只借它的音源与 id 去解析地址。
      // 注意 duration 必须用 matched.song 自己的：原歌曲的 duration 是
      // 原音源接口给的（常常是 30 秒试听），带过去会让这个版本被误判成片段。
      const version: Song = {
        ...matched.song,
        name: song.name,
        artist: song.artist || matched.song.artist,
        album: song.album || matched.song.album,
        cover: song.cover || matched.song.cover,
      };
      consider(await measureVersion(version));
    } catch (error) {
      console.warn('[prewarm] 跨平台探测失败', target, error);
    }
  }
  if (paused) return null;

  const result: PrewarmResult = { key, best, durations, ready: true };
  results.set(key, result);
  // 探测完了：通知页面把列表里的时长刷新成实测值
  notify();
  return result;
}

/** 从队列里取下一首开始探测，一次只跑一首 */
function pump(): void {
  if (probing) return;
  // 播放器正在起播 / 缓冲 / 在后台：先别探测，等它放开
  if (paused) return;
  const song = queue.shift();
  if (!song) return;
  const key = keyOf(song);
  queued.delete(key);
  if (!key) {
    pump();
    return;
  }
  // 已经探测过就不重复
  if (results.has(key)) {
    pump();
    return;
  }
  probing = true;
  const task = probeSong(song)
    .then((result) => {
      // 被打断（返回 null）：放回队首，等空闲时接着量
      if (!result) {
        queued.add(key);
        queue.unshift(song);
      }
    })
    .finally(() => {
      probing = false;
      running.delete(key);
      // 继续下一首：队列里可能已经有新一批任务（resetPrewarm 后重新入队），
      // 所以这里始终尝试 pump，由 pump 自己判断队列是否为空。
      pump();
    });
  running.set(key, task);
}

/**
 * 把一批歌加入预热队列（搜索出结果后调用）。
 *
 * 只排队、不阻塞：真正的探测在后台串行进行，用户点歌时若还没探测完，
 * 会走正常解析流程，不会卡住。
 */
export function prewarmList(songs: readonly Song[], limit = 5): void {
  const list = songs.slice(0, Math.max(0, limit));
  list.forEach((song) => {
    const key = keyOf(song);
    if (!key) return;
    if (results.has(key) || queued.has(key) || running.has(key)) return;
    queued.add(key);
    queue.push(song);
  });
  pump();
}

/**
 * 用户点了某首歌：把它插到队首优先探测。
 *
 * 这样「用户最可能马上听的那首」会最先准备好。
 */
export function prewarmPriority(song: Song): void {
  const key = keyOf(song);
  if (!key) return;
  if (results.has(key) || running.has(key)) return;
  if (queued.has(key)) {
    // 已在队列里：挪到最前面
    const index = queue.findIndex((item) => keyOf(item) === key);
    if (index > 0) {
      const [item] = queue.splice(index, 1);
      if (item) queue.unshift(item);
    }
    return;
  }
  queued.add(key);
  queue.unshift(song);
  pump();
}

/**
 * 暂停 / 恢复时长探测。
 *
 * 播放器在「正在起播 / 缓冲」或「切到后台」时暂停它：
 * 探测本身要把音频整段拉下来静音播一下，和 BGM 抢带宽与音频会话，
 * 正是「点了歌等很久」「明明在播还转圈」的帮凶。
 * 恢复时接着上次没量完的那首继续（被中断的会放回队首）。
 */
export function setProbePaused(value: boolean): void {
  if (paused === value) return;
  paused = value;
  if (!paused) pump();
}

/**
 * 清空预热队列（切换页面 / 重新搜索时调用）。
 *
 * 只清「还没探测的排队任务」，保留已经探测好的结果 ——
 * 结果缓存是「准备完毕」的凭据，清掉就等于白探测了。
 */
export function resetPrewarm(): void {
  queue.length = 0;
  queued.clear();
}

/** 彻底清空（含结果缓存），设置页「重置」时用 */
export function clearPrewarm(): void {
  resetPrewarm();
  results.clear();
  running.clear();
  notify();
}
