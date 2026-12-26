import { player } from '../../services/player';
import { CHARTS, HOME_SECTIONS } from '../../utils/charts';
import { fallbackCuration, loadCuratedPlaylists, type CuratedPlaylist } from '../../utils/curation';
import { demoHome } from '../../utils/demo';
import { fetchPlaylist, fetchPlaylistSlice, searchAcrossSources, searchSongs } from '../../utils/meting';
import { errorMessage } from '../../utils/request';
import { applyCurrentChrome, themeClass } from '../../utils/theme';
import type { PlayerSnapshot, PlatformKey, Song } from '../../utils/types';
import { cardCoverStyle, toSongView, toSongViews, type SongView } from '../../utils/view';

/**
 * 首页榜单的数据来源，固定为网易云。
 *
 * 原因很实在：`HOME_SECTIONS` / `CHARTS` 里的 id（3779629 新歌榜、
 * 3778678 热歌榜……）都是网易云的歌单号，Meting 原样透传。
 * 拿这些 id 去问酷狗或 QQ 只会得到空数组，首页会直接掉进演示数据。
 *
 * 「默认音源 = 酷狗」是**播放**层面的策略，由播放器负责：
 * 点歌时先试酷狗，解析不出直链再自动换到这首歌原来的音源。
 * 榜单（内容发现）和音源（从哪儿取流）是两件事，不该绑在一起。
 */
const CHART_SOURCE: PlatformKey = 'netease';

/**
 * 精选歌单点开时，按这个顺序找歌。
 *
 * 精选歌单是「关键词 → 搜索结果」的形态（模型只负责起名字给关键词），
 * 所以要多问两家：网易云曲库最全但试听多，酷狗免费完整版多，
 * 腾讯补长尾。三家轮询合并，一屏 20 首基本都能播。
 */
const CURATED_SOURCES: readonly PlatformKey[] = ['netease', 'kugou', 'tencent'];

/** 首页每栏显示几首 */
const SECTION_SIZE = 6;

interface ChartCard {
  id: string;
  name: string;
  desc: string;
  glyph: string;
  count: string;
  coverStyle: string;
}

interface HomeSection {
  key: string;
  id: string;
  title: string;
  subtitle: string;
  songs: SongView[];
  /** 这一栏是否已经拉过一次（区分「还在加载」和「真的没有歌」） */
  loaded: boolean;
}

interface IndexData {
  themeClass: string;
  charts: ChartCard[];
  playlists: CuratedPlaylist[];
  /** 精选歌单是不是模型现编的 */
  playlistsAi: boolean;
  /** 正在让模型重编歌单 */
  curating: boolean;
  sections: HomeSection[];
  loading: boolean;
  /** 换一批中：顶部提示变成「正在换一批…」 */
  refreshing: boolean;
  demo: boolean;
  /** 演示数据提示条文案，空串表示正常 */
  notice: string;
  showDrawer: boolean;
  playerItem: SongView | null;
  playerKey: string;
  playerPlaying: boolean;
  playerLoading: boolean;
  playerProgress: number;
  queueCount: number;
}

/** 演示数据分区：接口不通或整页空返回时铺一份，保证首页不是一片空白 */
function demoSections(): HomeSection[] {
  const fallback = demoHome();
  return HOME_SECTIONS.map((meta, index) => {
    const songs = index === 0 ? fallback.fresh : index === 1 ? fallback.hot : [];
    return {
      key: meta.key,
      id: meta.id,
      title: meta.title,
      subtitle: meta.subtitle,
      songs: toSongViews(songs),
      loaded: true,
    };
  });
}

const CHART_CARDS: ChartCard[] = CHARTS.map((item) => ({
  id: item.id,
  name: item.name,
  desc: item.desc,
  glyph: item.glyph,
  count: item.count,
  coverStyle: cardCoverStyle(item.from, item.to),
}));

Page({
  data: {
    themeClass: 'theme-light',
    charts: CHART_CARDS,
    // 先用内置歌单把网格画出来，模型的编排结果回来了再替换，
    // 这样首屏不会出现一块空白等着 AI
    playlists: fallbackCuration(),
    playlistsAi: false,
    curating: false,
    sections: [] as HomeSection[],
    loading: true,
    refreshing: false,
    demo: false,
    notice: '',
    showDrawer: false,
    playerItem: null as SongView | null,
    playerKey: '',
    playerPlaying: false,
    playerLoading: false,
    playerProgress: 0,
    queueCount: 0,
  } as IndexData,

  unsubscribe: null as (() => void) | null,

  /**
   * 已经刷新过几轮。
   *
   * 首页每栏只显示 6 首，而榜单有 200 首。以前每次都取前 6 首，
   * 所以刷新多少次都是同一批歌。现在用这个计数当「起点偏移」，
   * 每换一批就往后挪 6 首，于是每次都能看到新的歌。
   */
  round: 0,

  /** 每次拉榜单自增，用来丢弃「上一轮还没回来的请求」的结果 */
  loadToken: 0,
  /** 每次拉歌单编排自增，防止连点「换一组」时旧结果覆盖新结果 */
  curationToken: 0,

  onLoad() {
    void this.loadHome(true);
    void this.loadCuration(false);
  },

  onShow() {
    const resolved = applyCurrentChrome();
    this.setData({ themeClass: themeClass() });
    const tabBar = this.getTabBar();
    if (tabBar) tabBar.setData({ selected: 0, themeClass: resolved });

    if (!this.unsubscribe) {
      this.unsubscribe = player.subscribe((snapshot) => {
        this.applyPlayer(snapshot);
      });
    }
  },

  onHide() {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  },

  onUnload() {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  },

  /**
   * 下拉刷新：换一批榜单曲目。
   *
   * 以前这里同时还会「上滑到页面底部自动换一批」，滑到底想看看页脚
   * 就会被莫名换掉一整页内容，非常容易误触 —— 已经去掉。
   * 现在换一批只有一个入口：下拉刷新（顶部会显示「正在换一批…」）。
   */
  onPullDownRefresh() {
    // 正在换一批时又下拉：不重复发请求，否则 round 会一次跳过两段，
    // 而且两轮结果互相覆盖，看到的还是乱序的
    if (this.data.refreshing) {
      wx.stopPullDownRefresh();
      return;
    }
    void this.loadHome(true);
  },

  /** 点「换一组」：让模型重新编排精选歌单 */
  onRefreshCuration(): void {
    if (this.data.curating) return;
    void this.loadCuration(true);
  },

  applyPlayer(snapshot: PlayerSnapshot): void {
    const song = snapshot.song;
    const key = song ? `${song.source}-${song.id}` : '';
    const patch: Partial<IndexData> = {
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

  async loadCuration(force: boolean): Promise<void> {
    const token = (this.curationToken += 1);
    if (force) this.setData({ curating: true });
    try {
      const result = await loadCuratedPlaylists(force);
      if (token !== this.curationToken) return;
      this.setData({ playlists: result.list, playlistsAi: result.ai, curating: false });
      if (force) {
        wx.showToast({
          title: result.ai ? 'AI 换了一组新歌单' : 'AI 暂时没应答，先看这组',
          icon: 'none',
        });
      }
    } catch (error) {
      if (token !== this.curationToken) return;
      console.warn('[home] curation failed', error);
      this.setData({ playlists: fallbackCuration(), playlistsAi: false, curating: false });
    }
  },

  async loadHome(force: boolean): Promise<void> {
    const token = (this.loadToken += 1);
    // 刷新时不清空已有列表，只把「正在换一批」的提示打开，
    // 这样用户点一下立刻有反应，而不是盯着旧内容发呆。
    this.setData(force ? { refreshing: true } : { loading: true });

    // 每次换一批把「从榜单第几首开始显示」往后挪一段，
    // 于是同一份榜单能轮着显示不同的歌，而不是永远那几首。
    const offset = this.round * SECTION_SIZE;
    if (force) this.round += 1;

    let networkFailed = false;

    try {
      // 串行拉取各栏榜单：首页一次要 2 个歌单，并发打过去很容易被公共实例限流，
      // 一家一家问虽然慢一点，但基本不会出现「整页都空」的情况。
      const lists: Song[][] = [];
      for (const section of HOME_SECTIONS) {
        try {
          lists.push(
            await fetchPlaylistSlice(CHART_SOURCE, section.id, SECTION_SIZE, offset, force),
          );
        } catch (error) {
          console.warn('[home] section failed', section.key, error);
          networkFailed = true;
          lists.push([]);
        }
      }
      // 请求回来的路上用户又下拉了一次，这一轮结果已经过期，直接丢掉
      if (token !== this.loadToken) return;

      const sections: HomeSection[] = HOME_SECTIONS.map((meta, index) => ({
        key: meta.key,
        id: meta.id,
        title: meta.title,
        subtitle: meta.subtitle,
        songs: toSongViews(lists[index] ?? []),
        loaded: true,
      }));
      const playable = sections.some((section) => section.songs.length > 0);

      if (playable) {
        this.setData({
          sections,
          demo: false,
          notice: '',
          loading: false,
          refreshing: false,
        });
        // 列表出来了，后台悄悄把最前面的几首解析好，点歌时一点就响。
        // 三栏合成一个列表一次预热：以前每栏各调一次 preload，
        // 后一次会把前一次的预热队列重置掉，等于白解析。
        const warmup: Song[] = [];
        sections.forEach((section) => {
          warmup.push(...(section.songs as Song[]));
        });
        player.preload(warmup);
      } else {
        // 接口通了但一首都没有（多为版权 / 该实例空返回）：
        // 不能说成「接口未连通」，否则用户会去查网络，白折腾。
        this.setData({
          demo: true,
          notice: networkFailed
            ? '接口未连通，当前展示示例数据（本地预览用）'
            : '榜单这次没有返回曲目，先展示示例数据，下拉刷新再试',
          loading: false,
          refreshing: false,
          sections: demoSections(),
        });
      }
    } catch (error) {
      if (token !== this.loadToken) return;
      console.warn('[home] fallback to demo', error);
      this.setData({
        demo: true,
        notice: '接口未连通，当前展示示例数据（本地预览用）',
        loading: false,
        refreshing: false,
        sections: demoSections(),
      });
    } finally {
      if (token === this.loadToken) wx.stopPullDownRefresh();
    }
  },

  onMenu(): void {
    this.setData({ showDrawer: true });
  },

  onCloseDrawer(): void {
    this.setData({ showDrawer: false });
  },

  onSearch(): void {
    wx.switchTab({ url: '/pages/search/search' });
  },

  onHome(): void {
    wx.pageScrollTo({ scrollTop: 0, duration: 200 });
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

  onSelect(event: WechatMiniprogram.BaseEvent): void {
    const songIndex = Number(event.currentTarget.dataset.si);
    const sectionKey = String(event.currentTarget.dataset.section ?? '');
    const section = this.data.sections.find((item) => item.key === sectionKey);
    if (!section) return;
    const queue = section.songs as Song[];
    const song = queue[songIndex];
    if (!song) return;
    player.playQueue(queue, songIndex);
  },

  /** 点榜单卡 / 「播放全部」：按歌单 id 拉整榜播放 */
  async onPlaySection(event: WechatMiniprogram.BaseEvent): Promise<void> {
    const id = String(event.currentTarget.dataset.id ?? '');
    const name = String(event.currentTarget.dataset.name ?? '歌单');
    if (!id) return;
    wx.showLoading({ title: '正在加载', mask: true });
    try {
      const songs = await fetchPlaylist(CHART_SOURCE, id, 50, true);
      wx.hideLoading();
      if (songs.length === 0) {
        wx.showToast({ title: '这个歌单暂时没有可播放曲目', icon: 'none' });
        return;
      }
      player.playQueue(songs, 0);
      wx.showToast({ title: `开始播放《${name}》`, icon: 'none' });
    } catch (error) {
      wx.hideLoading();
      console.warn('[home] playlist failed', error);
      wx.showToast({ title: '歌单加载失败，请稍后再试', icon: 'none' });
    }
  },

  /**
   * 点精选歌单：按关键词现搜一屏歌来播。
   *
   * 精选歌单没有固定歌单号（是模型现编的主题），所以用搜索取歌：
   * 三家音源轮询合并，凑够一屏就播。第一家搜不到不算失败，
   * 全部都没结果才提示用户换一组。
   */
  async onPlayCurated(event: WechatMiniprogram.BaseEvent): Promise<void> {
    const keyword = String(event.currentTarget.dataset.keyword ?? '').trim();
    const name = String(event.currentTarget.dataset.name ?? '精选歌单');
    if (!keyword) return;
    wx.showLoading({ title: `正在编排《${name}》`, mask: true });
    try {
      let songs = await searchAcrossSources(keyword, CURATED_SOURCES, 1, true);
      if (songs.length === 0) {
        // 合并搜索全空：退回单个音源再试一次，多数情况是关键词太细
        songs = await searchSongs({ keyword, source: 'kugou', page: 1, force: true });
      }
      wx.hideLoading();
      if (songs.length === 0) {
        wx.showToast({ title: '这组暂时搜不到歌，点「换一组」试试', icon: 'none' });
        return;
      }
      player.playQueue(songs, 0);
      wx.showToast({ title: `开始播放《${name}》`, icon: 'none' });
    } catch (error) {
      wx.hideLoading();
      console.warn('[home] curated failed', error);
      wx.showToast({ title: errorMessage(error, '歌单加载失败，请稍后再试'), icon: 'none' });
    }
  },
});
