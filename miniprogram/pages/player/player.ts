import { player } from '../../services/player';
import { isFavoriteCached, toggleFavoriteCloud } from '../../services/favorites';
import { formatDuration, formatPosition } from '../../utils/format';
import { getLayout, invalidateLayout } from '../../utils/layout';
import { activeLineIndex, fetchLyric, type LyricLine } from '../../utils/lyric';
import { getPlatform, PLATFORMS } from '../../utils/platforms';
import { readResume, type ResumeState } from '../../utils/resume';
import type { PlayMode, PlayerSnapshot, PlatformKey, Song } from '../../utils/types';
import { toSongViews, type SongView } from '../../utils/view';

/** 换源面板里的一行 */
interface SourceOption {
  key: PlatformKey | null;
  name: string;
  badge: string;
  color: string;
  /** 当前正在用的音源 */
  active: boolean;
  /** 这首歌原本的音源 */
  origin: boolean;
}

const MODE_LABEL: Record<PlayMode, string> = {
  order: '顺序播放',
  loop: '列表循环',
  single: '单曲循环',
  shuffle: '随机播放',
};

const MODE_ORDER: readonly PlayMode[] = ['loop', 'single', 'shuffle', 'order'];

/** 歌词行高（rpx），滚动定位要用 */
const LYRIC_LINE_HEIGHT = 64;

interface PlayerData {
  statusBarHeight: number;
  /** 右上角胶囊占用宽度，头部右侧要让开 */
  capsuleRight: number;
  /** 底部安全区 px */
  safeBottom: number;
  isSmall: boolean;
  isLandscape: boolean;
  /** 低端机：关掉大范围模糊 */
  cheap: boolean;
  item: SongView | null;
  coverFailed: boolean;
  playing: boolean;
  loading: boolean;
  sliderValue: number;
  durationSeconds: number;
  currentText: string;
  durationText: string;
  modeLabel: string;
  favorited: boolean;
  platformName: string;
  /** 实际音源与原歌曲音源不一致（默认音源解析失败后换源） */
  sourceSwitched: boolean;
  /** 时长校验提示，空串表示无异常 */
  durationNote: string;
  /** 当前版本疑似片段（不到 40 秒），显示「可能不是完整版」提示 */
  shortMusic: boolean;
  /** 音源加载失败后的连通检测状态 */
  connectivity: 'idle' | 'checking' | 'ok' | 'fail' | 'reconnecting';
  /** 连通检测的说明文字 */
  connectivityNote: string;
  queue: SongView[];
  queueIndex: number;
  queueCount: number;
  showQueue: boolean;
  error: string;
  /** 歌词 */
  lyricLines: LyricLine[];
  lyricActive: number;
  lyricLoading: boolean;
  /** 全屏歌词是否展开 */
  showLyric: boolean;
  /** 全屏歌词滚动位置（px） */
  lyricScrollTop: number;
  /** 全屏歌词可视高度（px） */
  lyricViewHeight: number;
  /** 换源面板 */
  showSource: boolean;
  sourceOptions: SourceOption[];
  /** 上次听到哪：非空时顶部显示「继续上次播放」提示条 */
  resumeTip: string;
}

Page({
  data: {
    statusBarHeight: 20,
    capsuleRight: 96,
    safeBottom: 0,
    isSmall: false,
    isLandscape: false,
    cheap: false,
    item: null as SongView | null,
    coverFailed: false,
    playing: false,
    loading: false,
    sliderValue: 0,
    durationSeconds: 0,
    currentText: '00:00',
    durationText: '00:00',
    modeLabel: '列表循环',
    favorited: false,
    platformName: '',
    sourceSwitched: false,
    durationNote: '',
    shortMusic: false,
    connectivity: 'idle',
    connectivityNote: '',
    queue: [] as SongView[],
    queueIndex: 0,
    queueCount: 0,
    showQueue: false,
    error: '',
    lyricLines: [] as LyricLine[],
    lyricActive: -1,
    lyricLoading: false,
    showLyric: false,
    lyricScrollTop: 0,
    lyricViewHeight: 400,
    showSource: false,
    sourceOptions: [] as SourceOption[],
    resumeTip: '',
  } as PlayerData,

  seeking: false,
  queueSignature: '',
  /** 收藏请求进行中，防止连点重复提交 */
  favoriting: false,
  unsubscribe: null as (() => void) | null,
  resizeHandler: null as (() => void) | null,
  /** 当前歌词属于哪首歌，避免切歌后旧请求把歌词写回来 */
  lyricKey: '',
  lyricToken: 0,
  /** 上一次滚动到的行，避免每帧都 setData */
  lastScrollLine: -2,
  /** 上次的播放进度，用户点「继续」时用 */
  resumeState: null as ResumeState | null,

  onLoad(query: Record<string, string | undefined>) {
    this.applyLayout();
    this.setData({ showQueue: query.queue === '1' });

    if (typeof wx.onWindowResize === 'function') {
      this.resizeHandler = () => {
        invalidateLayout();
        this.applyLayout();
      };
      wx.onWindowResize(this.resizeHandler);
    }

    this.unsubscribe = player.subscribe((snapshot) => {
      this.applySnapshot(snapshot);
    });

    // 上次退出时听到一半：顶部给一条「继续上次播放」，点了跳回那一秒。
    // 只在播放器还是空的时候提示，否则会打断用户正在听的歌。
    const resume = readResume();
    if (resume && !player.getSnapshot().song) {
      this.resumeState = resume;
      this.setData({
        resumeTip: `上次听到《${resume.song.name}》${formatPosition(resume.position)}`,
      });
    }
  },

  applyLayout(): void {
    const layout = getLayout();
    // 全屏歌词的可视高度：屏幕高度减去上下留白，用来算居中滚动位置
    let viewHeight = 400;
    try {
      const info = wx.getSystemInfoSync();
      viewHeight = Math.max(200, Math.round(info.windowHeight * 0.62));
    } catch (error) {
      console.warn('[player] 读取屏幕高度失败', error);
    }
    this.setData({
      statusBarHeight: layout.statusBarHeight,
      capsuleRight: layout.capsuleWidth,
      safeBottom: layout.safeBottom,
      isSmall: layout.isSmall,
      isLandscape: layout.isLandscape,
      cheap: layout.lowEnd,
      lyricViewHeight: viewHeight,
    });
  },

  onUnload() {
    if (this.resizeHandler && typeof wx.offWindowResize === 'function') {
      wx.offWindowResize(this.resizeHandler);
    }
    this.resizeHandler = null;
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  },

  applySnapshot(snapshot: PlayerSnapshot): void {
    const song = snapshot.song;
    // 实际在播的音源可能和歌曲自带的音源不同：默认音源解析失败时会换源，
    // 界面必须如实告诉用户，否则歌单里明明是网易云的歌，播的却是别家。
    const actualSource = snapshot.actualSource ?? song?.source ?? null;

    const patch: Partial<PlayerData> = {
      playing: snapshot.playing,
      loading: snapshot.loading,
      durationSeconds: Math.max(0, Math.round(snapshot.duration)),
      durationText: formatDuration(snapshot.duration),
      modeLabel: MODE_LABEL[snapshot.mode],
      queueIndex: snapshot.index,
      queueCount: snapshot.queue.length,
      error: snapshot.error,
      platformName: actualSource ? getPlatform(actualSource).name : '',
      sourceSwitched: !!song && !!actualSource && actualSource !== song.source,
      durationNote: snapshot.durationNote,
      // 片段提示条自己会写完整文案，这里只传开关，避免同一句话在页面上出现两遍
      shortMusic: snapshot.shortMusic,
      connectivity: snapshot.connectivity,
      connectivityNote: snapshot.connectivityNote,
    };

    if (!this.seeking) {
      patch.sliderValue = Math.max(0, snapshot.currentTime);
      patch.currentText = formatPosition(snapshot.currentTime);
    }

    const current = this.data.item;
    const sameSong =
      current !== null &&
      song !== null &&
      current.id === song.id &&
      current.source === song.source;

    if (!sameSong) {
      const item = song ? toSongViews([song])[0] ?? null : null;
      patch.item = item;
      patch.coverFailed = false;
      patch.favorited = item ? isFavoriteCached(item) : false;
      patch.sliderValue = 0;
      patch.currentText = '00:00';
    }

    const signature = snapshot.queue.map((songItem) => `${songItem.source}-${songItem.id}`).join(',');
    if (signature !== this.queueSignature) {
      this.queueSignature = signature;
      patch.queue = toSongViews(snapshot.queue);
    }

    this.setData(patch);

    // 换源面板开着时，跟着实际音源刷新选中状态
    if (this.data.showSource) {
      this.setData({ sourceOptions: this.buildSourceOptions(song, actualSource) });
    }

    // 切歌了就换歌词
    if (song) {
      const key = `${song.source}-${song.id}`;
      if (key !== this.lyricKey) {
        this.lyricKey = key;
        this.lastScrollLine = -2;
        void this.loadLyric(song);
      }
    } else if (this.lyricKey) {
      this.lyricKey = '';
      this.setData({ lyricLines: [], lyricActive: -1, lyricLoading: false });
    }

    // 跟着进度高亮歌词
    this.syncLyric(snapshot.currentTime);
  },

  /** 拉取当前歌曲的歌词 */
  async loadLyric(song: Song): Promise<void> {
    const token = (this.lyricToken += 1);
    this.setData({ lyricLines: [], lyricActive: -1, lyricLoading: true });
    try {
      const lines = await fetchLyric(song);
      if (token !== this.lyricToken) return;
      this.setData({ lyricLines: lines, lyricLoading: false });
      this.syncLyric(player.getSnapshot().currentTime);
    } catch (error) {
      if (token !== this.lyricToken) return;
      console.warn('[player] 歌词加载失败', error);
      this.setData({ lyricLines: [], lyricLoading: false });
    }
  },

  /** 根据播放进度更新高亮行，并滚动到中间 */
  syncLyric(currentTime: number): void {
    const lines = this.data.lyricLines;
    if (lines.length === 0) return;
    const index = activeLineIndex(lines, currentTime);
    if (index === this.data.lyricActive) return;

    const patch: Partial<PlayerData> = { lyricActive: index };
    if (this.data.showLyric && index !== this.lastScrollLine) {
      this.lastScrollLine = index;
      patch.lyricScrollTop = this.scrollTopOf(index);
    }
    this.setData(patch);
  },

  /** 让第 index 句停在可视区正中间 */
  scrollTopOf(index: number): number {
    if (index < 0) return 0;
    // rpx -> px：750rpx 等于屏幕宽度
    let ratio = 0.5;
    try {
      const info = wx.getSystemInfoSync();
      ratio = info.windowWidth / 750;
    } catch (error) {
      ratio = 0.5;
    }
    const lineHeight = LYRIC_LINE_HEIGHT * ratio;
    // 列表上下各有一段留白（.lyric-full__pad），它把第一句也推到中间，
    // 所以滚动位置要把这段留白一起算进去，否则当前句会偏到屏幕上方。
    const pad = this.data.lyricViewHeight * 0.4;
    const center = this.data.lyricViewHeight / 2;
    return Math.max(0, Math.round(pad + index * lineHeight - center + lineHeight / 2));
  },

  onBack(): void {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
      return;
    }
    wx.switchTab({ url: '/pages/index/index' });
  },

  onToggle(): void {
    player.toggle();
  },

  onPrev(): void {
    player.prev();
  },

  onNext(): void {
    player.next();
  },

  onMode(): void {
    const current = MODE_ORDER.indexOf(player.getSnapshot().mode);
    const next = MODE_ORDER[(current + 1) % MODE_ORDER.length] ?? 'loop';
    player.setMode(next);
    this.setData({ modeLabel: MODE_LABEL[next] });
    wx.showToast({ title: MODE_LABEL[next], icon: 'none' });
  },

  onSeeking(event: WechatMiniprogram.CustomEvent<{ value: number }>): void {
    this.seeking = true;
    this.setData({
      sliderValue: event.detail.value,
      currentText: formatPosition(event.detail.value),
    });
  },

  onSeek(event: WechatMiniprogram.CustomEvent<{ value: number }>): void {
    this.seeking = false;
    player.seek(event.detail.value);
    this.setData({
      sliderValue: event.detail.value,
      currentText: formatPosition(event.detail.value),
    });
    this.syncLyric(event.detail.value);
  },

  /** 收藏：先在本机立刻响应，再尝试同步到云端 */
  async onFavorite(): Promise<void> {
    const item = this.data.item;
    if (!item) {
      wx.showToast({ title: '先播放一首歌', icon: 'none' });
      return;
    }
    // 防止连点：收藏是网络操作，连点会同时发好几条请求
    if (this.favoriting) return;
    this.favoriting = true;

    // 先按本机状态翻转一次，爱心立刻有反应，不用等网络
    const optimistic = !this.data.favorited;
    this.setData({ favorited: optimistic });

    try {
      const added = await toggleFavoriteCloud(item);
      this.setData({ favorited: added });
      wx.showToast({ title: added ? '已收藏' : '已取消收藏', icon: 'none' });
    } catch (error) {
      console.warn('[player] 收藏失败', error);
      // 云端失败时保留本机结果，不让爱心白点一下
      const message = error instanceof Error ? error.message : '收藏没保存成功，请稍后再试';
      wx.showToast({ title: message, icon: 'none' });
    } finally {
      this.favoriting = false;
    }
  },

  /** 点唱片 / 点歌词区：展开全屏歌词 */
  onOpenLyric(): void {
    if (!this.data.item) return;
    const index = this.data.lyricActive;
    this.lastScrollLine = index;
    this.setData({
      showLyric: true,
      lyricScrollTop: this.scrollTopOf(index),
    });
    // 大屏刚打开时 scroll-view 还没量好高度，等一帧再滚一次，
    // 保证当前句一打开就落在屏幕中间，而不是停在顶部。
    setTimeout(() => {
      if (!this.data.showLyric) return;
      const active = this.data.lyricActive;
      this.lastScrollLine = active;
      this.setData({ lyricScrollTop: this.scrollTopOf(active) });
    }, 60);
  },

  onCloseLyric(): void {
    this.setData({ showLyric: false });
  },

  /** 全屏歌词里点某一句：跳到那句的时间 */
  onLyricTap(event: WechatMiniprogram.BaseEvent): void {
    const index = Number(event.currentTarget.dataset.li);
    const line = this.data.lyricLines[index];
    if (!line) return;
    player.seek(line.time);
    this.setData({ lyricActive: index, sliderValue: line.time, currentText: formatPosition(line.time) });
  },

  onQueue(): void {
    this.setData({ showQueue: true });
  },

  onCloseQueue(): void {
    this.setData({ showQueue: false });
  },

  onSelectQueue(event: WechatMiniprogram.BaseEvent): void {
    const index = Number(event.currentTarget.dataset.qi);
    const queue = this.data.queue;
    if (!queue[index]) return;
    player.playQueue(queue, index);
  },

  onCoverError(): void {
    this.setData({ coverFailed: true });
  },

  /** 生成换源面板的选项：自动 + 五个音源 */
  buildSourceOptions(
    song: Song | null,
    actualSource: PlatformKey | null,
  ): SourceOption[] {
    const current = actualSource ?? song?.source ?? null;
    const options: SourceOption[] = [
      {
        key: null,
        name: '自动选择',
        badge: '自',
        color: '#6fc9d6',
        active: false,
        origin: false,
      },
    ];
    PLATFORMS.forEach((item) => {
      options.push({
        key: item.key,
        name: item.name,
        badge: item.badge,
        color: item.color,
        active: item.key === current,
        origin: !!song && item.key === song.source,
      });
    });
    return options;
  },

  /** 点底部音源标签：打开换源面板 */
  onOpenSource(): void {
    if (!this.data.item) {
      wx.showToast({ title: '先播放一首歌', icon: 'none' });
      return;
    }
    const snapshot = player.getSnapshot();
    this.setData({
      showSource: true,
      sourceOptions: this.buildSourceOptions(snapshot.song, snapshot.actualSource),
    });
  },

  onCloseSource(): void {
    this.setData({ showSource: false });
  },

  /** 选一个音源：立刻换过去重播这首歌 */
  onPickSource(event: WechatMiniprogram.BaseEvent): void {
    const key = String(event.currentTarget.dataset.key || '');
    const target = key ? (key as PlatformKey) : null;
    this.setData({ showSource: false });
    player.switchSource(target);
  },

  onRetry(): void {
    if (!this.data.item) return;
    // 清掉候选缓存重新解析，而不是把同一个死链再喂给播放器
    player.retry();
  },

  /** 点「检测连通」：跑一次轻量连通检测，失败会提示重连 */
  onCheckConnectivity(): void {
    void player.checkConnectivity();
  },

  /** 点「重连」：清掉检测结果，重新解析并播放当前这首歌 */
  onReconnect(): void {
    player.reconnect();
  },

  /** 点「继续」：跳回上次听到的那一秒，队列也一起恢复 */
  onResume(): void {
    const state = this.resumeState;
    this.resumeState = null;
    this.setData({ resumeTip: '' });
    if (!state) return;
    player.resumeFrom(state.song, state.position, state.queue, state.index);
    wx.showToast({ title: `从 ${formatPosition(state.position)} 接着听`, icon: 'none' });
  },

  /** 点「从头听」：清掉上次的进度，下次不再提示 */
  onResumeDismiss(): void {
    this.resumeState = null;
    this.setData({ resumeTip: '' });
    player.discardResume();
  },

  noop(): void {
    // 阻止面板内的点击穿透到遮罩
  },
});
