import {
  MIN_FULL_DURATION,
  SHORT_MUSIC_HINT,
  bestKnownDuration,
  compareWithRecorded,
  recordDuration,
} from '../utils/duration';
import { checkConnectivity as runConnectivityCheck } from '../utils/diagnose';
import { formatDuration } from '../utils/format';
import {
  applyAudioProxy,
  findCrossSourceMatch,
  invalidateCandidates,
  peekCandidates,
  peekCandidatesLoose,
  preloadCandidates,
  preloadList,
  resolveCandidates,
  type UrlCandidate,
} from '../utils/meting';
import { getPlatform, PLATFORMS } from '../utils/platforms';
import {
  getPrewarmResult,
  onPrewarmUpdate,
  prewarmList,
  prewarmPriority,
  resetPrewarm,
  setProbePaused,
} from '../utils/prewarm';
import { clearResume, saveResume } from '../utils/resume';
import { isSourceHealthy, markSourceFail, markSourceOk } from '../utils/source-health';
import { getSettings, pushHistory, saveSettings } from '../utils/storage';
import { invalidateAudio, lookupAudio, saveAudio, cachedAudioSync } from './audio-cache';
import { peekFile, preloadFile, retainPreload } from './audio-preload';
import { recordPlaybackEvent } from './playback-log';
import type { PlayMode, PlayerSnapshot, PlatformKey, Song } from '../utils/types';

type Listener = (snapshot: PlayerSnapshot) => void;

const INITIAL: PlayerSnapshot = {
  song: null,
  queue: [],
  index: -1,
  playing: false,
  loading: false,
  currentTime: 0,
  duration: 0,
  mode: 'loop',
  error: '',
  actualSource: null,
  durationNote: '',
  shortMusic: false,
  connectivity: 'idle',
  connectivityNote: '',
};

/** 加载多久没出声就自动换音源（不是换歌） */
const CANDIDATE_TIMEOUT = 5000;

/** 超时自动换音源最多试几次，防止在音源之间来回打转 */
const MAX_TIMEOUT_SWITCHES = 2;

/**
 * 列表预热的首数。
 *
 * 打开首页 / 搜索结果时，后台悄悄把排在最前面的几首解析好，
 * 用户点哪首都快。取 5 是个折中：再多会明显占用网络，
 * 而且公共 Meting 实例对并发不友好，预热太多反而拖慢正在播放的请求。
 */
const PRELOAD_LIST_SIZE = 5;

/** 当前歌开始播放后，提前备好队列里接下来几首 */
const PRELOAD_NEXT = true;

/**
 * 「下一首预热」备几首。
 *
 * 0.7.4：对齐酷狗 / QQ 音乐小程序的做法 —— 在前台就把**整个队列**的
 * 播放地址都解析好（上限 30 首）。切到后台后小程序发不出新的解析请求
 * （微信客户端会拦截），后台能连播多久完全取决于**进后台之前**备好了
 * 多少首；把存量做到整个队列，后台就能一直连播到歌单放完。
 * 预热仍是串行慢速的（每首之间歇一下，见 meting.ts 的 PRELOAD_GAP_MS），
 * 不抢当前播放的网络。
 */
const PRELOAD_NEXT_SIZE = 30;

/**
 * 前台补粮的周期（毫秒）。
 *
 * 听歌中途回到前台、或在后台待久了回来，队列里靠后的歌可能还没备好
 * （或已过期）。前台每分钟补一轮，保证内存里的候选始终「新鲜且够多」。
 */
const PRELOAD_INTERVAL = 60 * 1000;

/**
 * 提前把几首的音频文件整首下到本地（v0.7.6）。
 *
 * 取 2：一首 320k 的 MP3 约 6-10MB，下两首足够覆盖「切歌 + 再切一首」，
 * 又不会在弱网下把当前这首歌的流媒体带宽抢光。
 * BGM 对本地文件只是部分支持，所以它只是加速，失败会自动退回在线地址。
 */
const FILE_PRELOAD_AHEAD = 2;

/**
 * 把播放器的错误翻译成人话。
 *
 * 真机上最常见的不是「没网」，而是音频最终落在了没加白名单的 CDN 域名上，
 * 表现成 10002 网络错误，用户完全看不出问题在哪，所以这里单独点出来。
 */
function describeAudioError(errCode: number, errMsg: string): string {
  const text = (errMsg || '').toLowerCase();
  if (text.indexOf('domain') >= 0 || text.indexOf('not in') >= 0) {
    return '音频域名未加入 downloadFile 白名单（详见设置 - 音源诊断）';
  }
  if (errCode === 10001) return '播放器内部错误，请重试';
  if (errCode === 10002) return '音频加载失败：网络不可用或域名未加白名单';
  if (errCode === 10003) return '音频文件无法读取，链接可能已过期';
  if (errCode === 10004) return '音频格式不支持，换个音源试试';
  return '播放失败，可能受版权限制或链接已过期';
}

/**
 * 全局播放器：模块级单例，多个页面共享同一个背景音频管理器。
 * 页面通过 subscribe 拿到快照，卸载时取消订阅即可。
 *
 * 0.7.0 起底层从 InnerAudioContext 换成 BackgroundAudioManager：
 * 只有背景音频能做到「切后台 / 锁屏后继续播」，也只有它会出现在
 * 微信聊天列表顶部的悬浮音乐卡里。代价有两条，都写在对应代码处：
 *   - 没有 volume，音量只能由系统控制；
 *   - 全局只能有一个实例，所以「预热 / 探测时长」仍走 InnerAudioContext。
 *
 * 解析策略（两层）：
 *   1. 首选层：设置里的默认音源。目前公共 Meting 实例的酷狗解析是坏的，
 *      但仍然先按用户的意愿去试，能用就用，这才是「默认酷狗」该有的行为。
 *   2. 回落层：首选层拿不到直链时，回到这首歌原本的音源继续播，
 *      而不是直接弹「没有音源」。
 */
class PlayerService {
  /**
   * 背景音频管理器。
   *
   * 它是全局单例：无论调多少次 wx.getBackgroundAudioManager()，
   * 拿到的都是同一个对象。所以事件只能绑一次，见 audioBound。
   */
  private audio: WechatMiniprogram.BackgroundAudioManager | null = null;
  /** 事件是否已经绑过。单例重复绑定会让一次 onPlay 触发 N 次 */
  private audioBound = false;
  /**
   * 小程序是否在后台。
   *
   * 后台状态下不能像前台那样随便调播放器 API，切歌要用更保守的赋值顺序，
   * 而且只能吃内存里已有的候选地址（发不出新的解析请求）。
   */
  private inBackground = false;
  /**
   * 上一次「播完」处理的时间。
   *
   * onEnded、onStop 兜底、回前台补偿这三条路可能同时到达，
   * 不挡住的话一次播完会连跳两首。
   */
  private lastEndedAt = 0;
  /** 手动点「下一首 / 上一首」的时间，用于短防抖（系统媒体回调可能同时触发） */
  private lastManualSwitch = 0;
  /** 前台补粮定时器：进后台要清掉（后台发不出请求，跑了也白发） */
  private preloadTimer: ReturnType<typeof setInterval> | null = null;
  /** 本首歌已经因为「加载超时」自动换过几次音源，换歌清零 */
  private timeoutSwitches = 0;
  /**
   * 「从什么时候开始转圈」。
   *
   * 后台被挂起的解析请求可能既不 resolve 也不 reject，loading 会永远停在 true，
   * 播放器就此卡死、点哪都没反应。回前台时靠这个时间戳判断该不该重来一遍。
   */
  private loadingSince = 0;
  private state: PlayerSnapshot = { ...INITIAL };
  private listeners = new Set<Listener>();
  private token = 0;
  private seeking = false;
  /** 当前这首歌的候选地址，按优先级排好 */
  private candidates: UrlCandidate[] = [];
  private candidateIndex = 0;
  /** 用户点播的原始歌曲，首选层失败时回落到它 */
  private originSong: Song | null = null;
  /** 是否已经回落到原音源，防止来回弹 */
  private triedOrigin = false;
  /** 当前候选是哪个音源解析出来的 */
  private activeSource: PlatformKey | null = null;
  /** 当前这首歌是否已记过一次时长，避免 onTimeUpdate 反复写入 */
  private durationRecorded = false;
  /** 是否已经提示过「可能不是完整版」，避免每秒重复弹同一条提示 */
  private shortNoted = false;
  /**
   * 这首歌已经自动换过几次源。
   *
   * 0.8.0 新增：量到片段（< 40 秒）时，先自动去别的音源找完整版，
   * 最多试 2 次，避免「片段 → 换源 → 还是片段 → 再换源」无限循环。
   * 换歌时清零。
   */
  private autoUpgradeTried = 0;
  /** 音源级别的说明文字（“已用酷狗音源”之类），候选切换时不能把它冲掉 */
  private sourceNote = '';
  /** 正在放的是 30 秒试听：不能把试听时长当成整首歌的时长记下来 */
  private trialPlaying = false;
  /**
   * 当前真正喂给播放器的地址，以及它是怎么来的。
   * 出声后用它写进云端缓存，下次再听这首歌就能直接命中、跳过解析。
   */
  private playingUrl = '';
  private playingVia = '';
  /**
   * 本轮解析里**第一个**真实的音频错误。
   *
   * 自定义候选用完之后，最后那条往往是 iTunes 30 秒试听，它失败时的文案
   * （「iTunes 30 秒试听没有返回可播地址」）会把真正的原因盖掉 ——
   * 用户看到这句话根本不知道是白名单、还是这首歌全网都没源。
   * 这里留住第一条，最终提示以它为准。
   */
  private firstAudioError = '';
  /** 这首歌的地址是否来自云端缓存（命中缓存时不用再写回，省一次请求） */
  private fromCloudCache = false;
  /**
   * 用户手动指定的音源（点「换音源」选的）。
   *
   * 有值时 start() 会跳过云端缓存和原音源，直接去这个音源上找同名同歌手的版本，
   * 这样「换音源」才是真的换，而不是又回到同一个坏地址。
   * 切到别的歌时清空，不影响下一首的正常解析。
   */
  private forcedSource: PlatformKey | null = null;
  /**
   * 手动换源的「待确认」信息。
   *
   * 以前点一下换源就立刻弹「已换到 XX」，但解析是异步的，失败还会回退到原音源 ——
   * 用户看到的就是「说了已经切换，却根本没换」。
   * 现在改成：点下去先转圈、原音继续播（src 还没动），等真正出声（onPlay）
   * 才提示成功；换不到则明确提示并继续用原来的，绝不提前报喜。
   */
  private pendingSwitch: { target: PlatformKey; from: PlatformKey | null; at: number } | null = null;
  /** 换源兜底闹钟：万一既没出声也没走到失败分支，别把提示留到下一次换源 */
  private switchToastTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 预加载令牌。每次真正开始播放一首歌就自增，
   * 让上一轮还没跑完的列表预热自动停下，避免和当前播放抢网络。
   */
  private preloadToken = 0;
  /**
   * 上次把播放进度写进本地的时间。
   *
   * onTimeUpdate 一秒来好几次，每次都写本地存储会明显卡顿，
   * 所以攒够几秒才写一次；真正退出时（onHide / onUnload）再强制写一次。
   */
  private lastResumeSave = 0;
  /** 起播后要跳到的秒数（「继续上次播放」用），0 表示从头播 */
  private pendingSeek = 0;
  /**
   * 起播看门狗。
   *
   * 赋了 src 不等于会出声：上一首**播完**之后，BGM 停在结束态，
   * 再赋新地址常常没反应（浮窗还挂着上一首、一点声音都没有）。
   * 这个定时器负责「赋完 src 一段时间还没播就自己救回来」，
   * 而不是干等用户回前台再点一下 —— 那正是「播完一首就停了」的观感。
   */
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  /** 这次起播是否已经「先 stop 再赋一遍」重试过，只重试一次 */
  private assignRetried = false;
  /** 这一次喂给播放器的是本地临时文件（BGM 在部分机型不认，要能退回在线地址） */
  private localPlaying = false;
  /** 本地文件已经被拒过一次：这首歌接下来不再用本地路径 */
  private skipLocalOnce = false;
  /** 上一首是自然播完的：赋新 src 前必须先 stop，把播放器从结束态唤醒 */
  private endedPending = false;
  /** 上一次进度回调的播放位置 / 时间，用来判断「音频是不是真的在走」 */
  private lastTickTime = 0;
  private lastTickAt = 0;
  /**
   * 最近一次「从暂停恢复」的时间戳。
   *
   * 恢复播放时 BGM 常会补一个 onWaiting，但音频其实就在缓冲里。
   * 这时给用户看转圈，观感就是「点了一下又卡住了」——用它压掉这一下。
   */
  private resumeAt = 0;
  /**
   * 末尾兜底定时器。
   *
   * 有的机型 / 基础库上背景音频**根本不发 onEnded**（后台尤其严重），
   * 界面就停在那儿一动不动。这里在进度快到尾巴时排一个闹钟，
   * 到点核对真实进度：确实停在结尾就自己走一遍「播完」流程。
   */
  private endTimer: ReturnType<typeof setTimeout> | null = null;
  /** 末尾闹钟补排了几次（防止进度一直不动时无限重排） */
  private endCheckTries = 0;
  /**
   * BGM 能不能吃本地临时文件。
   *
   * 官方文档只写了「网络地址（2.2.0 起支持云文件 ID）」，本地路径属于灰色地带：
   * 开发工具和部分安卓机型能放，iOS 真机上基本必挂（10001 / error URL format）。
   * 所以 iOS 直接不用本地文件，安卓先试 —— 被拒了由看门狗无声退回在线地址。
   */
  private localFileAllowed = true;

  constructor() {
    // 只在 iOS 上关掉本地文件：那是最确定不支持的一档
    try {
      this.localFileAllowed = wx.getSystemInfoSync().platform !== 'ios';
    } catch (error) {
      this.localFileAllowed = false;
    }
    this.state.mode = getSettings().playMode;
    // 后台探测出结果后，把「时长有更新」这件事广播出去：
    // 页面收到就重算列表里的时长，用户不用重新搜索也能看到完整时长。
    onPrewarmUpdate(() => {
      const current = this.state.song;
      if (!current) return;
      this.patch({ duration: bestKnownDuration(current) });
      // 0.7.2 新增：正在播的这首如果只是片段（比如 30 秒试听），
      // 而探测刚刚找到了更完整的版本，就自动切过去 ——
      // 否则用户听到一半就断了，还得自己手动换源。
      this.upgradeToFullVersion();
    });
  }

  /**
   * 当前正在播的版本明显是片段时，切到探测出的完整版。
   *
   * 触发条件很严格，避免打断正常播放：
   *   1. 正在播的时长 < MIN_FULL_DURATION（片段）；
   *   2. 探测结果里有更长的版本，且长到够得上「整首歌」；
   *   3. 用户没有手动指定过音源（手动选择优先，不擅自改）；
   *   4. 当前不是试听兜底状态（试听本来就只有 30 秒，切过去才有意义，所以允许）。
   * 切过去时保留播放进度，用户几乎感觉不到中断。
   */
  private upgradeToFullVersion(): void {
    const song = this.state.song;
    if (!song) return;
    if (this.forcedSource) return;
    // 用「播放器实际量到的时长」判断，而不是 state.duration ——
    // state.duration 可能已经被 bestKnownDuration 填成完整版时长，
    // 拿它判断会永远认为「已经在播完整版」，自动切换就失效了。
    const audio = this.audio;
    const playing = audio && audio.duration > 0 ? audio.duration : this.state.duration;
    if (playing >= MIN_FULL_DURATION) return;

    const prewarmed = getPrewarmResult(song);
    const best = prewarmed && prewarmed.ready ? prewarmed.best : null;
    if (!best || !best.url) return;
    if (best.duration < MIN_FULL_DURATION) return;
    if (best.duration <= playing) return;
    // 已经在播这个版本了，不用再切
    if (this.playingUrl === best.url) return;

    const resumeAt = this.state.currentTime;
    const token = this.token;
    this.candidates = [{ url: best.url, via: `${best.via}（完整版）` }];
    this.candidateIndex = 0;
    this.activeSource = best.source;
    this.sourceNote = '';
    this.fromCloudCache = false;
    this.durationRecorded = false;
    // 切到完整版了：重新判断一次，完整版不该再挂「片段提示」
    this.shortNoted = false;
    this.pendingSeek = resumeAt > 1 ? resumeAt : 0;
    this.patch({
      actualSource: best.source,
      duration: best.duration,
      shortMusic: false,
      durationNote: `已自动切到完整版（${getPlatform(best.source).name} ${formatDuration(
        best.duration,
      )}）`,
    });
    void this.playCurrent(token);
  }

  getSnapshot(): PlayerSnapshot {
    return { ...this.state, queue: [...this.state.queue] };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = this.getSnapshot();
    this.listeners.forEach((listener) => listener(snapshot));
  }

  private patch(patch: Partial<PlayerSnapshot>): void {
    const wasLoading = this.state.loading;
    const wasPlaying = this.state.playing;
    this.state = { ...this.state, ...patch };
    // 记下「开始转圈」的时刻，供回前台时判断这次加载是不是已经死了
    if (!wasLoading && this.state.loading) this.loadingSince = Date.now();
    if (!this.state.loading) this.loadingSince = 0;
    // 起播 / 停顿期间先别做时长探测：探测会静音播一段音频，
    // 和 BGM 抢音频会话和带宽，正是「加载慢、还一直转圈」的帮凶。
    if (wasLoading !== this.state.loading || wasPlaying !== this.state.playing) {
      this.syncProbeGate();
    }
    this.emit();
  }

  /** 起播 / 缓冲期间和切到后台之后暂停时长探测，空闲时再继续 */
  private syncProbeGate(): void {
    setProbePaused(this.inBackground || this.state.loading);
  }

  /**
   * 拿到背景音频管理器并绑好事件。
   *
   * 和 InnerAudioContext 的三处关键差异：
   *   1. 全局单例，重复调用返回同一对象 → 事件只能绑一次，
   *      否则一次 onPlay 会触发 N 遍（历史记录、写缓存全都会重复执行）；
   *   2. 没有 volume，音量交给系统（设置页已去掉音量滑块）；
   *   3. 赋 src 就自动开播，play() 只是补一刀。
   */
  private ensureAudio(): WechatMiniprogram.BackgroundAudioManager {
    const audio = wx.getBackgroundAudioManager();
    if (this.audioBound) {
      this.audio = audio;
      return audio;
    }
    this.audioBound = true;
    this.audio = audio;
    // 原生播放器按「音乐」样式渲染（锁屏 / 通知栏 / 微信浮窗）。
    // 这个属性要基础库 3.4.8+，低版本上赋值只是无效，不会报错。
    (audio as unknown as { audioType?: string }).audioType = 'music';
    audio.onPlay(() => {
      this.clearStartTimer();
      this.assignRetried = false;
      // 出声了：进度基准从现在开始算
      this.lastTickTime = audio.currentTime;
      this.lastTickAt = Date.now();
      const song = this.state.song;
      if (song) pushHistory(song);
      // 自检日志：这一行是判断「后台到底有没有连播」的关键证据
      recordPlaybackEvent('play', song ? song.name : '', this.inBackground);
      // 试听是 iTunes 放出来的，不能把功劳记到原音源头上，否则健康度会失真
      if (this.activeSource && !this.trialPlaying) markSourceOk(this.activeSource);
      this.patch({ playing: true, loading: false, error: '' });
      // 手动换源：真正出声了才算换成功，这时才告诉用户「已换到」。
      // 若目标音源没找到而回退到原音源，activeSource 不会等于待换目标，
      // 下面的失败路径会另行提示，绝不把回退冒充成换源成功。
      if (this.pendingSwitch) {
        if (this.activeSource === this.pendingSwitch.target && !this.trialPlaying) {
          this.settlePendingSwitch(true);
        } else {
          this.settlePendingSwitch(false);
        }
      }
      // 出声了，说明这个地址真的能用 —— 存进云端缓存，下次再听直接命中
      this.cachePlayingUrl();
      // 出声了，趁这会儿把下一首也备好，切歌时就能一点就响
      if (PRELOAD_NEXT) this.preloadNext();
      // 起播了就顺手把后面几首的音频文件整首下到本地
      this.pumpFiles();
      // 起播位置已经通过 startTime 生效了，标记清掉：
      // 否则用户手动拖动进度条后再换源，会被拽回原来那一秒
      this.pendingSeek = 0;
    });
    audio.onPause(() => {
      // 用户主动暂停：把转圈收掉、看门狗撤掉。
      // 否则暂停在「起播中」这一下，5 秒后看门狗会以为还没起来，自己又给它播上了。
      this.clearStartTimer();
      this.patch({ playing: false, loading: false });
    });
    audio.onStop(() => {
      this.patch({ playing: false });
      // 部分机型（尤其安卓在后台）播完只发 onStop、不发 onEnded，
      // 这里补一次判断：真的停在结尾，就当成播完处理。
      this.handleStoppedAtEnd();
    });
    audio.onWaiting(() => {
      // 0.7.9：刚点了「继续播放」的那一下 onWaiting 不算数 ——
      // 音频本来就在缓冲里，给用户看转圈，观感就是「点了一下又卡住了」。
      if (Date.now() - this.resumeAt < 2000) return;
      // 只在「确实没有在走」的时候才转圈。
      // 有的机型在已经出声之后还会补一次 onWaiting，而 onCanplay 不再触发，
      // loading 就一直挂着 —— 界面一直转圈，其实音乐早就在放了。
      if (Date.now() - this.lastTickAt < 1200) return;
      this.patch({ loading: true });
    });
    audio.onCanplay(() => {
      this.patch({ loading: false });
      this.captureDuration(audio.duration);
    });
    audio.onTimeUpdate(() => {
      // 注意：背景音频的 onTimeUpdate「只有小程序在前台时才回调」，
      // 所以切后台期间进度条不会再刷新，续播位置靠 onHide 时的 flushResume 落盘。
      if (this.seeking) return;
      // 部分机型 onCanplay 时 duration 还是 0，这里再兜一次
      if (!this.durationRecorded && audio.duration > 0) this.captureDuration(audio.duration);
      // 进度在往前走 = 一定在播。这是最可靠的「真的出声了」信号：
      // 起播快路上 onCanplay / onPlay 可能一个都不来（或来晚一步），
      // 只靠事件收 loading 就会出现「明明在播却一直转圈」。
      const position = audio.currentTime;
      if (!audio.paused && position > this.lastTickTime + 0.1) {
        this.lastTickTime = position;
        this.lastTickAt = Date.now();
        // 一直在播：看门狗不用再管了
        this.clearStartTimer();
        if (this.state.loading || !this.state.playing) {
          this.patch({ playing: true, loading: false });
        }
      }
      // 0.7.2：如果已经知道这首歌有更长的完整版（探测结果 / 时长库），
      // 就不要被当前这个片段音频的 duration 覆盖回去 ——
      // 否则界面会一直显示 30 秒，用户以为「判断又失效了」。
      // 只在「实测值比当前显示值短」时才去查时长库，避免每秒读一次存储。
      const measured = audio.duration > 0 ? audio.duration : 0;
      let shown = measured > 0 ? measured : this.state.duration;
      if (measured > 0 && measured < this.state.duration) {
        const known = this.state.song ? bestKnownDuration(this.state.song) : 0;
        if (known > measured) shown = known;
      }
      // 片段提示跟着「实际在播的音频」走：换源后如果新音源是完整版，
      // 提示条要立刻消失，不能因为上一轮已经提示过就一直挂着。
      // 只在「已经量到时长」时才判断，避免刚加载时 duration 还是 0 就误判成片段。
      const shortNow = measured > 0 && measured < SHORT_MUSIC_HINT;
      // 快到结尾了：排个闹钟兜底 onEnded（有的机型压根不发这个回调）
      if (measured > 0 && !audio.paused) this.scheduleEndCheck(position, measured);
      const patch: Partial<PlayerSnapshot> = { currentTime: position, duration: shown };
      if (measured > 0 && shortNow !== this.state.shortMusic) {
        patch.shortMusic = shortNow;
        if (!shortNow) patch.durationNote = '';
      }
      this.patch(patch);
      // 攒够 5 秒才写一次本地，避免每秒好几次写存储把界面拖卡
      const now = Date.now();
      if (now - this.lastResumeSave > 5000) {
        this.lastResumeSave = now;
        this.persistResume();
      }
    });
    audio.onEnded(() => {
      this.handleEnded();
    });
    audio.onError((error) => {
      // 背景音频的 onError 在 typings 里只声明了 errMsg，真机上还会带 errCode，
      // 所以这里宽松取一次：取到就按错误码细分，取不到就靠 errMsg 兜底。
      const detail = error as WechatMiniprogram.GeneralCallbackResult & { errCode?: number };
      const code = typeof detail.errCode === 'number' ? detail.errCode : 0;
      console.warn('[player] error', code, error.errMsg);
      this.handleAudioError(code, error.errMsg);
    });
    // 锁屏 / 通知栏 / 微信浮窗上的「上一首」「下一首」走这两个回调。
    // 后台不允许主动调 API 改播放状态，但系统播放器上的这几个按钮是例外 ——
    // 它们是切到后台之后唯一还能驱动切歌的入口，必须接上。
    audio.onNext(() => this.next());
    audio.onPrev(() => this.prev());
    return audio;
  }

  /**
   * 把当前歌曲信息写进原生播放器。
   *
   * 这三个字段不是装饰：title 是必填项，缺了 iOS 会直接不响；
   * singer / coverImgUrl 决定锁屏、通知栏、微信聊天列表浮窗显示什么。
   * 每次赋 src 之前都要重写一遍，否则切歌后浮窗还挂着上一首的名字。
   */
  private applyTrackMeta(song: Song): void {
    const audio = this.audio;
    if (!audio) return;
    audio.title = song.name || '未知歌曲';
    audio.singer = song.artist || '未知歌手';
    audio.epname = song.album || '';
    // 封面必须是 https，http 的图在锁屏上会被丢掉；各家 CDN 基本都支持 https，直接升一下
    const cover = song.cover || '';
    audio.coverImgUrl = cover ? cover.replace(/^http:\/\//, 'https://') : '';
    // 锁屏 / 通知栏的样式是跟着 audioType 走的（3.4.8+）。这个属性有时会被
    // 切歌重置回默认，所以每次写元数据都重申一次 —— 它决定系统那边
    // 显示的是「音乐」样式（带上一首 / 播放 / 下一首）还是普通提示。
    (audio as unknown as { audioType?: string }).audioType = 'music';
  }

  /**
   * 拿到真实时长后做三件事：记账、自检、片段提示。
   *
   * 自检的意义在于「换源」这个动作很容易换错 —— 同名不同版本、翻唱、
   * 剪辑片段时长能差几十秒。把这次实测的时长和历史其它音源的记录比一比，
   * 差得多就在界面上说清楚，而不是让用户听一首莫名其妙的歌。
   *
   * 0.7.2 新增「片段提示」：量到的时长不到 40 秒，说明这多半是试听 / 剪辑片段，
   * 界面上直接提示「该音乐可能不是完整版，建议手动尝试切换」，
   * 让用户知道可以点「换源」去找完整版，而不是以为这首歌就这么短。
   */
  private captureDuration(seconds: number): void {
    if (this.durationRecorded) return;
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const song = this.state.song;
    if (!song) return;

    // 片段（< 40 秒）：不记账（会把整首歌的时长污染成 30 秒），
    // 但要给用户一句明确提示。用 shortNoted 去重，避免 onTimeUpdate
    // 每秒都重复 patch 一次同样的提示。
    if (seconds < SHORT_MUSIC_HINT) {
      if (this.shortNoted) return;
      this.shortNoted = true;
      // 提示条自己会显示「该音乐可能不是完整版，建议手动尝试切换」，
      // 这里不再往 durationNote 里塞同一句话，否则播放页会上下重复出现两遍。
      this.patch({
        duration: seconds,
        durationNote: '',
        shortMusic: true,
      });
      // 0.8.0：先别急着让用户自己动手，自动去别的音源找一次完整版。
      // 网易云（搜索源）经常只给 30 秒试听，而酷狗 / QQ 往往有完整版，
      // 自动换过去比让用户点「换源」体验好得多。
      this.autoUpgradeFromShort();
      return;
    }

    // 量到的是完整版：把「片段」标记清掉，提示条立刻消失
    this.shortNoted = false;
    if (this.state.shortMusic) this.patch({ shortMusic: false, durationNote: '' });

    // 试听兜底（iTunes 30 秒）本来就不是完整版，不记账
    if (this.trialPlaying) return;
    // 45 秒以下仍算片段，不写进时长库
    if (seconds < MIN_FULL_DURATION) return;

    this.durationRecorded = true;
    const source = this.activeSource ?? song.source;
    const measured: Song = { ...song, source };

    recordDuration(measured, seconds);
    const compared = compareWithRecorded(measured, seconds);

    let note = this.state.durationNote;
    if (compared.comparable && compared.level === 'major' && compared.otherSource) {
      const other = getPlatform(compared.otherSource).name;
      // 0.8.0：不再报「差 N 秒」这种具体数字。
      // 网易云（搜索源）和酷狗 / QQ 的时长天然会差几秒到十几秒，
      // 报数字会让用户以为换源换错了。只有差得很多（>30 秒）才提示，
      // 而且只说「版本可能不同」，把判断权交给用户。
      note = `时长 ${formatDuration(seconds)}，和${other}的 ${formatDuration(
        compared.otherDuration,
      )} 差得比较多，版本可能不同`;
    } else if (compared.comparable && compared.level === 'minor') {
      // 12~30 秒的差异：多半只是转码 / 剪辑不同，属于正常现象。
      // 这里不提示，但把旧提示清掉，免得用户看到一条过期的「版本可能不同」。
      note = '';
    }
    this.patch({ duration: seconds, durationNote: note, shortMusic: false });
  }

  /**
   * 量到片段（< 40 秒）时，自动去别的音源找完整版。
   *
   * 为什么需要它：搜索源是网易云，它对很多歌只返回 30 秒试听；
   * 用户点开一听就断，还得自己点「换源」一个个试。
   * 这里直接按「其它音源」的顺序挨个找同名同歌手的版本，
   * 找到就切过去，并把播放进度带过去，用户几乎感觉不到中断。
   *
   * 三条刹车，避免死循环：
   *   1. 用户手动指定过音源 → 尊重用户，不自动改；
   *   2. 已经自动换过 2 次 → 说明各家都只有片段，停下来提示用户；
   *   3. 正在放 iTunes 试听兜底 → 那是最后手段，换源也没意义。
   */
  private autoUpgradeFromShort(): void {
    const song = this.state.song;
    if (!song) return;
    if (this.forcedSource) return;
    if (this.trialPlaying) return;
    if (this.autoUpgradeTried >= 2) return;
    this.autoUpgradeTried += 1;

    const current = this.activeSource ?? song.source;
    const others = PLATFORMS.map((item) => item.key).filter((key) => key !== current);
    const resumeAt = this.state.currentTime;
    const token = this.token;

    this.patch({ durationNote: '这段是试听片段，正在自动找完整版…' });

    void (async () => {
      // 一次只问一家，配合请求队列的间隔，避免被公共实例限流。
      // 找到就立刻切过去，不再继续问后面的音源。
      for (const key of others) {
        if (token !== this.token) return;
        if (!isSourceHealthy(key)) continue;
        const matched = await findCrossSourceMatch(song, [key]);
        if (token !== this.token) return;
        if (!matched) continue;
        // 只换音源与 id，歌名 / 歌手 / 封面仍用原歌曲的，界面不能跳
        const target: Song = {
          ...matched.song,
          name: song.name,
          artist: song.artist || matched.song.artist,
          album: song.album || matched.song.album,
          cover: song.cover || matched.song.cover,
          duration: song.duration,
        };
        // 换源后重新量时长：新音源如果是完整版，提示条会自动消失
        this.durationRecorded = false;
        this.shortNoted = false;
        this.pendingSeek = resumeAt > 1 ? resumeAt : 0;
        const ok = await this.loadSource(
          token,
          target,
          `已自动换到${getPlatform(key).name}找完整版`,
        );
        if (token !== this.token) return;
        if (ok) return;
      }
      // 各家都试过了还是拿不到：把话说清楚，让用户自己决定要不要继续换
      if (token !== this.token) return;
      this.patch({ durationNote: '其它音源也没找到完整版，可以手动换源再试试' });
    })();
  }

  private clearStartTimer(): void {
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
  }

  private clearEndTimer(): void {
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    this.endCheckTries = 0;
  }

  /**
   * 快到结尾时排一个闹钟，到点自己核对是不是真的播完了。
   *
   * 这是 onEnded 的兜底：某些机型 / 基础库上背景音频播完**不发 onEnded**
   * （后台尤其常见），界面会永远停在最后一秒。有了这个闹钟，
   * 只要进度条走到头、播放器又没在放，就当成播完，自动接下一首。
   */
  private scheduleEndCheck(position: number, duration: number): void {
    if (duration <= 0) return;
    const remain = duration - position;
    // 还早：把上一轮排的闹钟撤掉，避免它在新位置上误判
    if (remain > 3) {
      this.clearEndTimer();
      return;
    }
    if (this.endTimer) return;
    this.endTimer = setTimeout(() => {
      this.endTimer = null;
      if (!this.state.song) return;
      const audio = this.audio;
      if (!audio) return;
      const total = audio.duration > 0 ? audio.duration : this.state.duration;
      if (total <= 0) return;
      // 只认「真的走到最后一帧」。用 1.5 秒的宽容度会把「用户停在结尾附近」
      // 也判成播完，直接在暂停状态下自动切歌 —— 用户会觉得播放器不受控。
      if (audio.currentTime < total - 0.6) {
        // 闹钟响了但进度还没到（时钟偏慢 / 播放器被暂停过）：按真实剩余时间再排一次，
        // 最多补 3 次。不补的话，这一次 onEnded 丢失就彻底没人管了。
        if (this.endCheckTries < 3) {
          this.endCheckTries += 1;
          this.scheduleEndCheck(audio.currentTime, total);
        }
        return;
      }
      // 用户主动暂停了（不是在播）：不替它切歌
      if (audio.paused && this.state.playing === false) return;
      console.info('[player] 没等到 onEnded，按进度补一次播完');
      this.handleEnded();
    }, Math.max(400, remain * 1000 + 800));
  }

  /**
   * 起播看门狗：赋完 src 一段时间还没出声，就按「本地文件 → 原样重试 → 换音源」
   * 三级自己救回来。
   *
   * 为什么必须自己救：上一首**播完**之后 BGM 停在结束态，此时赋新 src
   * 在不少机型上直接没反应（浮窗不动、也没声音）。以前只能等用户回前台
   * 手动点一下播放 —— 这就是「播完一首就不播了，点一下又能播」的由来。
   */
  private armStartWatchdog(token: number): void {
    this.clearStartTimer();
    // 本地文件是灰色能力，给它更短的期限：不行就赶紧退回在线地址
    const delay = this.localPlaying ? 2600 : CANDIDATE_TIMEOUT;
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      if (token !== this.token) return;
      if (this.state.playing) return;
      const audio = this.audio;
      if (!audio) return;
      // 1) 本地文件放不出来（BGM 只保证支持网络地址）：无声退回在线地址，不消耗候选
      if (this.localPlaying) {
        console.info('[player] 本地文件播不了，退回在线地址');
        this.localPlaying = false;
        this.skipLocalOnce = true;
        void this.playCurrent(token);
        return;
      }
      // 2) 赋过 src 但播放器没反应：先 stop 再赋一遍，把它从结束态 / 卡死态唤醒
      if (!this.assignRetried) {
        this.assignRetried = true;
        console.info('[player] 起播没反应，stop 后重赋一次');
        void this.playCurrent(token);
        return;
      }
      // 3) 还是不行：按「加载超时」处理，换音源
      this.handleLoadTimeout(token);
    }, delay);
  }

  /**
   * 把「哪首歌、播到第几秒」写进本地。
   *
   * 换成背景音频之后，退出小程序音乐不会立刻停（这正是后台播放的意义），
   * 但用户随时可能点浮窗上的 ✕、或者让系统回收进程，位置照样会丢。
   * 所以切后台时仍然要记下来，下次打开才能问一句「继续上次播放吗」。
   * 播到结尾、或者刚点开就关掉的，不记 —— 那种情况接着听反而奇怪。
   */
  private persistResume(): void {
    const { song, currentTime, duration, queue, index } = this.state;
    if (!song) return;
    // 试听片段的位置不能记，否则下次会从 30 秒试听里的某一秒开始
    if (this.trialPlaying) return;
    saveResume(song, currentTime, duration, queue, index);
  }

  /** 小程序切后台 / 关闭前调用：立刻把进度落盘，不等 5 秒节流 */
  flushResume(): void {
    this.lastResumeSave = Date.now();
    this.persistResume();
  }

  /**
   * 记录前后台状态。
   *
   * 后台切歌要用更保守的赋值顺序（先 stop 再设 src），
   * 而且只能吃内存里已有的候选地址。
   */
  setBackground(flag: boolean): void {
    this.inBackground = flag;
    recordPlaybackEvent(flag ? 'bg-on' : 'bg-off', '', flag);
    if (flag) {
      // 进后台之前，把队列里剩下的歌一次性解析好。
      // 这一步只是按模板拼地址，不发网络请求，所以快、也不会被微信拦截；
      // 备好了，后台切歌才能一路走到「赋 src」而不卡在解析上。
      this.primeCandidates();
      this.stopPreloadLoop();
    } else {
      this.startPreloadLoop();
    }
    // 后台不做时长探测（探测本身要拉音频，后台只会被挂起），回前台再按需恢复
    this.syncProbeGate();
  }

  /**
   * 一次性把队列里接下来若干首的候选地址都解析好（不发网络请求）。
   *
   * 「后台连播能撑多久」取决于进后台那一刻手里有多少地址。
   * 以前后台只吃「前台每分钟补一轮」的存量，切后台前最后几分钟新加的
   * 歌（比如刚点开的歌单）根本没备 —— 播到那里就断了。
   */
  private primeCandidates(): void {
    const upcoming = this.upcomingSongs(PRELOAD_NEXT_SIZE);
    upcoming.forEach((song) => {
      void preloadCandidates(song);
    });
  }

  /**
   * 前台补粮循环：每分钟把队列里靠后的几首补备一遍。
   *
   * `isCandidateReady` 会跳过已就绪的，所以重复跑没有副作用；
   * 只有真正缺货 / 过期的歌才会发请求。进后台立即停。
   */
  private startPreloadLoop(): void {
    this.stopPreloadLoop();
    if (PRELOAD_NEXT) this.preloadNext();
    this.preloadTimer = setInterval(() => {
      if (this.inBackground) {
        this.stopPreloadLoop();
        return;
      }
      if (PRELOAD_NEXT) this.preloadNext();
    }, PRELOAD_INTERVAL);
  }

  private stopPreloadLoop(): void {
    if (this.preloadTimer) {
      clearInterval(this.preloadTimer);
      this.preloadTimer = null;
    }
  }

  /**
   * 回到前台时的补偿：如果其实已经播完、却没在播，就把下一首接上。
   *
   * 为什么要这一步：微信有个已知问题 —— 小程序**直接**切后台 / 息屏之后，
   * 背景音频播完的 onEnded 会被阻塞，直到回到前台才补发一次，
   * 部分安卓机型干脆不补发（社区里从 2019 年到 2024 年一直有反馈）。
   * 表现就是「一首播完就没声了，回来还得手动点一下」。
   *
   * 这里不去猜回调有没有来，而是直接读原生播放器的真实进度：
   * 停在结尾 + 没在播，就当成播完，走一遍正常的切歌流程。
   * 用户回到小程序时看到的是「音乐还在继续」，而不是一个停住的播放键。
   */
  recoverEnded(): void {
    const audio = this.audio;
    if (!audio) return;
    if (!this.state.song) return;

    // 真实状态以原生播放器为准：后台期间回调可能被吞掉，state 是旧的。
    // 明明在播（进度在走），界面却还挂着转圈 / 暂停键，回前台先纠正过来。
    const alive = !audio.paused && audio.currentTime > 0.2;
    if (alive) {
      if (this.state.loading || !this.state.playing) {
        console.info('[player] 回前台校准：其实一直在播');
        this.patch({ playing: true, loading: false });
      }
      return;
    }

    // 后台期间一个停止回调都没收到（state.playing 还是 true），但播放器已经停了。
    // 这种情况多半是播完时 onEnded 被吞了 —— 而且不少安卓机型还会把
    // currentTime 一起重置成 0，连「停在结尾」这个证据都拿不到。
    // 既然我们认为它还在播、它却停了，就按播完处理，别让用户回来面对一个死掉的播放键。
    // 刚点过「继续播放」的 5 秒内不走这条：那多半是恢复还没出声，
    // 不是播完（否则会把一首歌误判成结束、跳下一首）。
    if (this.state.playing && audio.paused && Date.now() - this.resumeAt > 5000) {
      if (this.state.mode === 'single' || getSettings().autoNext) {
        console.info('[player] 回前台发现播放器已停（回调被吞），按播完接下一首');
        this.handleEnded();
      } else {
        // 关了自动下一首：只把状态纠正成「暂停」，不擅自换歌
        this.patch({ playing: false });
      }
      return;
    }

    if (this.state.loading) {
      // 后台挂起时发出的解析请求可能永远不回来，loading 会一直挂着，
      // 播放器就此卡死。回前台超过 20 秒还没出声，就当这次解析死了，重来一遍。
      if (this.loadingSince > 0 && Date.now() - this.loadingSince > 20000) {
        console.info('[player] 起播卡住超过 20 秒，重新解析');
        void this.start(this.state.song, true);
      }
      return;
    }
    const duration = audio.duration > 0 ? audio.duration : this.state.duration;
    if (duration <= 0) return;
    const position = audio.currentTime > 0 ? audio.currentTime : this.state.currentTime;
    if (position < duration - 1.5) return;
    if (this.state.mode !== 'single' && !getSettings().autoNext) return;
    console.info('[player] 回前台发现已经播完，自动接上下一首');
    this.handleEnded();
  }

  /**
   * 接着上次的位置继续播。
   *
   * 队列也一起恢复，这样「下一首」还是原来那个列表里的下一首。
   * 地址仍然走正常解析（云端缓存优先），所以点下去很快就能出声。
   *
   * 起播位置必须走 start() 的参数传进去，不能先写 this.pendingSeek 再调 start ——
   * start() 里「换歌了就把续播位置作废」那行会立刻把它清零，
   * 结果就是点了「继续播放」却从头开始。
   */
  resumeFrom(song: Song, position: number, queue: readonly Song[], index: number): void {
    const list = queue.length > 0 ? [...queue] : [song];
    const safeIndex = Math.min(Math.max(index, 0), list.length - 1);
    this.patch({ queue: list, index: safeIndex });
    void this.start(song, true, undefined, Math.max(0, Math.floor(position)));
  }

  /** 用户选择「从头听」：清掉上次的进度，别下次又弹提示 */
  discardResume(): void {
    clearResume();
  }

  /**
   * 把当前正在播的地址写进云端缓存。
   *
   * 只在「真的出声了」之后调用，所以存进去的一定是验证过能用的地址。
   * 试听（iTunes 30 秒）不存 —— 存了下次会以为整首歌只有 30 秒。
   * 命中云端缓存时也不重复写，省一次请求。
   */
  private cachePlayingUrl(): void {
    if (this.trialPlaying) return;
    if (this.fromCloudCache) return;
    const song = this.state.song;
    if (!song || !this.playingUrl) return;
    void saveAudio(song, this.playingUrl, this.playingVia, this.state.duration);
  }

  /**
   * 解析一首歌并播放。
   *
   * 三层顺序（0.6.0 重排）：
   *   1. 云端缓存 —— 以前播成功过就直接用，最快，也最不容易放错歌
   *   2. 原音源自己解析 —— 拿到的就是这首歌本身的地址
   *   3. 默认音源跨源兜底 —— 原音源解析不出来时，才去找同名同歌手的版本
   *
   * 以前是「先跨源找同名版本」，匹配稍有不慎就会播成翻唱 / 别的版本，
   * 这就是「播放的不是那一首」的主因。现在把原音源提到前面，问题基本消失。
   */
  private async start(
    song: Song,
    reset: boolean,
    forced?: PlatformKey | null,
    /** 「继续上次播放」的起播秒数；0 表示从头播 */
    resumeAt = 0,
  ): Promise<void> {
    this.clearStartTimer();
    const token = ++this.token;
    // 换歌了：让上一轮「列表预热」停下，把网络让给当前播放。
    // 注意这里只作废列表预热，不动「下一首预热」—— 下一首的地址
    // 正是我们最想留住的，作废它等于每次切歌都要重新解析。
    this.preloadToken += 1;
    if (reset) {
      this.candidates = [];
      this.candidateIndex = 0;
    }
    // 只有「同一首歌」才保留用户手动指定的音源；换歌就清掉
    const sameSong =
      !!this.originSong &&
      this.originSong.id === song.id &&
      this.originSong.source === song.source;
    if (forced !== undefined) {
      this.forcedSource = forced;
    } else if (!sameSong) {
      this.forcedSource = null;
    }
    this.originSong = song;
    this.triedOrigin = false;
    this.durationRecorded = false;
    // 手动换源时保留「片段提示」：同一首歌换到别的音源，如果那边还是 30 秒试听，
    // 提示条要能继续挂着，用户才知道这次换源没换到完整版。
    // 换歌（不是同一首）才清掉，避免把上一首的提示带到新歌上。
    const keepShortTip = sameSong && this.state.shortMusic;
    // 换歌了：上一首的「片段提示」标记要清掉，新歌重新判断
    this.shortNoted = keepShortTip;
    // 换歌了：自动换源的次数也清零，新歌重新给两次机会
    if (!sameSong) this.autoUpgradeTried = 0;
    // 「加载超时自动换音源」的次数同样按歌清零
    if (!sameSong) this.timeoutSwitches = 0;
    this.activeSource = null;
    this.sourceNote = '';
    this.trialPlaying = false;
    this.playingUrl = '';
    this.playingVia = '';
    this.fromCloudCache = false;
    this.firstAudioError = '';
    // 新一轮起播：看门狗的重试次数、本地文件被拒的记忆、进度基准都清掉
    this.assignRetried = false;
    this.localPlaying = false;
    this.skipLocalOnce = false;
    this.lastTickTime = 0;
    this.lastTickAt = 0;
    // 换歌了：上一首的续播位置作废，否则新歌一出声就跳到旧位置。
    // 「继续上次播放」会把起播位置通过 resumeAt 传进来，这里要用它覆盖掉。
    if (reset) this.pendingSeek = resumeAt > 0 ? resumeAt : 0;
    this.patch({
      song,
      loading: true,
      playing: false,
      currentTime: 0,
      duration: bestKnownDuration(song),
      error: '',
      durationNote: keepShortTip ? this.state.durationNote : '',
      // 同一首歌换源时先保留提示，等新音源量出真实时长再决定要不要撤掉
      shortMusic: keepShortTip,
      actualSource: song.source,
      // 换歌了：上一首的连通检测结果作废，避免把旧结论带到新歌上
      connectivity: 'idle',
      connectivityNote: '',
    });

    // 关键提速点：不等出声，一开始解析当前歌就顺手把下一首备好。
    // 用户听很久的情况下，下一首其实早就该就绪了。
    // 用 setTimeout 推到下一轮事件循环：让当前这首歌的解析请求先发出去，
    // 预热排在它后面，不会抢走当前播放的带宽和连接。
    if (PRELOAD_NEXT) setTimeout(() => this.preloadNext(), 0);
    // 换歌了：上一轮「下别的歌」的下载已经没意义，abort 掉让出带宽
    // （方案里明确要求：同一时刻只跑一个预下载，且要跟着当前目标走）
    retainPreload(this.upcomingSongs(FILE_PRELOAD_AHEAD));

    // 用户手动换了音源：跳过缓存和原音源，直接去指定音源上找同一首歌。
    // 这是「换音源」按钮的核心 —— 否则又会命中同一个坏地址。
    const forcedKey = this.forcedSource;
    // 后台不走去指定音源「搜同名版本」这条路：那是网络请求，后台会挂起。
    // 后台只吃现成的候选地址，宁可放到原音源上，也不要把续播卡死在一个 await 上。
    if (forcedKey && forcedKey !== song.source && !this.inBackground) {
      const ok = await this.playFromSource(token, song, forcedKey);
      if (token !== this.token) return;
      if (ok) return;
      // 指定音源也拿不到：退回正常流程，至少别让用户彻底听不了
      this.forcedSource = null;
      // 回退了就如实说「没换成」，不能让上层还以为在换源中
      this.settlePendingSwitch(false);
      this.patch({ durationNote: `${getPlatform(forcedKey).name}也找不到这首歌，换回原音源` });
    }

    // 预热探测优先：这首歌在后台已经量过各平台时长、挑出了最长的那版，
    // 就直接播那一版 —— 用户一点就响，而且是最完整的版本。
    // 只有「没有手动换源」时才走这条，尊重用户的手动选择。
    if (!this.forcedSource) {
      const prewarmed = getPrewarmResult(song);
      const best = prewarmed && prewarmed.ready ? prewarmed.best : null;
      if (best && best.url) {
        this.candidates = [{ url: best.url, via: `${best.via}（已预热）` }];
        this.candidateIndex = 0;
        this.activeSource = best.source;
        this.sourceNote = '';
        this.fromCloudCache = false;
        this.patch({
          actualSource: best.source,
          duration: best.duration,
          durationNote: `已选最长版本（${getPlatform(best.source).name} ${formatDuration(
            best.duration,
          )}）`,
        });
        void this.playCurrent(token);
        return;
      }
    }

    // 第一层：云端缓存。
    // 这首歌以前成功播过，地址就存在数据库里，直接拿来播，
    // 完全跳过后面又慢又不稳的音源解析 —— 这就是「越听越快」的来源。
    // 注意：本地镜像的读取是同步的，命中时连一次网络都不用等，
    // 所以这里先查同步镜像，没命中才去问云端。
    const localCached = cachedAudioSync(song);
    if (localCached && localCached.url) {
      this.candidates = [{ url: localCached.url, via: localCached.via || '云端缓存' }];
      this.candidateIndex = 0;
      this.activeSource = song.source;
      this.sourceNote = '';
      this.fromCloudCache = true;
      this.patch({ actualSource: song.source, durationNote: '' });
      void this.playCurrent(token);
      return;
    }

    // 内存里已经有解析好的地址：直接用，**不要**再去等云端那条「以前播成功过的地址」。
    //
    // 这一步是后台自动续播的关键。以前这里直接 `await lookupAudio()` 查云数据库，
    // 前台无所谓（几百毫秒就回来了），但切到后台后小程序随时会被挂起，
    // 这个 await 可能永远不返回 —— 表现就是「一首播完就再也没动静」。
    // 而「下一首预热」早就把地址解析好放在内存里了，同步取出来就能立刻起播。
    // 后台时放宽到「过期也先用」：那时候发不出新的解析请求，
    // 一个可能过期的地址也比彻底安静强，真失效了 onError 会换下一个候选。
    const ready = this.inBackground ? peekCandidatesLoose(song) : peekCandidates(song);
    if (ready) {
      this.candidates = ready;
      this.candidateIndex = 0;
      this.activeSource = song.source;
      this.sourceNote = '';
      this.trialPlaying = false;
      this.fromCloudCache = false;
      this.patch({ actualSource: song.source, durationNote: '' });
      void this.playCurrent(token);
      return;
    }

    // 云端缓存要发网络请求，后台一律跳过：切后台之后这个 await 可能永远不回来，
    // 续播就会卡在这一行上（以前正是「一首播完就没动静」的根因之一）。
    if (!this.inBackground) {
      const cached = await lookupAudio(song);
      if (token !== this.token) return;
      if (cached && cached.url) {
        this.candidates = [{ url: cached.url, via: cached.via || '云端缓存' }];
        this.candidateIndex = 0;
        this.activeSource = song.source;
        this.sourceNote = '';
        this.fromCloudCache = true;
        this.patch({ actualSource: song.source, durationNote: '' });
        void this.playCurrent(token);
        return;
      }
    }

    // 注意这里**没有**「直接拿 song.url 起播」的短路：
    // resolveCandidates 只是按模板拼地址（不发请求），一次微任务就回来了，
    // 而且它会把 song.url 当成第一个候选 —— 短路反而只剩一个地址可试，
    // 那个地址一失效就彻底没救。完整候选列表才是后台续播最需要的存量。

    const settings = getSettings();
    const preferred = settings.defaultSource;

    // 第二层：原音源自己解析。
    // 先试原音源，是因为它拿到的就是「这首歌本身」的地址，最不容易放错歌。
    // 以前这里先跨源找同名版本，匹配稍有不慎就会播成翻唱 / 别的版本。
    //
    // 0.8.0 修正：原音源解析失败时，不再直接跳到「默认音源」，
    // 而是按「其它音源」的顺序挨个试一遍。
    // 原因：默认音源常常就是网易云（搜索源），而网易云对很多歌只给
    // 30 秒试听或干脆解析不出来；以前一跳就跳到它，用户听到的永远是片段。
    // 现在把默认音源排到最后，先试酷狗 / QQ 这些更可能给完整版的音源。
    const originOk = await this.loadSource(token, song, '');
    if (token !== this.token) return;
    if (originOk) return;

    // 第三层：原音源解析不出来，按顺序去别的音源找同名同歌手的版本兜底。
    // 默认音源排在最后 —— 它最可能是「只给试听」的那一家。
    // 后台跳过这一层：跨源匹配是实打实的搜索请求，后台会挂起，await 不回来。
    const others = PLATFORMS.map((item) => item.key).filter((key) => key !== song.source);
    const ordered = this.inBackground
      ? []
      : [...others.filter((key) => key !== preferred), ...others.filter((key) => key === preferred)];
    for (const key of ordered) {
      if (token !== this.token) return;
      if (!isSourceHealthy(key)) continue;
      const matched = await findCrossSourceMatch(song, [key]);
      if (token !== this.token) return;
      if (!matched) continue;
      // 只换音源与 id，歌名 / 歌手 / 封面仍用原歌曲的，界面不能跳
      const target: Song = {
        ...matched.song,
        name: song.name,
        artist: song.artist || matched.song.artist,
        album: song.album || matched.song.album,
        cover: song.cover || matched.song.cover,
        duration: song.duration,
      };
      const ok = await this.loadSource(token, target, `已用${getPlatform(key).name}音源`);
      if (token !== this.token) return;
      if (ok) return;
    }

    const message = '这首歌没有可用音源，可能受版权限制';
    this.patch({ loading: false, playing: false, error: message });
    wx.showToast({ title: message, icon: 'none' });
  }

  /**
   * 在指定音源上找「同一首歌」并起播。
   *
   * 换音源必须换到「同一首歌」：只认歌名归一化后相等 + 歌手完全一致，
   * 宁可失败也不放翻唱版 —— 用户抱怨的「播放的不是那一首」就是这么来的。
   * 找到后歌名 / 歌手 / 封面仍用原歌曲的，界面不会跳。
   */
  private async playFromSource(
    token: number,
    song: Song,
    target: PlatformKey,
  ): Promise<boolean> {
    this.patch({
      loading: true,
      error: '',
      durationNote: `正在换到${getPlatform(target).name}…`,
    });
    const matched = await findCrossSourceMatch(song, [target]);
    if (token !== this.token) return false;
    if (!matched) {
      markSourceFail(target);
      return false;
    }
    const targetSong: Song = {
      ...matched.song,
      name: song.name,
      artist: song.artist || matched.song.artist,
      album: song.album || matched.song.album,
      cover: song.cover || matched.song.cover,
      duration: song.duration,
    };
    const ok = await this.loadSource(token, targetSong, `已换到${getPlatform(target).name}`);
    if (token !== this.token) return false;
    return ok;
  }

  /**
   * 解析指定音源并起播。返回 false 表示这个音源拿不到任何候选地址。
   * 失败会记一笔健康度，连续失败的同音源会被暂时跳过。
   */
  private async loadSource(token: number, target: Song, note: string): Promise<boolean> {
    try {
      const list = await resolveCandidates(target);
      if (token !== this.token) return false;
      if (!list || list.length === 0) {
        markSourceFail(target.source);
        return false;
      }
      this.candidates = list;
      this.candidateIndex = 0;
      this.activeSource = target.source;
      this.sourceNote = note;
      this.trialPlaying = false;
      this.patch({ actualSource: target.source, durationNote: note });
      void this.playCurrent(token);
      return true;
    } catch (error) {
      if (token !== this.token) return false;
      markSourceFail(target.source);
      console.warn('[player] 解析失败', target.source, error);
      return false;
    }
  }

  /**
   * 播放第 candidateIndex 个候选。
   *
   * 候选可能是「延迟型」（iTunes 试听），要先换一次请求才拿得到地址，
   * 所以这里是异步的：解析失败就跳到下一个，不会让用户卡在原地。
   */
  private async playCurrent(token: number): Promise<void> {
    if (token !== this.token) return;
    const candidate = this.candidates[this.candidateIndex];
    if (!candidate) {
      this.handleCandidatesExhausted(token, '这首歌没有可用音源，可能受版权限制');
      return;
    }

    let raw = candidate.url;
    if (!raw && candidate.resolve) {
      // 延迟型：先告诉用户正在换一个来源，避免进度条干等
      this.patch({ loading: true, error: '', durationNote: `正在尝试${candidate.via}…` });
      try {
        raw = await candidate.resolve();
      } catch (error) {
        console.warn('[player] 延迟候选解析失败', candidate.via, error);
        raw = '';
      }
      if (token !== this.token) return;
      if (!raw) {
        this.nextCandidate(token, `${candidate.via}没有返回可播地址`);
        return;
      }
    }

    const audio = this.ensureAudio();
    this.trialPlaying = candidate.trial === true;
    // 记下这次真正喂给播放器的地址，出声后写进云端缓存
    this.playingUrl = raw;
    this.playingVia = candidate.via;
    this.patch({
      loading: true,
      error: '',
      durationNote: this.trialPlaying
        ? `${candidate.via}：其它音源都拿不到，只能试听`
        : this.sourceNote,
    });
    // 提速关键：BGM 赋上 src 就会自动开播，中间没有「点了没反应」的空档。
    // 但必须先把歌名 / 歌手 / 封面写进去 —— title 是必填项，
    // 缺了 iOS 会直接不响，微信聊天列表那个浮窗也是空白。
    const current = this.state.song;
    if (current) this.applyTrackMeta(current);
    // 0.7.6：本地预下载优先 —— 后几首的音频文件若已在本地（前台提前整首拉好），
    // 直接喂本地路径，切歌秒开。
    //
    // 但 BGM 对本地路径只是「部分机型支持」，iOS 真机上基本必挂。所以：
    //   1. iOS 完全不用（localFileAllowed）；
    //   2. **后台一律不用** —— 后台调 API 本来就可能被拒，
    //      万一本地文件不被认，连「退回在线地址」这一次补救都可能发不出去，
    //      整首就彻底安静了。后台只用保证可播的网络地址。
    //   3. 前台用本地文件时有看门狗盯着，2.6 秒没出声就无声退回在线地址。
    const allowLocal = this.localFileAllowed && !this.inBackground && !this.skipLocalOnce;
    const localFile = current && allowLocal ? peekFile(current) : null;
    const nextSrc = localFile ?? applyAudioProxy(getSettings().audioProxy, raw);
    this.localPlaying = !!localFile;
    // 一行日志就能确认预下载到底有没有生效：LOCAL = 吃到了本地文件
    console.info(
      '[play] source',
      current ? `${current.name}(${current.id})` : '-',
      localFile ? 'LOCAL' : 'REMOTE',
      candidate.via,
    );
    if (localFile) {
      this.playingVia = '本地预下载';
      this.trialPlaying = false;
    }
    // 新一轮起播：进度基准清掉，onWaiting 的去抖也从零开始
    this.lastTickTime = 0;
    this.lastTickAt = 0;
    // 换了新地址，「刚从暂停恢复」的标记也该失效（否则新歌的转圈会被误压掉）
    this.resumeAt = 0;
    // 换了地址：上一轮排的「末尾兜底」作废
    this.clearEndTimer();
    // 上一首是自然播完的（或者这次是「原样重试」）：播放器停在结束态，
    // 直接改 src 有很大概率「赋了不播」。先 stop 一次把它唤醒，
    // 再走正常的「startTime → src」赋值流程 —— 这条在前后台都成立。
    if (this.endedPending || this.assignRetried) {
      try {
        audio.stop();
      } catch (error) {
        console.warn('[player] 唤醒播放器失败', error);
      }
    }
    this.endedPending = false;
    // 「继续上次播放」/ 片段切完整版要跳到指定秒数：BGM 支持在赋 src 之前
    // 用 startTime 指定起点，这比出声后再 seek 稳得多 ——
    // 后者经常被还没加载完的音频吞掉，用户点了「继续播放」却从头开始。
    // 这里不清 pendingSeek：万一这个候选起不来、换下一个地址，
    // 新地址也要落在同一秒上。真正出声后由 onPlay 清掉。
    const resumeAt = this.pendingSeek;
    if (resumeAt > 0) this.patch({ currentTime: resumeAt });
    // 注意：startTime 必须在 stop() **之后**再写，否则会被 stop 一起清掉
    if (this.inBackground) {
      // 后台切歌：先 stop 把上一首彻底清掉，再按「元数据 → src → play」重来一遍。
      // 实测部分安卓机型在后台直接改 src 会被忽略（浮窗停在上一首、声音不出来），
      // 走一遍 stop 反而能把播放器唤醒。整段包 try：后台调 API 本来就可能被拒。
      try {
        audio.stop();
        if (current) this.applyTrackMeta(current);
        audio.startTime = resumeAt > 0 ? resumeAt : 0;
        audio.src = nextSrc;
        if (audio.paused) audio.play();
      } catch (error) {
        console.warn('[player] 后台切歌失败', error);
      }
    } else {
      // BGM 只在 src「变化」时才重新加载：换候选 / 重试时如果撞上同一个地址，
      // 重新赋值会被当成没变化，界面就卡在「加载中」不动了，先 stop 清掉再赋。
      if (audio.src === nextSrc) audio.stop();
      // stop() 之后元数据可能被清（浮窗变空白），赋 src 前再写一遍
      if (current) this.applyTrackMeta(current);
      audio.startTime = resumeAt > 0 ? resumeAt : 0;
      audio.src = nextSrc;
      // 赋值本身就会播放，只有实例还停在暂停态时才补一刀，
      // 避免在已经起播的情况下再调一次 play() 把状态搅乱。
      if (audio.paused) audio.play();
    }

    // 赋完就挂看门狗：没出声会依次做「退在线地址 → 原样重赋 → 换音源」
    this.armStartWatchdog(token);
  }

  /**
   * 加载超时（CANDIDATE_TIMEOUT 毫秒没出声）：自动换音源，**不是换歌**。
   *
   * 以前超时只是换当前音源的下一个候选地址 —— 但同一个音源连续几个地址
   * 都连不上时，多半是这个音源 / 解析实例今天不行，换地址没有意义。
   * 现在直接到下一个音源上搜同一首歌（歌名、歌手、封面都保留），一次到位。
   *
   * 参考 LX Music / Molan 的容错设计：失败源要跳过（isSourceHealthy），
   * 全部试完仍然不行才回落到「换候选地址」的老路径。
   */
  private handleLoadTimeout(token: number): void {
    if (token !== this.token) return;
    // 超时也算一次「真实失败」：多半是网络不通 / 域名被拦 / 地址过期，
    // 记下来，最终提示才不会变成一句没用的「iTunes 没有返回地址」。
    if (!this.firstAudioError) {
      this.firstAudioError = '音频地址连接超时（网络不通或域名未加白名单）';
    }
    // 0.7.7：先把手上的候选地址试完，再考虑换音源。
    //
    // 换音源要发一次搜索请求（几秒），而换下一个地址是零成本的。
    // 以前一超时就直接跨源搜同一首歌，于是「网易云那条 302 过期了」
    // 会先去酷狗找翻唱，而不是试手上现成的 liiiu / qijieya —— 白白多等十几秒。
    if (this.candidateIndex + 1 < this.candidates.length) {
      this.nextCandidate(token, '连接超时，换下一个地址');
      return;
    }
    const song = this.state.song;
    // 后台不做「跨源搜索」：那是一次真网络请求，后台被挂起后
    // await 可能永远不回来，loading 会一直挂着。
    if (this.inBackground) {
      this.nextCandidate(token, '连接超时，没有更多地址了');
      return;
    }
    if (!song || this.timeoutSwitches >= MAX_TIMEOUT_SWITCHES) {
      // 换音源的机会用完了：退回原来的行为，把当前音源的剩余候选试完
      this.nextCandidate(token, '连接超时，换一个音源');
      return;
    }
    // 从「实际正在解析的音源」往后找下一个健康的音源
    const from = this.activeSource ?? song.source;
    let target: PlatformKey | null = null;
    const total = PLATFORMS.length;
    let cursor: PlatformKey | null = from;
    for (let i = 0; i < total; i += 1) {
      if (!cursor) break;
      cursor = this.nextSourceKey(cursor);
      if (!cursor || cursor === song.source) continue;
      if (isSourceHealthy(cursor)) {
        target = cursor;
        break;
      }
    }
    if (!target) {
      this.nextCandidate(token, '连接超时，换一个音源');
      return;
    }
    this.timeoutSwitches += 1;
    const targetName = getPlatform(target).name;
    console.info('[player] 加载超时，自动换音源 →', target);
    void this.playFromSource(token, song, target).then((ok) => {
      // 目标音源也没有这首歌：把剩余候选试完，最终兜底还在
      if (!ok && token === this.token && !this.state.playing) {
        this.nextCandidate(token, `${targetName}没有这首歌，换下一个地址`);
      }
    });
  }

  private nextCandidate(token: number, reason: string): void {
    if (token !== this.token) return;
    this.clearStartTimer();
    if (this.candidateIndex + 1 >= this.candidates.length) {
      this.handleCandidatesExhausted(token, reason);
      return;
    }
    this.candidateIndex += 1;
    console.warn('[player] 换音源 ->', this.candidateIndex, reason);
    void this.playCurrent(token);
  }

  /**
   * 当前音源的候选全部用完。
   *
   * 分三种情况兜底：
   *   1. 刚才是云端缓存命中但地址失效了 → 清掉缓存，走正常解析
   *   2. 停在「默认音源」上 → 回落到原音源
   *   3. 都不行 → 才是真的失败
   */
  private handleCandidatesExhausted(token: number, reason: string): void {
    if (token !== this.token) return;
    this.clearStartTimer();

    const origin = this.originSong;
    const failedSource = this.activeSource;

    // 云端缓存里的地址失效了：清掉它，重新走一遍正常解析
    if (this.fromCloudCache && origin) {
      this.fromCloudCache = false;
      this.playingUrl = '';
      this.playingVia = '';
      void invalidateAudio(origin);
      console.warn('[player] 云端缓存地址失效，重新解析', origin.source);
      void this.loadSource(token, origin, '');
      return;
    }

    if (origin && !this.triedOrigin && failedSource && failedSource !== origin.source) {
      this.triedOrigin = true;
      if (failedSource) markSourceFail(failedSource);
      console.warn('[player] 首选音源无候选，回落到原音源', origin.source);
      void this.loadSource(
        token,
        origin,
        `默认音源不可用，已切回${getPlatform(origin.source).name}`,
      );
      return;
    }

    // 最终提示以「第一个真实错误」为准，而不是最后那条 iTunes 试听的失败。
    // 后者会把真正原因盖掉，用户看到「iTunes 没有返回地址」根本无从下手。
    const onlyTrial =
      this.candidates.length === 1 && this.candidates[0] ? this.candidates[0].trial === true : false;
    const headline = onlyTrial
      ? '这首歌暂时没有可用音源（多为版权限制）'
      : this.firstAudioError || reason || '这首歌暂时没有可用音源（多为版权限制）';
    this.patch({
      loading: false,
      playing: false,
      error: headline,
    });
    // 换源过程里彻底失败：给个明确结论，别让用户对着转圈干等
    if (this.pendingSwitch) this.settlePendingSwitch(false);
    recordPlaybackEvent('error', headline, this.inBackground);
  }

  private handleAudioError(errCode: number, errMsg: string): void {
    const song = this.state.song;
    if (!song) return;
    const token = this.token;
    this.clearStartTimer();
    const described = describeAudioError(errCode, errMsg);
    // 本地文件被 BGM 拒了（iOS / 部分安卓机型只认网络地址）：
    // 这不是音频本身的问题，**不要消耗候选**，直接退回这条候选的在线地址。
    // 以前没有这一层，「播完一首 → 下一首命中本地文件 → 报错 → 候选耗尽」
    // 整条链就断在这儿，看起来就是「播完一首就不播了」。
    if (this.localPlaying) {
      console.info('[player] 本地文件被拒，改用在线地址', errCode, errMsg);
      this.localPlaying = false;
      this.skipLocalOnce = true;
      void this.playCurrent(token);
      return;
    }
    // 只记第一条「真实」错误：本地文件被拒不算，那只是加速手段失效。
    // 第一个地址失败的原因通常最能说明问题（白名单 / 过期 / 格式）。
    if (!this.firstAudioError) this.firstAudioError = described;
    // 还有备用地址就先换，不要一上来就弹失败
    if (this.candidateIndex + 1 < this.candidates.length) {
      this.nextCandidate(token, described);
      return;
    }
    this.handleCandidatesExhausted(token, described);
  }

  /**
   * onStop 时的兜底判断：确实停在结尾才当成「播完」。
   *
   * 主动 stop()（切歌、用户点停止）会把进度归零，拖到中间暂停也不会到结尾，
   * 所以这里不会误判。切歌过程中 loading 是 true，跳过 —— 但只跳「刚开始转圈」
   * 的那一段：loading 卡死超过 3 秒时仍然要判断，否则转圈一挂，播完的兜底就跟着失效。
   */
  private handleStoppedAtEnd(): void {
    if (this.state.loading && Date.now() - this.loadingSince < 3000) return;
    const audio = this.audio;
    if (!audio) return;
    const duration = audio.duration > 0 ? audio.duration : this.state.duration;
    if (duration <= 0) return;
    const position = audio.currentTime > 0 ? audio.currentTime : this.state.currentTime;
    if (position < duration - 1.5) return;
    this.handleEnded();
  }

  private handleEnded(): void {
    // onEnded / onStop 兜底 / 回前台补偿，三条路可能同时到达
    const now = Date.now();
    if (now - this.lastEndedAt < 1500) return;
    this.lastEndedAt = now;

    const { mode } = this.state;
    // 先如实把状态置成「没在播」。以前这里不动 playing：
    //   - 界面播完了还显示暂停键；
    //   - playCurrent 里那个看门狗看到 playing 仍是 true，不会去救。
    // loading 也一起收掉：转圈卡住时它还挡着 onStop 兜底。
    this.patch({ playing: false, loading: false, currentTime: this.state.duration });
    // 播放器已经停在结束态：下一首赋 src 之前必须先 stop 唤醒它
    this.endedPending = true;
    recordPlaybackEvent('ended', this.state.song ? this.state.song.name : '', this.inBackground);
    if (mode === 'single') {
      const song = this.state.song;
      if (!song) return;
      // BGM 播完之后再 seek(0) + play() 经常没反应（实例已经结束），
      // 所以不原地续播，直接重走一遍播放流程，靠重新赋 src 起播。
      void this.start(song, true);
      return;
    }
    if (!getSettings().autoNext) return;
    this.next(true);
  }

  /**
   * 列表预热：页面拿到歌曲列表后调用。
   *
   * 做两件事：
   *   1. 解析前几首的地址（原有逻辑），用户点歌时直接命中缓存；
   *   2. 后台真加载探测每首在各平台的时长，挑出最长的那版标记为「准备完毕」。
   *
   * 探测是串行的、静音的，不会抢当前播放的网络，也不会发出声音。
   */
  preload(songs: readonly Song[], limit = PRELOAD_LIST_SIZE): void {
    if (songs.length === 0) return;
    const token = this.preloadToken;
    void preloadList(songs, limit, () => token === this.preloadToken);
    // 新一批列表进来：先清掉上一批还没探测的排队任务，避免旧任务占网络，
    // 再把这批歌排进探测队列（已探测好的结果会保留）。
    resetPrewarm();
    prewarmList(songs, limit);
  }

  /**
   * 队列里「接下来要放的几首」，最多 ahead 首。
   *
   * 循环模式下会从尾部绕回开头，所以「下一首」永远有定义；
   * 顺序模式到尾部就没有了（播完即停，不需要再备）。
   */
  private upcomingSongs(ahead: number): Song[] {
    const { queue, index, mode } = this.state;
    if (queue.length === 0) return [];
    const out: Song[] = [];
    if (mode === 'shuffle') {
      queue.forEach((item, i) => {
        if (i !== index && out.length < ahead) out.push(item);
      });
      return out;
    }
    for (let step = 1; step <= queue.length && out.length < ahead; step += 1) {
      let cursor = index + step;
      if (cursor >= queue.length) {
        if (mode === 'order') break;
        cursor -= queue.length;
      }
      if (cursor === index) break;
      const song = queue[cursor];
      if (song) out.push(song);
    }
    return out;
  }

  /**
   * 把后面几首的音频**整首**下到本地（v0.7.6 重做）。
   *
   * 0.7.5 的写法是「起播时算一次下一首，候选没就绪就直接 return」——
   * 而那一刻下一首的候选通常还没解析出来（解析是异步的），所以这个函数
   * 实际上几乎从不生效：文件从来没下过，切歌自然还是现拉网络。
   *
   * 现在改成「泵」：不假设自己只在某一个时刻被调用，而是在每次
   * 候选就绪、每次补粮循环、每次起播后都来泵一次 —— 谁先就绪就先下谁，
   * 已经有文件的跳过。这样既不会漏，也不会重复下载（preloadFile 自带去重）。
   */
  private pumpFiles(): void {
    if (this.inBackground) return;
    // 当前这首还在起播：带宽先让给它，等 onPlay 之后再下后面的
    if (this.state.loading) return;
    const targets = this.upcomingSongs(FILE_PRELOAD_AHEAD);
    targets.forEach((song) => {
      if (peekFile(song)) return;
      const cands = peekCandidates(song) ?? peekCandidatesLoose(song);
      if (!cands) return;
      // 优先完整版（探测出的最长版本最可靠），实在只有试听也先下着
      const prewarmed = getPrewarmResult(song);
      const best = prewarmed && prewarmed.ready ? prewarmed.best : null;
      const url =
        (best && best.url) ||
        cands.find((c) => c.url && c.trial !== true)?.url ||
        cands.find((c) => c.url)?.url ||
        '';
      if (url) preloadFile(song, url);
    });
  }

  /**
   * 备好队列里接下来的几首（只解析地址，不下载文件）。
   *
   * 一开始解析当前歌就调用（不等出声），这样用户听很久之后，
   * 后面几首的地址早就就绪，切歌能立刻起播。
   *
   * 注意：`resolveCandidates` 只是按模板拼地址，**不发任何网络请求**，
   * 所以这一步在后台同样能跑（以前「后台跳过预热」其实没必要，
   * 真正的联网动作只有云端缓存和跨源搜索，那两处单独处理了）。
   */
  private preloadNext(): void {
    const { queue, index, mode } = this.state;
    if (queue.length <= 1) return;

    // 随机模式下下一首不确定，把其它歌都备上
    if (mode === 'shuffle') {
      const others = queue.filter((_, i) => i !== index);
      void preloadList(others, PRELOAD_NEXT_SIZE).then(() => {
        if (!this.inBackground) this.pumpFiles();
      });
      return;
    }

    // 循环模式会绕回开头接着备，但不再重复塞同一首
    const upcoming = this.upcomingSongs(PRELOAD_NEXT_SIZE);
    if (upcoming.length === 0) return;
    void preloadList(upcoming, upcoming.length).then(() => {
      // 下载整首只在后台不做（后台会被挂起），解析地址照做
      if (!this.inBackground) this.pumpFiles();
    });
  }

  /** 播放一首歌；传入队列时同步更新播放列表 */
  playSong(song: Song, queue?: Song[]): void {
    const list = queue && queue.length > 0 ? queue : [song];
    const index = Math.max(
      0,
      list.findIndex((item) => item.id === song.id && item.source === song.source),
    );
    this.patch({ queue: list, index });
    // 用户点了这首：让它插队优先探测，尽快「准备完毕」
    prewarmPriority(song);
    // start() 内部会顺手预热队列里接下来的几首，这里不用再备一遍
    void this.start(song, true);
  }

  playQueue(queue: Song[], index: number): void {
    if (queue.length === 0) return;
    const safeIndex = Math.min(Math.max(index, 0), queue.length - 1);
    const song = queue[safeIndex];
    if (!song) return;
    this.patch({ queue, index: safeIndex });
    prewarmPriority(song);
    void this.start(song, true);
  }

  /**
   * 用户点「检测连通」：跑一次轻量连通检测。
   *
   * 音源加载失败时，界面会自动弹出「是否检测连通？」。用户点了这里，
   * 就去看看到底是「网络 / 接口断了」还是「这首歌本身没音源」：
   *   - 连通失败 → 提示重连（connectivity = 'fail'）
   *   - 连通正常 → 说明网络没问题，是这首歌的问题（connectivity = 'ok'）
   * 检测期间把状态置为 checking，界面显示「正在检测…」。
   */
  async checkConnectivity(): Promise<void> {
    if (this.state.connectivity === 'checking') return;
    this.patch({ connectivity: 'checking', connectivityNote: '正在检测连通…' });
    try {
      const result = await runConnectivityCheck();
      // 检测完就复位成 idle：检测结果只是「给用户看一眼」，
      // 不该一直挂在界面上。以前检测成功会停在 'ok'，界面就一直显示
      // 「连通正常」，用户以为按钮没反应、也没法再点一次。
      this.patch({
        connectivity: 'idle',
        connectivityNote: result.message,
      });
      if (!result.ok) {
        wx.showToast({ title: '连通失败，请重连', icon: 'none' });
      }
    } catch (error) {
      console.warn('[player] 连通检测失败', error);
      this.patch({
        connectivity: 'idle',
        connectivityNote: '检测过程出错，请重连后再试',
      });
      wx.showToast({ title: '连通失败，请重连', icon: 'none' });
    }
  }

  /**
   * 用户点「重连」：清掉检测结果，重新解析并播放当前这首歌。
   *
   * 重连要花几秒（换音源 + 重新解析），所以先把状态置为 reconnecting，
   * 界面立刻显示「正在重连…」，用户知道点了有反应，不会以为按钮坏了。
   * 重连结束后由 start() 把状态复位。
   */
  reconnect(): void {
    this.patch({
      connectivity: 'reconnecting',
      connectivityNote: '正在重连…',
      error: '',
      loading: true,
      durationNote: '正在重连…',
    });
    this.retry();
  }

  /**
   * 用户点「重试」：清掉候选缓存和云端缓存，重新完整解析一遍。
   *
   * 0.6.1 改进：如果上一次是「所有音源都失败」，重试时直接换到下一个音源，
   * 而不是把同一个已经死掉的音源再问一遍 —— 那正是「重试还是失败」的原因。
   */
  retry(): void {
    const song = this.state.song;
    if (!song) return;
    invalidateCandidates(song);
    // 云端缓存里那条地址已经播不出来了，不清掉下次还会命中同一个坏地址
    void invalidateAudio(song);

    // 上次彻底失败：换一个音源再试，别在原地打转
    if (this.state.error) {
      const next = this.nextSourceKey(this.activeSource ?? song.source);
      if (next && next !== song.source) {
        void this.start(song, true, next);
        return;
      }
    }
    void this.start(song, true);
  }

  /**
   * 用户手动换音源（播放页点音源标签）。
   *
   * 传 null 表示「自动」：清掉手动指定，回到正常解析顺序。
   * 传具体音源：清掉这首歌的候选缓存，直接去那个音源上找同一首歌。
   *
   * 0.8.1 修正「说了却没换」：以前这里同步弹「换到 XX」，
   * 但 start() 是异步的 —— 解析要几秒、还可能找不到而回退，
   * 用户看到的就是「提示已切换、歌却没变」。现在：
   *   1. 点下去只压一个「待确认」，把界面切到加载态（转圈）；
   *   2. 这一步不赋新 src、不 stop，原音源继续出声，用户知道还在播；
   *   3. 真正切到目标音源并出声后，由 onPlay 弹「已换到 XX」；
   *   4. 找不到 / 失败则明确提示「没换成，继续用原来的」。
   */
  switchSource(target: PlatformKey | null): void {
    const song = this.state.song;
    if (!song) {
      wx.showToast({ title: '先播放一首歌', icon: 'none' });
      return;
    }
    if (!target) {
      // 「自动」是本地状态切换，不涉及网络，可以立刻确认
      this.clearPendingSwitch();
      this.forcedSource = null;
      invalidateCandidates(song);
      void this.start(song, true, null);
      wx.showToast({ title: '已恢复自动选音源', icon: 'none' });
      return;
    }
    if (target === this.activeSource && !this.state.error) {
      wx.showToast({ title: `正在用${getPlatform(target).name}`, icon: 'none' });
      return;
    }

    const from = this.activeSource ?? song.source;
    // 只压待确认，不弹成功提示。解析期间原音源继续播，界面转圈。
    this.pendingSwitch = { target, from, at: Date.now() };
    if (this.switchToastTimer) clearTimeout(this.switchToastTimer);
    this.switchToastTimer = setTimeout(() => {
      // 8 秒还没等到出声也没有失败回调：别让提示憋到下一次换源
      if (this.pendingSwitch && this.pendingSwitch.target === target) {
        this.settlePendingSwitch(false);
      }
    }, 8000);

    this.patch({ loading: true, durationNote: `正在换到${getPlatform(target).name}…` });
    invalidateCandidates(song);
    void this.start(song, true, target);
  }

  /** 清掉换源的待确认状态与兜底闹钟（不弹任何提示） */
  private clearPendingSwitch(): void {
    this.pendingSwitch = null;
    if (this.switchToastTimer) {
      clearTimeout(this.switchToastTimer);
      this.switchToastTimer = null;
    }
  }

  /**
   * 换源结果落地：只有走到这里才给用户结论，绝不在解析前报喜。
   * ok=true 的调用点只放在真正出声（onPlay）之后。
   */
  private settlePendingSwitch(ok: boolean): void {
    const pending = this.pendingSwitch;
    if (!pending) return;
    this.clearPendingSwitch();
    const name = getPlatform(pending.target).name;
    if (ok) {
      wx.showToast({ title: `已换到${name}`, icon: 'none' });
    } else {
      const fallback = pending.from ? getPlatform(pending.from).name : '原来的';
      wx.showToast({ title: `${name}没找到同一首歌，继续用${fallback}`, icon: 'none' });
    }
  }

  /** 当前实际在用的音源（界面展示用） */
  currentSource(): PlatformKey | null {
    return this.activeSource ?? this.state.actualSource ?? this.state.song?.source ?? null;
  }

  /** 按固定顺序找下一个音源，用于「重试时换源」 */
  private nextSourceKey(from: PlatformKey): PlatformKey | null {
    const keys = PLATFORMS.map((item) => item.key);
    const index = keys.indexOf(from);
    if (index < 0) return keys[0] ?? null;
    return keys[(index + 1) % keys.length] ?? null;
  }

  toggle(): void {
    const { song, playing, error } = this.state;
    if (!song) return;
    if (error) {
      this.retry();
      return;
    }
    const audio = this.audio;
    if (!audio || !audio.src) {
      void this.start(song, true);
      return;
    }
    if (playing) {
      // 主动暂停：把「末尾兜底」一起撤掉，否则停在最后一秒附近会被它判成播完、自动切歌
      this.clearEndTimer();
      audio.pause();
      return;
    }
    // 已经播到结尾了：BGM 停在结束态，对 play() 基本没反应。
    // 这时别原地「播放」，按用户的真实意图处理 —— 自动下一首开着就接下一首，
    // 关着就把这首重放一遍（重放也要重新赋 src，见 playCurrent 的 endedPending）。
    const duration = audio.duration > 0 ? audio.duration : this.state.duration;
    if (duration > 0 && audio.currentTime >= duration - 1) {
      if (getSettings().autoNext) {
        this.next();
        return;
      }
      void this.start(song, true);
      return;
    }
    // 普通「从暂停继续」：只补一次 play()。
    //
    // **不要**在这里挂起播看门狗 —— 看门狗是为「赋了新 src 却没出声」设计的，
    // 它会 stop 再重赋一遍地址（从头播）。用在恢复播放上就是：
    // 点一下 → 转圈 → 整首重放。这正是「暂停后再点就出问题」的原因。
    this.resumeAt = Date.now();
    // 乐观一点：先把按钮切成暂停态，别让用户觉得点了没反应。
    // 真没起来的话，2 秒后由下面的检查改回来。
    this.patch({ playing: true, loading: false });
    try {
      audio.play();
    } catch (error) {
      console.warn('[player] 恢复播放失败', error);
      this.patch({ playing: false });
      return;
    }
    setTimeout(() => {
      // 期间用户又点了暂停 / 换了歌 → 不归我们管了
      if (Date.now() - this.resumeAt < 1800) return;
      const current = this.audio;
      if (!current || !current.paused) return;
      if (!this.state.playing) return;
      console.info('[player] 恢复播放没出声，状态改回暂停');
      this.patch({ playing: false });
    }, 2000);
  }

  next(auto = false): void {
    const { queue, index, mode } = this.state;
    if (queue.length === 0) return;

    // 真机上「点下一首」和系统的 onNext 回调（锁屏 / 浮窗按钮）有时会
    // 在几十毫秒内各来一次，两次叠加刚好把 index 推进两格、或者一进一退
    // 看起来像「没变」。这里做个短防抖：200ms 内的重复调用只认第一次。
    // 自动续播（auto=true）不走防抖，避免两次正常的播完事件被误吞。
    const now = Date.now();
    if (!auto && now - this.lastManualSwitch < 200) return;
    this.lastManualSwitch = now;

    let nextIndex = index + 1;
    if (mode === 'shuffle' && queue.length > 1) {
      do {
        nextIndex = Math.floor(Math.random() * queue.length);
      } while (nextIndex === index);
    } else if (nextIndex >= queue.length) {
      if (mode === 'order' && auto) {
        this.patch({ playing: false, currentTime: this.state.duration });
        return;
      }
      nextIndex = 0;
    }

    // 只有一首歌时，绕回自己没有意义：重新从头播一遍，给用户明确反馈。
    if (queue.length === 1) {
      const only = queue[0];
      console.info('[player] 下一首：队列仅 1 首，重播当前歌曲', only ? only.name : '');
      if (only) void this.start(only, true);
      return;
    }

    const song = queue[nextIndex];
    if (!song) return;
    console.info(
      '[player] 下一首', auto ? '(自动)' : '(手动)',
      `${index} → ${nextIndex}`,
      song.name,
      '共', queue.length, '首', '模式', mode,
    );
    // 立即同步 index 和 song：不依赖 start() 里的异步 patch，
    // 真机上 start() 的传播偶尔会被系统媒体回调打断，界面就停在旧歌。
    this.patch({ index: nextIndex, song });
    void this.start(song, true);
  }

  prev(): void {
    const { queue, index } = this.state;
    if (queue.length === 0) return;
    // 和 next() 同样的防抖：系统媒体回调 + 手动点击叠加时会连跳。
    const now = Date.now();
    if (now - this.lastManualSwitch < 200) return;
    this.lastManualSwitch = now;
    // 后台（锁屏 / 浮窗）点「上一首」：seek 那套在后台基本不生效，
    // 用户想要的也是「回上一首」，所以直接切歌。
    if (!this.inBackground && this.state.currentTime > 3) {
      this.seek(0);
      return;
    }
    const prevIndex = index <= 0 ? queue.length - 1 : index - 1;
    const song = queue[prevIndex];
    if (!song) return;
    console.info('[player] 上一首', `${index} → ${prevIndex}`, song.name, '共', queue.length, '首');
    this.patch({ index: prevIndex, song });
    void this.start(song, true);
  }

  seek(seconds: number): void {
    const audio = this.audio;
    const duration = this.state.duration;
    const target = duration > 0 ? Math.min(Math.max(seconds, 0), duration) : Math.max(seconds, 0);
    this.patch({ currentTime: target });
    if (audio) {
      this.seeking = true;
      audio.seek(target);
      setTimeout(() => {
        this.seeking = false;
      }, 320);
    }
  }

  setMode(mode: PlayMode): void {
    this.patch({ mode });
    saveSettings({ playMode: mode });
  }

  stop(): void {
    this.token += 1;
    this.clearStartTimer();
    this.clearEndTimer();
    this.trialPlaying = false;
    this.pendingSeek = 0;
    // 用户主动停止：audio.stop() 会触发 onStop，如果此时进度正好在结尾附近，
    // 会被「播完兜底」误判成自动播完、又接着放下一首。
    // 借用播完去重的时间戳把它挡掉，用户点停止就该真的停。
    this.lastEndedAt = Date.now();
    if (this.audio) this.audio.stop();
    this.patch({ playing: false, loading: false, currentTime: 0, actualSource: null });
    // 用户主动停了，就别再提示「继续上次播放」
    clearResume();
  }

  destroy(): void {
    this.token += 1;
    this.clearStartTimer();
    this.clearEndTimer();
    this.stopPreloadLoop();
    // BGM 是全局单例，没有 destroy()：stop() 会停播，并收起锁屏控制和微信浮窗。
    // 也不能把 this.audio 置空 —— 下次 ensureAudio 拿到的还是同一个对象，
    // 置空只会让事件被重复绑定。
    if (this.audio) this.audio.stop();
  }
}

export const player = new PlayerService();
