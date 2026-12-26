import { player } from '../../services/player';
import {
  cachedFavorites,
  favoritesCloudEnabled,
  favoritesCloudStatus,
  fetchFavorites,
  toggleFavoriteCloud,
} from '../../services/favorites';
import { applyCurrentChrome, themeClass } from '../../utils/theme';
import type { PlayerSnapshot, Song } from '../../utils/types';
import { toSongView, toSongViews, type SongView } from '../../utils/view';

interface FavoritesData {
  themeClass: string;
  songs: SongView[];
  playerItem: SongView | null;
  playerKey: string;
  playerPlaying: boolean;
  playerLoading: boolean;
  playerProgress: number;
  queueCount: number;
  /** 正在从云端同步 */
  syncing: boolean;
  /** 副标题：收藏存在哪儿，说清楚，别让用户以为同步失败了 */
  syncLabel: string;
  /** 云端暂时不可用时给用户的一句提示，正常时为空 */
  cloudHint: string;
  /** 正在删除的那首歌的 key，用于按钮转圈 */
  removingKey: string;
}

Page({
  data: {
    themeClass: 'theme-light',
    songs: [] as SongView[],
    playerItem: null as SongView | null,
    playerKey: '',
    playerPlaying: false,
    playerLoading: false,
    playerProgress: 0,
    queueCount: 0,
    syncing: false,
    syncLabel: '保存在本机',
    cloudHint: '',
    removingKey: '',
  } as FavoritesData,

  unsubscribe: null as (() => void) | null,

  onShow() {
    applyCurrentChrome();
    // 先用本机数据秒开，再去云端拉最新的（云端同步关闭时这一步直接返回本机数据）
    this.setData({
      themeClass: themeClass(),
      songs: toSongViews(cachedFavorites()),
      syncLabel: this.labelOf(false),
    });
    void this.sync();

    if (!this.unsubscribe) {
      this.unsubscribe = player.subscribe((snapshot) => {
        this.applyPlayer(snapshot);
      });
    }
  },

  /** 从云端同步收藏 */
  async sync(): Promise<void> {
    if (this.data.syncing) return;
    this.setData({ syncing: true, syncLabel: this.labelOf(true) });
    try {
      const songs = await fetchFavorites();
      const status = favoritesCloudStatus();
      this.setData({
        songs: toSongViews(songs),
        syncing: false,
        syncLabel: this.labelOf(false),
        cloudHint: this.hintOf(status),
      });
    } catch (error) {
      console.warn('[favorites] 同步失败', error);
      this.setData({
        syncing: false,
        syncLabel: this.labelOf(false),
        cloudHint: '暂时连不上云端，收藏已保存在本机，不影响使用',
      });
    }
  },

  /** 下拉刷新：重新连一次云端 */
  onPullDownRefresh(): void {
    void this.sync().then(() => {
      wx.stopPullDownRefresh();
    });
  },

  /** 副标题：同步中 / 已同步到云端 / 保存在本机 */
  labelOf(syncing: boolean): string {
    if (!favoritesCloudEnabled()) return '保存在本机';
    if (syncing) return '正在同步…';
    return favoritesCloudStatus() === 'ready' ? '已同步到云端' : '保存在本机';
  },

  /** 把云端状态翻译成一句用户能看懂的话 */
  hintOf(status: string): string {
    if (status === 'preparing') return '云端同步还没准备好，收藏已保存在本机，不会丢';
    if (status === 'offline') return '暂时连不上云端，收藏已保存在本机，联网后会自动补上';
    return '';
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

  applyPlayer(snapshot: PlayerSnapshot): void {
    const song = snapshot.song;
    const key = song ? `${song.source}-${song.id}` : '';
    const patch: Partial<FavoritesData> = {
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

  onBack(): void {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
      return;
    }
    wx.switchTab({ url: '/pages/me/me' });
  },

  onPlayAll(): void {
    const queue = this.data.songs as Song[];
    if (queue.length === 0) {
      wx.showToast({ title: '先去收藏几首歌', icon: 'none' });
      return;
    }
    player.playQueue(queue, 0);
  },

  onSelect(event: WechatMiniprogram.BaseEvent): void {
    const index = Number(event.currentTarget.dataset.si);
    const queue = this.data.songs as Song[];
    if (!queue[index]) return;
    player.playQueue(queue, index);
  },

  /** 点行尾的「移除」：从云端删掉这一条 */
  onRemove(event: WechatMiniprogram.BaseEvent): void {
    const index = Number(event.currentTarget.dataset.si);
    const song = (this.data.songs as Song[])[index];
    if (!song) return;
    const key = `${song.source}-${song.id}`;
    if (this.data.removingKey) return;

    wx.showModal({
      title: '取消收藏',
      content: `把《${song.name}》从收藏里移除？`,
      confirmText: '移除',
      confirmColor: '#ec4c4c',
      success: (result) => {
        if (!result.confirm) return;
        void this.removeSong(song, key);
      },
    });
  },

  async removeSong(song: Song, key: string): Promise<void> {
    this.setData({ removingKey: key });
    try {
      // 复用收藏服务的取消逻辑：它会先问云端，再删单条记录
      const added = await toggleFavoriteCloud(song);
      if (added) {
        // 云端本来没有这条（本地镜像残留），toggle 反而把它加回去了，
        // 这里再取消一次，保证「移除」的结果一定是没收藏。
        await toggleFavoriteCloud(song);
      }
      const next = (this.data.songs as Song[]).filter(
        (item) => `${item.source}-${item.id}` !== key,
      );
      this.setData({ songs: toSongViews(next), removingKey: '' });
      wx.showToast({ title: '已取消收藏', icon: 'none' });
    } catch (error) {
      console.warn('[favorites] 取消收藏失败', error);
      const message = error instanceof Error ? error.message : '取消收藏没成功，请稍后再试';
      this.setData({ removingKey: '' });
      wx.showToast({ title: message, icon: 'none' });
    }
  },

  onGoSearch(): void {
    wx.switchTab({ url: '/pages/search/search' });
  },

  onHomeFallback(): void {
    wx.switchTab({ url: '/pages/index/index' });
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
