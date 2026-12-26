import { player } from '../../services/player';
import { loginState, silentLogin } from '../../services/auth';
import { cachedFavorites, favoritesCloudEnabled, fetchFavorites } from '../../services/favorites';
import { getPlatform } from '../../utils/platforms';
import {
  clearHistory,
  getHistory,
  getSettings,
} from '../../utils/storage';
import { applyCurrentChrome, themeClass } from '../../utils/theme';
import type { PlayerSnapshot, Quality, Song } from '../../utils/types';
import { toSongView, toSongViews, type SongView } from '../../utils/view';

const QUALITY_LABEL: Record<Quality, string> = {
  '128': '标准 128K',
  '320': '高品质 320K',
  '999': '超高 999K',
};

interface MeData {
  themeClass: string;
  queueCount: number;
  recentCount: number;
  favoriteCount: number;
  recent: SongView[];
  serverName: string;
  qualityLabel: string;
  showDrawer: boolean;
  playerItem: SongView | null;
  playerKey: string;
  playerPlaying: boolean;
  playerLoading: boolean;
  playerProgress: number;
  /** 登录状态：ready = 已登录，failed = 未登录 */
  loggedIn: boolean;
  loginText: string;
}

Page({
  data: {
    themeClass: 'theme-light',
    queueCount: 0,
    recentCount: 0,
    favoriteCount: 0,
    recent: [] as SongView[],
    serverName: '网易云音乐',
    qualityLabel: '高品质 320K',
    showDrawer: false,
    playerItem: null as SongView | null,
    playerKey: '',
    playerPlaying: false,
    playerLoading: false,
    playerProgress: 0,
    loggedIn: false,
    loginText: '正在登录…',
  } as MeData,

  unsubscribe: null as (() => void) | null,

  onShow() {
    const resolved = applyCurrentChrome();
    this.setData({ themeClass: themeClass() });
    const tabBar = this.getTabBar();
    if (tabBar) tabBar.setData({ selected: 2, themeClass: resolved });

    if (!this.unsubscribe) {
      this.unsubscribe = player.subscribe((snapshot) => {
        this.applyPlayer(snapshot);
      });
    }
    this.refresh();
    void this.syncLogin();
  },

  /** 静默登录 + 拉云端收藏数 */
  async syncLogin(): Promise<void> {
    const ok = await silentLogin();
    this.setData({
      loggedIn: ok && loginState() === 'ready',
      loginText: ok
        ? favoritesCloudEnabled()
          ? '已登录 · 收藏同步到云端'
          : '已登录 · 收藏保存在本机'
        : '未登录 · 点此重试',
    });
    if (!ok) return;
    try {
      const songs = await fetchFavorites();
      this.setData({ favoriteCount: songs.length });
    } catch (error) {
      console.warn('[me] 收藏同步失败', error);
      // 云端连不上时退回本地镜像的数量，至少不会显示成 0
      this.setData({ favoriteCount: cachedFavorites().length });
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

  refresh(): void {
    const settings = getSettings();
    const history = getHistory();
    this.setData({
      recent: toSongViews(history.slice(0, 6).map((item) => item.song)),
      recentCount: history.length,
      favoriteCount: cachedFavorites().length,
      queueCount: player.getSnapshot().queue.length,
      serverName: getPlatform(settings.defaultSource).name,
      qualityLabel: QUALITY_LABEL[settings.quality],
    });
  },

  applyPlayer(snapshot: PlayerSnapshot): void {
    const song = snapshot.song;
    const key = song ? `${song.source}-${song.id}` : '';
    const patch: Partial<MeData> = {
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
    wx.switchTab({ url: '/pages/index/index' });
  },

  onScrollRecent(): void {
    wx.pageScrollTo({ selector: '#recentCard', duration: 240 });
  },

  onClearRecent(): void {
    wx.showModal({
      title: '清空播放记录',
      content: '最近播放会从本机删除，收藏不受影响。',
      confirmText: '清空',
      confirmColor: '#ec4c4c',
      success: (result) => {
        if (!result.confirm) return;
        clearHistory();
        this.refresh();
      },
    });
  },

  onRecentSelect(event: WechatMiniprogram.BaseEvent): void {
    const index = Number(event.currentTarget.dataset.si);
    const queue = this.data.recent as Song[];
    const song = queue[index];
    if (!song) return;
    player.playQueue(queue, index);
  },

  onFavorites(): void {
    wx.navigateTo({ url: '/pages/favorites/favorites' });
  },

  /** 未登录时点一下重新登录 */
  onLoginTap(): void {
    if (this.data.loggedIn) {
      wx.showToast({
        title: favoritesCloudEnabled() ? '已登录，收藏会自动同步' : '已登录，收藏保存在本机',
        icon: 'none',
      });
      return;
    }
    void this.syncLogin();
  },

  onSettings(): void {
    wx.navigateTo({ url: '/pages/settings/settings' });
  },

  onAbout(): void {
    wx.navigateTo({ url: '/pages/settings/settings?tab=about' });
  },

  onOpenQueue(): void {
    wx.navigateTo({ url: '/pages/player/player?queue=1' });
  },

  onOpenPlayer(): void {
    wx.navigateTo({ url: '/pages/player/player' });
  },

  onToggle(): void {
    player.toggle();
  },
});
