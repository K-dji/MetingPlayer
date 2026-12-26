import { SEARCH_MAX_PAGE, SEARCH_PAGE_SIZE } from '../../config/env';
import { player } from '../../services/player';
import { parseSearchIntent } from '../../utils/ai';
import { bestKnownDuration } from '../../utils/duration';
import { formatDuration } from '../../utils/format';
import { searchAcrossSources, searchSongs } from '../../utils/meting';
import { isPlatformKey } from '../../utils/platforms';
import { onPrewarmUpdate } from '../../utils/prewarm';
import { errorMessage } from '../../utils/request';
import {
  clearSearchHistory,
  getSearchHistory,
  pushSearchHistory,
} from '../../utils/storage';
import { applyCurrentChrome, themeClass } from '../../utils/theme';
import type { PlatformKey, PlayerSnapshot, Song } from '../../utils/types';
import {
  gradientOfName,
  toSongView,
  toSongViews,
  type SongView,
} from '../../utils/view';

type SourceKey = 'all' | PlatformKey;
type TabKey = 'all' | 'song' | 'artist';

interface SourceItem {
  key: SourceKey;
  label: string;
}

interface TabItem {
  key: TabKey;
  label: string;
}

interface ArtistCard {
  key: string;
  name: string;
  count: number;
  initial: string;
  coverStyle: string;
  cover: string;
  source: PlatformKey;
}

interface SearchData {
  themeClass: string;
  keyword: string;
  source: SourceKey;
  activeTab: TabKey;
  sources: SourceItem[];
  tabs: TabItem[];
  songs: SongView[];
  artists: ArtistCard[];
  hot: string[];
  history: string[];
  /** AI 找歌的示例句子 */
  aiExamples: string[];
  loading: boolean;
  loadingMore: boolean;
  aiLoading: boolean;
  searched: boolean;
  hasMore: boolean;
  page: number;
  error: string;
  showDrawer: boolean;
  /** AI 找歌的结果说明条：空串表示这次不是 AI 搜的 */
  aiNote: string;
  /** AI 这次实际用到的候选关键词 */
  aiKeywords: string[];
  playerItem: SongView | null;
  playerKey: string;
  playerPlaying: boolean;
  playerLoading: boolean;
  playerProgress: number;
  queueCount: number;
}

const HOT_KEYWORDS: readonly string[] = [
  '周杰伦',
  '林俊杰',
  '五月天',
  'City Pop',
  '说唱',
  '钢琴',
  '陈奕迅',
  '宇多田ヒカル',
];

const SOURCES: SourceItem[] = [
  { key: 'all', label: '全部音源' },
  { key: 'netease', label: '网易云' },
  { key: 'tencent', label: 'QQ 音乐' },
  { key: 'kugou', label: '酷狗' },
  { key: 'kuwo', label: '酷我' },
  { key: 'migu', label: '咪咕' },
];

const TABS: TabItem[] = [
  { key: 'all', label: '综合' },
  { key: 'song', label: '单曲' },
  { key: 'artist', label: '艺人' },
];

/**
 * AI 找歌的示例句子。
 *
 * 只写「说不清」的需求：场景、心情、风格。
 * 写歌手名反而会让人以为 AI 只能搜歌手，那就白做了。
 */
const AI_EXAMPLES: readonly string[] = [
  '适合跑步的英文歌',
  '想听点安静的钢琴',
  '下雨天适合听的歌',
  '写作业时听的轻音乐',
];

/**
 * 「全部音源」实际并发查询的平台。
 *
 * 酷狗排第一：它免费曲目最多，也是用户设的默认音源。
 * 之前这里少了 kugou，所以「全部音源」其实只有三家，酷狗永远搜不出来。
 */
const MERGED_SOURCES: readonly PlatformKey[] = ['kugou', 'netease', 'tencent', 'kuwo'];

/** 把「A / B、C」拆成独立歌手名，去掉尾部版本括注 */
function splitArtists(artist: string): string[] {
  const names = artist
    .split(/\s*(?:\/|、|,)\s*|\s+&\s+/)
    .map((name) => name.replace(/\s*[（(][^（）()]{1,20}[）)]\s*$/, '').trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) return artist.trim() ? [artist.trim()] : [];
  return Array.from(new Set(names));
}

/** 按艺人聚合当前结果，合唱分别计数 */
function groupArtists(songs: readonly SongView[]): ArtistCard[] {
  const map = new Map<string, ArtistCard>();
  songs.forEach((song) => {
    const names = splitArtists(song.artist);
    const solo = names.length === 1;
    names.forEach((name) => {
      const exist = map.get(name);
      if (exist) {
        exist.count += 1;
        if (!exist.cover && solo && song.cover) exist.cover = song.cover;
        return;
      }
      map.set(name, {
        key: `${name}-${song.source}`,
        name,
        count: 1,
        initial: name.slice(0, 1),
        coverStyle: gradientOfName(name),
        cover: solo ? song.cover : '',
        source: song.source,
      });
    });
  });
  return Array.from(map.values()).sort((a, b) => b.count - a.count);
}

Page({
  data: {
    themeClass: 'theme-light',
    keyword: '',
    source: 'all',
    activeTab: 'all',
    sources: SOURCES,
    tabs: TABS,
    songs: [] as SongView[],
    artists: [] as ArtistCard[],
    hot: HOT_KEYWORDS.slice(),
    history: [] as string[],
    aiExamples: AI_EXAMPLES.slice(),
    loading: false,
    loadingMore: false,
    aiLoading: false,
    searched: false,
    hasMore: false,
    page: 1,
    error: '',
    showDrawer: false,
    aiNote: '',
    aiKeywords: [] as string[],
    playerItem: null as SongView | null,
    playerKey: '',
    playerPlaying: false,
    playerLoading: false,
    playerProgress: 0,
    queueCount: 0,
  } as SearchData,

  unsubscribe: null as (() => void) | null,
  /** 后台探测结果更新的订阅（探测完刷新列表时长） */
  unwatchPrewarm: null as (() => void) | null,
  searchToken: 0,

  onLoad(query: Record<string, string | undefined>) {
    const keyword = (query.q ?? '').trim();
    if (keyword) {
      this.setData({ keyword });
      void this.doSearch(1, true);
    }
  },

  onShow() {
    const resolved = applyCurrentChrome();
    this.setData({
      themeClass: themeClass(),
      history: getSearchHistory(),
    });
    const tabBar = this.getTabBar();
    if (tabBar) tabBar.setData({ selected: 1, themeClass: resolved });

    if (!this.unsubscribe) {
      this.unsubscribe = player.subscribe((snapshot) => {
        this.applyPlayer(snapshot);
      });
    }

    // 后台探测出结果后刷新列表里的时长：
    // 列表是先渲染、后探测的，不刷新的话用户看到的还是接口给的旧时长
    // （比如 30 秒试听），会以为「判断失效」。
    if (!this.unwatchPrewarm) {
      this.unwatchPrewarm = onPrewarmUpdate(() => this.refreshDurations());
    }

    const app = getApp<IAppOption>();
    const pending = app.globalData.pendingKeyword.trim();
    if (pending) {
      app.globalData.pendingKeyword = '';
      this.setData({ keyword: pending });
      void this.doSearch(1, true);
    }
  },

  onHide() {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    if (this.unwatchPrewarm) {
      this.unwatchPrewarm();
      this.unwatchPrewarm = null;
    }
  },

  onUnload() {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    if (this.unwatchPrewarm) {
      this.unwatchPrewarm();
      this.unwatchPrewarm = null;
    }
  },

  /**
   * 用最新的实测时长重算列表里的时长文字。
   *
   * 只改时长相关的字段，不动歌曲本身，避免列表整体重排、封面闪烁。
   */
  refreshDurations(): void {
    const songs = this.data.songs as SongView[];
    if (songs.length === 0) return;
    let changed = false;
    const next = songs.map((item) => {
      const seconds = bestKnownDuration(item);
      if (seconds === item.duration) return item;
      changed = true;
      return {
        ...item,
        duration: seconds,
        durationText: seconds > 0 ? formatDuration(seconds) : '',
      };
    });
    if (changed) this.setData({ songs: next });
  },

  applyPlayer(snapshot: PlayerSnapshot): void {
    const song = snapshot.song;
    const key = song ? `${song.source}-${song.id}` : '';
    const patch: Partial<SearchData> = {
      playerPlaying: snapshot.playing,
      playerLoading: snapshot.loading,
      playerProgress:
        snapshot.duration > 0
          ? Math.min(100, (snapshot.currentTime / snapshot.duration) * 100)
          : 0,
      queueCount: snapshot.queue.length,
      playerKey: key,
    };
    if (key !== this.data.playerKey) {
      patch.playerItem = song ? toSongView(song) : null;
    }
    this.setData(patch);
  },

  async doSearch(page: number, force: boolean): Promise<void> {
    const keyword = this.data.keyword.trim();
    if (!keyword) {
      wx.showToast({ title: '先输入关键词', icon: 'none' });
      return;
    }
    if (page === 1 && this.data.loading) return;
    if (page > 1 && (this.data.loadingMore || !this.data.hasMore)) return;

    const token = (this.searchToken += 1);
    if (page === 1) {
      this.setData({
        songs: [],
        artists: [],
        loading: true,
        searched: true,
        error: '',
        // 手动搜索 / 换音源 / 翻页都算「离开 AI 结果」，说明条要收起来
        aiNote: '',
        aiKeywords: [],
      });
    } else {
      this.setData({ loadingMore: true, error: '' });
    }
    this.setData({ searched: true });

    const sources: readonly PlatformKey[] =
      this.data.source === 'all' ? MERGED_SOURCES : [this.data.source];

    try {
      // 翻页时把已显示的歌曲指纹传进去，避免「加载更多」出来一堆重复
      const exclude =
        page === 1
          ? []
          : (this.data.songs as Song[]).map(
              (song) => `${song.name}|${song.artist}`.toLowerCase().replace(/\s+/g, ''),
            );
      const songs = await searchAcrossSources(keyword, sources, page, force, exclude);
      if (token !== this.searchToken) return;
      const offset = page === 1 ? 0 : this.data.songs.length;
      const views = toSongViews(songs, offset);
      const merged = page === 1 ? views : [...this.data.songs, ...views];
      this.setData({
        songs: merged,
        artists: groupArtists(merged),
        loading: false,
        loadingMore: false,
        hasMore: songs.length >= SEARCH_PAGE_SIZE && page < SEARCH_MAX_PAGE,
        page,
      });
      // 结果出来了，后台把最前面的几首解析好，点歌时一点就响
      player.preload(songs);
      if (page === 1) {
        pushSearchHistory(keyword);
        this.setData({ history: getSearchHistory() });
      }
    } catch (error) {
      if (token !== this.searchToken) return;
      console.warn('[search] failed', error);
      this.setData({
        loading: false,
        loadingMore: false,
        hasMore: false,
        error: errorMessage(error, '搜索失败，请稍后再试'),
      });
    }
  },

  onInput(event: WechatMiniprogram.CustomEvent<{ value: string }>): void {
    const value = event.detail.value;
    if (!value.trim()) {
      this.setData({
        keyword: value,
        searched: false,
        songs: [],
        artists: [],
        error: '',
        hasMore: false,
        aiNote: '',
        aiKeywords: [],
      });
      return;
    }
    this.setData({ keyword: value });
  },

  onConfirm(): void {
    void this.doSearch(1, true);
  },

  onSearchTap(): void {
    void this.doSearch(1, true);
  },

  onClear(): void {
    this.setData({
      keyword: '',
      searched: false,
      songs: [],
      artists: [],
      error: '',
      aiNote: '',
      aiKeywords: [],
    });
  },

  onLoadMore(): void {
    void this.doSearch(this.data.page + 1, false);
  },

  onRetry(): void {
    void this.doSearch(1, true);
  },

  onSource(event: WechatMiniprogram.BaseEvent): void {
    const raw = String(event.currentTarget.dataset.key ?? 'all');
    const source: SourceKey = raw === 'all' || isPlatformKey(raw) ? raw : 'all';
    if (source === this.data.source) return;
    this.setData({ source });
    if (this.data.searched && this.data.keyword.trim()) {
      void this.doSearch(1, false);
    }
  },

  onTab(event: WechatMiniprogram.BaseEvent): void {
    const raw = String(event.currentTarget.dataset.key ?? 'all');
    const tab: TabKey = raw === 'song' || raw === 'artist' ? raw : 'all';
    this.setData({ activeTab: tab });
    if (
      tab === 'artist' &&
      this.data.artists.length === 0 &&
      this.data.keyword.trim() &&
      !this.data.loading
    ) {
      void this.doSearch(1, false);
    }
  },

  onHot(event: WechatMiniprogram.BaseEvent): void {
    const word = String(event.currentTarget.dataset.word ?? '');
    if (!word) return;
    this.setData({ keyword: word, activeTab: 'all' });
    void this.doSearch(1, true);
  },

  onClearHistory(): void {
    clearSearchHistory();
    this.setData({ history: [] });
  },

  onReset(): void {
    this.setData({
      keyword: '',
      searched: false,
      songs: [],
      artists: [],
      error: '',
      aiNote: '',
      aiKeywords: [],
    });
  },

  async onAi(): Promise<void> {
    const text = this.data.keyword.trim();
    if (!text) {
      wx.showToast({ title: '先输入一句话，例如：适合跑步的英文歌', icon: 'none' });
      return;
    }
    if (this.data.aiLoading) return;
    this.setData({ aiLoading: true });
    try {
      const intent = await parseSearchIntent(text);
      const keywords =
        intent.keywords && intent.keywords.length > 0 ? intent.keywords : [intent.keyword];
      this.setData({
        aiLoading: false,
        keyword: intent.keyword,
        source: intent.source,
        aiKeywords: keywords,
        aiNote: intent.reason || `AI 按「${intent.keyword}」帮你找`,
      });
      await this.doAiSearch(keywords, intent.source);
    } catch (error) {
      this.setData({ aiLoading: false, aiNote: '', aiKeywords: [] });
      wx.showToast({ title: errorMessage(error, 'AI 暂时不可用'), icon: 'none' });
    }
  },

  /**
   * AI 找歌：把 AI 给的几个候选关键词挨个搜一遍，合并去重后一起显示。
   *
   * 为什么不能只搜第一个词：「适合跑步的英文歌」压成一个词，
   * 接口往往一条都搜不到，用户会以为 AI 坏了。
   * 这里按「由具体到宽泛」的顺序搜，凑够一页就停，既快又准。
   */
  async doAiSearch(keywords: readonly string[], source: PlatformKey): Promise<void> {
    const token = (this.searchToken += 1);
    this.setData({
      songs: [],
      artists: [],
      loading: true,
      searched: true,
      error: '',
      hasMore: false,
      page: 1,
      activeTab: 'all',
    });

    const seen = new Set<string>();
    const collected: Song[] = [];
    let answered = false;
    let lastError: unknown = null;

    for (const word of keywords) {
      if (token !== this.searchToken) return;
      if (collected.length >= SEARCH_PAGE_SIZE) break;
      try {
        const list = await searchSongs({ keyword: word, source, page: 1, force: true });
        answered = true;
        list.forEach((song) => {
          if (collected.length >= SEARCH_PAGE_SIZE) return;
          const signature = `${song.name}|${song.artist}`.toLowerCase().replace(/\s+/g, '');
          if (seen.has(signature)) return;
          seen.add(signature);
          collected.push(song);
        });
      } catch (error) {
        lastError = error;
        console.warn('[search] AI 候选词搜索失败', word, error);
      }
    }

    if (token !== this.searchToken) return;

    if (collected.length === 0 && !answered && lastError) {
      this.setData({
        loading: false,
        error: errorMessage(lastError, '搜索失败，请稍后再试'),
      });
      return;
    }

    const views = toSongViews(collected);
    this.setData({
      songs: views,
      artists: groupArtists(views),
      loading: false,
      hasMore: collected.length >= SEARCH_PAGE_SIZE,
      page: 1,
    });
    player.preload(collected);
    pushSearchHistory(this.data.keyword);
    this.setData({ history: getSearchHistory() });
  },

  /** 点说明条上的「换个说法」：回到输入状态，保留刚才那句话方便改 */
  onAiRetry(): void {
    this.setData({ aiNote: '', aiKeywords: [], searched: false, songs: [], artists: [] });
  },

  /** 点 AI 示例句子：填进输入框并立刻让 AI 找 */
  onAiExample(event: WechatMiniprogram.BaseEvent): void {
    const word = String(event.currentTarget.dataset.word ?? '');
    if (!word) return;
    this.setData({ keyword: word });
    void this.onAi();
  },

  onMenu(): void {
    this.setData({ showDrawer: true });
  },

  onCloseDrawer(): void {
    this.setData({ showDrawer: false });
  },

  onSearchTop(): void {
    wx.pageScrollTo({ scrollTop: 0, duration: 200 });
  },

  onHome(): void {
    wx.switchTab({ url: '/pages/index/index' });
  },

  onSelect(event: WechatMiniprogram.BaseEvent): void {
    const index = Number(event.currentTarget.dataset.si);
    const queue = this.data.songs as Song[];
    const song = queue[index];
    if (!song) return;
    player.playQueue(queue, index);
  },

  onArtist(event: WechatMiniprogram.BaseEvent): void {
    const name = String(event.currentTarget.dataset.name ?? '');
    const source = String(event.currentTarget.dataset.source ?? 'netease');
    if (!name) return;
    wx.navigateTo({
      url: `/pages/artist/artist?name=${encodeURIComponent(name)}&source=${encodeURIComponent(source)}`,
    });
  },

  onOpenPlayer(): void {
    wx.navigateTo({ url: '/pages/player/player' });
  },

  onOpenQueue(): void {
    wx.navigateTo({ url: '/pages/player/player?queue=1' });
  },

  onToggle(): void {
    player.toggle();
  },
});
