import { getLayout, invalidateLayout } from '../../utils/layout';

interface BarData {
  statusBarHeight: number;
  /** 顶栏内容行（不含状态栏）px */
  navBarHeight: number;
  /** 整条顶栏高度 px = 状态栏 + 内容行 */
  barHeight: number;
  /** 占位块高度 px：顶栏高度 + 内容区上浮的 28rpx */
  placeholderHeight: number;
  /** 右上角胶囊占用宽度 px，顶栏右侧要空出来 */
  capsuleRight: number;
  isSmall: boolean;
  isLarge: boolean;
}

function measure(): BarData {
  const layout = getLayout();
  const overlap = (28 * layout.windowWidth) / 750;
  return {
    statusBarHeight: layout.statusBarHeight,
    navBarHeight: layout.navBarHeight,
    barHeight: layout.headerHeight,
    placeholderHeight: Math.round(layout.headerHeight + overlap),
    // 胶囊本体宽度之外，右侧还有约 7px 的边距，再留一点余量，
    // 保证顶栏内容永远碰不到胶囊（右上角我们是完全不放控件的）
    capsuleRight: layout.capsuleWidth + 16,
    isSmall: layout.isSmall,
    isLarge: layout.isLarge,
  };
}

/**
 * 首帧用的兜底值。
 * 不在模块顶层调用 measure()：组件可能在 onLaunch 之前就被 require，
 * 那时 getMenuButtonBoundingClientRect() 还拿不到胶囊位置，量出来是全 0，
 * 而 getLayout() 会把这份错数据缓存下来。
 */
const FALLBACK: BarData = {
  statusBarHeight: 20,
  navBarHeight: 44,
  barHeight: 64,
  placeholderHeight: 78,
  capsuleRight: 96,
  isSmall: false,
  isLarge: false,
};

/** 每个顶栏实例的刷新函数，横竖屏切换时统一重算 */
const refreshers = new Map<object, () => void>();
let listeningResize = false;

function listenResize(): void {
  if (listeningResize || typeof wx.onWindowResize !== 'function') return;
  listeningResize = true;
  wx.onWindowResize(() => {
    invalidateLayout();
    refreshers.forEach((refresh) => refresh());
  });
}

Component({
  options: {
    addGlobalClass: true,
  },

  properties: {
    back: { type: Boolean, value: false },
    /** 为 true 时不渲染占位块，由页面自己处理（例如沉浸式播放页） */
    noPlaceholder: { type: Boolean, value: false },
  },

  data: FALLBACK,

  lifetimes: {
    attached() {
      this.setData(measure());
      refreshers.set(this, () => this.setData(measure()));
      // 横竖屏切换、折叠屏展开后要重新避让胶囊
      listenResize();
    },
    detached() {
      refreshers.delete(this);
    },
  },

  methods: {
    onMenu(): void {
      this.triggerEvent('menu');
    },
    onSearch(): void {
      this.triggerEvent('search');
    },
    onHome(): void {
      this.triggerEvent('home');
    },
    onBack(): void {
      this.triggerEvent('back');
    },
  },
});
