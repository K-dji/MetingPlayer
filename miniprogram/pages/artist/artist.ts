import { player } from '../../services/player';
import { searchSongs } from '../../utils/meting';
import { isPlatformKey } from '../../utils/platforms';
import { errorMessage } from '../../utils/request';
import { applyCurrentChrome, themeClass } from '../../utils/theme';
import type { PlatformKey, PlayerSnapshot, Song } from '../../utils/types';
import { gradientOfName, toSongView, toSongViews, type SongView } from '../../utils/view';

interface ArtistData {
  themeClass: string;
  name: string;
  source: PlatformKey;
  songs: SongView[];
  initial: string;
  coverStyle: string;
  loading: boolean;
  error: string;
  playerItem: SongView | null;
  playerKey: string;
  playerPlaying: boolean;
  playerLoading: boolean;
  playerProgress: number;
  queueCount: number;
}

Page({
  data: {
    themeClass: 'theme-light',
    name: '',
    source: 'netease',
    songs: [] as SongView[],
    initial: '',
    coverStyle: gradientOfName('Meting'),
    loading: true,
    error: '',
    playerItem: null as SongView | null,
    playerKey: '',
    playerPlaying: false,
    playerLoading: false,
    playerProgress: 0,
    queueCount: 0,
  } as ArtistData,

  unsubscribe: null as (() => void) | null,

  onLoad(query: Record<string, string | undefined>) {
    const name = decodeURIComponent(query.name ?? '').trim();
    const source = isPlatformKey(query.source) ? query.source : 'netease';
    this.setData({
      name: name || '未知歌手',
      source,
      initial: (name || 'M').slice(0, 1),
      coverStyle: gradientOfName(name || 'Meting'),
    });
    void this.load();
  },

  onShow() {
    applyCurrentChrome();
    this.setData({ themeClass: themeClass() });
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

  async load(): Promise<void> {
    this.setData({ loading: true, error: '' });
    try {
      const songs = await searchSongs({
        keyword: this.data.name,
        source: this.data.source,
        page: 1,
      });
      this.setData({ songs: toSongViews(songs), loading: false });
    } catch (error) {
      console.warn('[artist] load failed', error);
      this.setData({
        loading: false,
        error: errorMessage(error, '歌手歌曲加载失败'),
      });
    }
  },

  applyPlayer(snapshot: PlayerSnapshot): void {
    const song = snapshot.song;
    const key = song ? `${song.source}-${song.id}` : '';
    const patch: Partial<ArtistData> = {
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
    wx.switchTab({ url: '/pages/search/search' });
  },

  onPlayAll(): void {
    const queue = this.data.songs as Song[];
    if (queue.length === 0) return;
    player.playQueue(queue, 0);
  },

  onSelect(event: WechatMiniprogram.BaseEvent): void {
    const index = Number(event.currentTarget.dataset.si);
    const queue = this.data.songs as Song[];
    if (!queue[index]) return;
    player.playQueue(queue, index);
  },

  onRetry(): void {
    void this.load();
  },

  onSearch(): void {
    wx.switchTab({ url: '/pages/search/search' });
  },

  onHome(): void {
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
