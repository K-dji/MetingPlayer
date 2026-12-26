import { getLayout, invalidateLayout } from './utils/layout';
import { silentLogin } from './services/auth';
import { player } from './services/player';
import { getSettings } from './utils/storage';
import { applyChrome, resolveTheme } from './utils/theme';

App<IAppOption>({
  globalData: {
    pendingKeyword: '',
    themeClass: 'theme-light',
    statusBarHeight: 20,
    headerHeight: 64,
    isSmall: false,
  },

  onLaunch() {
    const theme = resolveTheme(getSettings().theme);
    this.globalData.themeClass = theme === 'dark' ? 'theme-dark' : 'theme-light';
    applyChrome(theme);

    // 静默登录：初始化云开发，用户无感，收藏直接可用。
    // 失败也不打扰用户，等点收藏时再引导一次。
    void silentLogin();

    // 状态栏 / 胶囊位置只量一次，页面与顶栏组件都读这一份
    const layout = getLayout();
    this.globalData.statusBarHeight = layout.statusBarHeight;
    this.globalData.headerHeight = layout.headerHeight;
    this.globalData.isSmall = layout.isSmall;

    // 跟随系统时，系统切换深浅色后同步页面背景（低版本没有该 API，直接跳过）
    if (typeof wx.onThemeChange === 'function') {
      wx.onThemeChange((result) => {
        if (getSettings().theme !== 'system') return;
        const next = result.theme === 'dark' ? 'dark' : 'light';
        this.globalData.themeClass = next === 'dark' ? 'theme-dark' : 'theme-light';
        applyChrome(next);
      });
    }

    // 横竖屏 / 折叠屏切换：重新量，避免顶栏还按竖屏的胶囊位置避让
    if (typeof wx.onWindowResize === 'function') {
      wx.onWindowResize(() => {
        invalidateLayout();
        const next = getLayout();
        this.globalData.statusBarHeight = next.statusBarHeight;
        this.globalData.headerHeight = next.headerHeight;
        this.globalData.isSmall = next.isSmall;
      });
    }
  },

  /**
   * 切到后台 / 小程序被关掉之前，把「哪首歌、播到第几秒」存下来。
   *
   * 0.7.0 换成背景音频后，切后台甚至退出小程序音乐都会继续播
   * （微信聊天列表顶部会出现悬浮播放卡），但这不代表位置不会丢：
   * 用户点掉浮窗、或系统回收进程，下次就得从头开始。
   * 所以退出前照样记一笔，用户感受上就是「没丢」。
   */
  onHide() {
    // 标记进入后台：之后的自动切歌要用更保守的赋值顺序
    player.setBackground(true);
    player.flushResume();
  },

  /**
   * 回到前台。
   *
   * 微信有个已知问题：小程序直接切后台 / 息屏后，背景音频播完的 onEnded
   * 会被阻塞（部分安卓机型干脆不补发），表现就是「一首播完就没声了，
   * 回来还得手动点一下」。这里主动核对一次真实进度，播完了就自动接上。
   */
  onShow() {
    player.setBackground(false);
    player.recoverEnded();
  },

  onUnload() {
    player.flushResume();
  },
});
