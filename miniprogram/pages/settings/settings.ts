import {
  APP_ID,
  APP_VERSION,
  AUDIO_HOST_HINTS,
  DEFAULT_API_TEMPLATE,
} from '../../config/env';
import { player } from '../../services/player';
import { clearFavoriteMirror } from '../../services/favorites';
import { audioCacheCount, clearAudioCacheMirror } from '../../services/audio-cache';
import { clearPreloadFiles, preloadedFileCount } from '../../services/audio-preload';
import { backgroundSummary, clearPlaybackEvents, playbackLogText } from '../../services/playback-log';
import { describeAiRuntime } from '../../utils/ai';
import { runDiagnose } from '../../utils/diagnose';
import { testApi } from '../../utils/meting';
import { PLATFORMS } from '../../utils/platforms';
import { getHealthReport, resetHealth } from '../../utils/source-health';
import {
  clearAllData,
  clearFavorites,
  clearHistory,
  clearSearchCache,
  clearSearchHistory,
  getSettings,
  getStorageUsageKB,
  resetSettings,
  saveSettings,
} from '../../utils/storage';
import { applyCurrentChrome, themeClass } from '../../utils/theme';
import type {
  DiagnoseStep,
  PlatformKey,
  PlayMode,
  PlayerSnapshot,
  Quality,
  Settings,
} from '../../utils/types';
import { toSongView, type SongView } from '../../utils/view';

type SettingsTab = 'play' | 'source' | 'look' | 'data' | 'about';

interface TabItem {
  key: SettingsTab;
  label: string;
}

interface OptionItem<T extends string> {
  key: T;
  label: string;
}

interface SettingsData {
  themeClass: string;
  tab: SettingsTab;
  tabs: TabItem[];
  settings: Settings;
  qualities: OptionItem<Quality>[];
  modes: OptionItem<PlayMode>[];
  sources: { key: PlatformKey; name: string; badge: string; blocked: boolean; note: string }[];
  apiInput: string;
  apiError: string;
  testState: 'idle' | 'testing' | 'ok' | 'fail';
  testMessage: string;
  /** 音频中转地址输入框 */
  proxyInput: string;
  /** 音源诊断 */
  diagSteps: DiagnoseStep[];
  diagRunning: boolean;
  diagHosts: string[];
  diagRequestHosts: string[];
  diagDownloadHosts: string[];
  diagDone: boolean;
  /** 白名单提示文案，避免在 wxml 里写长句 */
  whitelistTip: string;
  storageKB: number;
  /** 本机已缓存的播放地址条数 */
  audioCacheCount: number;
  /** 本地已整首预下载的音频文件数 */
  preloadFileCount: number;
  /** 后台连播自检的一句话结论 */
  bgSummary: string;
  appVersion: string;
  appId: string;
  aiModel: string;
  playerItem: SongView | null;
  playerPlaying: boolean;
  playerLoading: boolean;
  playerProgress: number;
  queueCount: number;
}

const TABS: TabItem[] = [
  { key: 'play', label: '播放' },
  { key: 'source', label: '音源' },
  { key: 'look', label: '外观' },
  { key: 'data', label: '数据' },
  { key: 'about', label: '关于' },
];

const QUALITIES: OptionItem<Quality>[] = [
  { key: '128', label: '标准' },
  { key: '320', label: '高品质' },
  { key: '999', label: '超高' },
];

const MODES: OptionItem<PlayMode>[] = [
  { key: 'order', label: '顺序播放' },
  { key: 'loop', label: '列表循环' },
  { key: 'single', label: '单曲循环' },
  { key: 'shuffle', label: '随机播放' },
];

const TAB_ALIAS: Record<string, SettingsTab> = {
  play: 'play',
  source: 'source',
  look: 'look',
  data: 'data',
  about: 'about',
};

interface SourceOption {
  key: PlatformKey;
  name: string;
  badge: string;
  /** 连续失败已被播放器暂时跳过 */
  blocked: boolean;
  note: string;
}

/**
 * 音源选项 + 当前健康度。
 *
 * 公共 Meting 实例对各平台的支持时好时坏（酷狗的直链目前基本全 404），
 * 某个音源连续解析失败后播放器会自动暂停它。把状态显示出来，
 * 用户就不会困惑「明明选了酷狗，播放页却写着网易云」。
 */
function buildSources(): SourceOption[] {
  const health = new Map(getHealthReport().map((item) => [item.source, item]));
  return PLATFORMS.map((item) => {
    const record = health.get(item.key);
    const blocked = !!record && !record.healthy;
    return {
      key: item.key,
      name: item.name,
      badge: item.badge,
      blocked,
      note:
        blocked && record
          ? `连续解析失败 ${record.fail} 次，已暂停 ${Math.max(
              1,
              Math.ceil(record.cooldownLeft / 60),
            )} 分钟`
          : '',
    };
  });
}

Page({
  data: {
    themeClass: 'theme-light',
    tab: 'play',
    tabs: TABS,
    settings: getSettings(),
    qualities: QUALITIES,
    modes: MODES,
    sources: buildSources(),
    apiInput: getSettings().apiTemplate,
    apiError: '',
    testState: 'idle',
    testMessage: '',
    proxyInput: getSettings().audioProxy,
    diagSteps: [],
    diagRunning: false,
    diagHosts: [],
    diagRequestHosts: [],
    diagDownloadHosts: [],
    diagDone: false,
    whitelistTip: AUDIO_HOST_HINTS.slice(0, 4).join(' / '),
    storageKB: 0,
    audioCacheCount: 0,
    preloadFileCount: 0,
    bgSummary: '',
    appVersion: APP_VERSION,
    appId: APP_ID,
    aiModel: describeAiRuntime(),
    playerItem: null as SongView | null,
    playerPlaying: false,
    playerLoading: false,
    playerProgress: 0,
    queueCount: 0,
  } as SettingsData,

  unsubscribe: null as (() => void) | null,

  onLoad(query: Record<string, string | undefined>) {
    const raw = String(query.tab ?? '');
    const tab = TAB_ALIAS[raw] ?? 'play';
    this.setData({ tab });
  },

  onShow() {
    applyCurrentChrome();
    this.setData({ themeClass: themeClass(), sources: buildSources() });
    this.refresh();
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

  refresh(): void {
    const settings = getSettings();
    this.setData({
      settings,
      apiInput: settings.apiTemplate,
      proxyInput: settings.audioProxy,
      storageKB: getStorageUsageKB(),
      audioCacheCount: audioCacheCount(),
      preloadFileCount: preloadedFileCount(),
      bgSummary: backgroundSummary(),
      themeClass: themeClass(),
      aiModel: describeAiRuntime(),
    });
  },

  applyPlayer(snapshot: PlayerSnapshot): void {
    const song = snapshot.song;
    this.setData({
      playerItem: song ? toSongView(song) : null,
      playerPlaying: snapshot.playing,
      playerLoading: snapshot.loading,
      playerProgress:
        snapshot.duration > 0
          ? Math.min(100, (snapshot.currentTime / snapshot.duration) * 100)
          : 0,
      queueCount: snapshot.queue.length,
    });
  },

  onTab(event: WechatMiniprogram.BaseEvent): void {
    const raw = String(event.currentTarget.dataset.key ?? 'play');
    const tab = TAB_ALIAS[raw] ?? 'play';
    this.setData({ tab });
  },

  onBack(): void {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
      return;
    }
    wx.switchTab({ url: '/pages/me/me' });
  },

  onHome(): void {
    wx.switchTab({ url: '/pages/index/index' });
  },

  onSearch(): void {
    wx.switchTab({ url: '/pages/search/search' });
  },

  onQuality(event: WechatMiniprogram.BaseEvent): void {
    const raw = String(event.currentTarget.dataset.key ?? '320');
    const quality: Quality = raw === '128' || raw === '999' ? raw : '320';
    this.setData({ settings: saveSettings({ quality }) });
  },

  onMode(event: WechatMiniprogram.BaseEvent): void {
    const raw = String(event.currentTarget.dataset.key ?? 'loop');
    const mode: PlayMode =
      raw === 'order' || raw === 'single' || raw === 'shuffle' ? raw : 'loop';
    player.setMode(mode);
    this.setData({ settings: saveSettings({ playMode: mode }) });
  },

  onAutoNext(event: WechatMiniprogram.CustomEvent<{ value: boolean }>): void {
    this.setData({ settings: saveSettings({ autoNext: event.detail.value }) });
  },

  onSource(event: WechatMiniprogram.BaseEvent): void {
    const raw = String(event.currentTarget.dataset.key ?? 'netease');
    const hit = PLATFORMS.find((item) => item.key === raw);
    if (!hit) return;
    this.setData({ settings: saveSettings({ defaultSource: hit.key }) });
    this.setData({ testState: 'idle', testMessage: '' });
  },

  /** 清掉失败计数，让被暂停的音源立刻重新参与解析 */
  onResetHealth(): void {
    resetHealth();
    this.setData({ sources: buildSources() });
    wx.showToast({ title: '已恢复全部音源', icon: 'none' });
  },

  onAiToggle(event: WechatMiniprogram.CustomEvent<{ value: boolean }>): void {
    this.setData({ settings: saveSettings({ aiEnabled: event.detail.value }) });
  },

  onApiInput(event: WechatMiniprogram.CustomEvent<{ value: string }>): void {
    this.setData({ apiInput: event.detail.value, apiError: '' });
  },

  onSaveApi(): void {
    const value = this.data.apiInput.trim();
    if (value.indexOf('://') < 0 || value.indexOf('{') < 0) {
      this.setData({
        apiError: '地址需要包含 {server} / {type} / {id} 占位符',
      });
      return;
    }
    this.setData({
      settings: saveSettings({ apiTemplate: value }),
      apiError: '',
      testState: 'idle',
      testMessage: '',
    });
    wx.showToast({ title: '接口地址已保存', icon: 'none' });
  },

  onResetApi(): void {
    this.setData({
      apiInput: DEFAULT_API_TEMPLATE,
      apiError: '',
      testState: 'idle',
      testMessage: '',
      settings: saveSettings({ apiTemplate: DEFAULT_API_TEMPLATE }),
    });
  },

  onProxyInput(event: WechatMiniprogram.CustomEvent<{ value: string }>): void {
    this.setData({ proxyInput: event.detail.value });
  },

  onSaveProxy(): void {
    const value = this.data.proxyInput.trim();
    if (value && value.indexOf('http') !== 0) {
      wx.showToast({ title: '请填写完整的 https 地址', icon: 'none' });
      return;
    }
    saveSettings({ audioProxy: value });
    this.setData({ settings: getSettings() });
    wx.showToast({
      title: value ? '已启用音频中转' : '已改为直连音源',
      icon: 'none',
    });
  },

  async onRunDiagnose(): Promise<void> {
    if (this.data.diagRunning) return;
    this.setData({
      diagRunning: true,
      diagDone: false,
      diagHosts: [],
      diagRequestHosts: [],
      diagDownloadHosts: [],
    });
    try {
      const result = await runDiagnose((steps) => {
        this.setData({ diagSteps: steps });
      });
      this.setData({
        diagSteps: result.steps,
        diagHosts: result.hosts,
        diagRequestHosts: result.requestHosts ?? [],
        diagDownloadHosts: result.downloadHosts ?? result.hosts,
        diagDone: true,
      });
      if (result.ok) {
        wx.showToast({ title: '音源链路正常', icon: 'none' });
      }
    } catch (error) {
      console.warn('[settings] diagnose failed', error);
      wx.showToast({ title: '诊断失败，请重试', icon: 'none' });
    } finally {
      this.setData({ diagRunning: false });
    }
  },

  onCopyHost(event: WechatMiniprogram.BaseEvent): void {
    const host = String(event.currentTarget.dataset.host ?? '');
    if (!host) return;
    wx.setClipboardData({ data: host });
  },

  async onTestApi(): Promise<void> {
    if (this.data.testState === 'testing') return;
    this.setData({ testState: 'testing', testMessage: '正在请求…' });
    try {
      const result = await testApi(
        this.data.apiInput.trim() || DEFAULT_API_TEMPLATE,
        this.data.settings.defaultSource,
      );
      const via = `（实际应答：${result.label}）`;
      this.setData({
        testState: 'ok',
        testMessage:
          result.count > 0
            ? `连接正常，返回 ${result.count} 条结果${via}`
            : `连接正常，但没有返回结果${via}`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '连接失败';
      this.setData({ testState: 'fail', testMessage: message });
    }
  },

  onTheme(event: WechatMiniprogram.BaseEvent): void {
    const raw = String(event.currentTarget.dataset.key ?? 'system');
    const theme = raw === 'light' || raw === 'dark' ? raw : 'system';
    saveSettings({ theme });
    applyCurrentChrome();
    this.setData({ settings: getSettings(), themeClass: themeClass() });
  },

  onClearCache(): void {
    clearSearchCache();
    this.refresh();
    wx.showToast({ title: '搜索缓存已清空', icon: 'none' });
  },

  /**
   * 后台连播自检：把最近的时间线摆出来。
   *
   * 真机上没法开控制台的时候，这是唯一能回答「最小化之后到底有没有接着放」
   * 的东西 —— 看时间线里有没有「[后台] 起播《xxx》」就行。
   */
  onShowPlaybackLog(): void {
    const summary = backgroundSummary();
    const text = playbackLogText(8);
    wx.showModal({
      title: '后台连播自检',
      content: `${summary}\n\n${text}`,
      confirmText: '关闭',
      cancelText: '清空记录',
      success: (result) => {
        if (!result.cancel) return;
        clearPlaybackEvents();
        this.refresh();
        wx.showToast({ title: '记录已清空', icon: 'none' });
      },
    });
  },

  onClearAudioCache(): void {
    wx.showModal({
      title: '清空播放地址缓存',
      content: '清掉本机记住的播放地址，下次听这些歌会重新解析一遍，可能稍慢。',
      confirmText: '清空',
      confirmColor: '#ec4c4c',
      success: (result) => {
        if (!result.confirm) return;
        clearAudioCacheMirror();
        // 预下载到本地的音频文件也一起清掉（0.7.5）
        clearPreloadFiles();
        this.refresh();
        wx.showToast({ title: '播放地址缓存已清空', icon: 'none' });
      },
    });
  },

  onClearHistory(): void {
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

  onClearSearchHistory(): void {
    clearSearchHistory();
    this.refresh();
    wx.showToast({ title: '搜索历史已清空', icon: 'none' });
  },

  onClearFavorites(): void {
    wx.showModal({
      title: '清空收藏',
      content: '收藏默认只保存在本机（云同步未开启时没有云端副本），清掉之后无法恢复。',
      confirmText: '清空收藏',
      confirmColor: '#ec4c4c',
      success: (result) => {
        if (!result.confirm) return;
        // 两处都清：storage 里的 v3 键 + services/favorites 的内存迁移标记
        clearFavorites();
        clearFavoriteMirror();
        this.refresh();
        wx.showToast({ title: '收藏已清空', icon: 'none' });
      },
    });
  },

  onResetAll(): void {
    wx.showModal({
      title: '恢复默认设置',
      content: '会清空接口地址、主题、缓存与本地记录，队列也会停止。',
      confirmText: '恢复',
      confirmColor: '#ec4c4c',
      success: (result) => {
        if (!result.confirm) return;
        player.stop();
        clearAllData();
        resetSettings();
        applyCurrentChrome();
        this.refresh();
        this.setData({ themeClass: themeClass() });
        wx.showToast({ title: '已恢复默认', icon: 'none' });
      },
    });
  },

  onCopyLink(event: WechatMiniprogram.BaseEvent): void {
    const url = String(event.currentTarget.dataset.url ?? '');
    if (!url) return;
    wx.setClipboardData({ data: url });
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
