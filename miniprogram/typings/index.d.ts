interface IAppOption {
  globalData: {
    /** 首页 -> 搜索页 携带的关键词（tabBar 无法带 query） */
    pendingKeyword: string;
    /** 当前主题类名，供页面首次渲染使用 */
    themeClass: string;
    /** 状态栏高度（px），自定义顶栏使用 */
    statusBarHeight: number;
    /** 顶栏总高度（状态栏 + 内容行，px） */
    headerHeight: number;
    /** 是否小屏 */
    isSmall: boolean;
  };
  /** 切到后台：把播放进度存下来，下次打开能接着听 */
  onHide?: () => void;
  /** 小程序被关闭前：同上，最后再存一次 */
  onUnload?: () => void;
}
