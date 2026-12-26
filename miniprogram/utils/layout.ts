/**
 * 手机适配的度量值。
 *
 * 自定义导航栏 (`navigationStyle: custom`) 下，小程序不会帮我们避让任何东西，
 * 状态栏、右上角胶囊、底部安全区全靠自己算。这里统一算一次，顶栏与页面共用。
 */

export interface LayoutMetrics {
  /** 状态栏高度 px */
  statusBarHeight: number;
  /** 顶栏内容行高度 px（胶囊高度 + 上下留白，对齐胶囊中线） */
  navBarHeight: number;
  /** 状态栏 + 内容行 px */
  headerHeight: number;
  /** 右上角胶囊占用的宽度 px（含右边距），用作顶栏右侧留白 */
  capsuleWidth: number;
  /** 胶囊左边缘 x px，调试用 */
  capsuleLeft: number;
  /** 屏幕（窗口）宽 px */
  windowWidth: number;
  /** 屏幕（窗口）高 px */
  windowHeight: number;
  /** 底部安全区 px（全面屏手势条） */
  safeBottom: number;
  /** 是否小屏（iPhone SE / 5.4 寸以下） */
  isSmall: boolean;
  /** 是否大屏（平板 / 折叠屏展开） */
  isLarge: boolean;
  /** 是否横屏 */
  isLandscape: boolean;
  /** 是否低端机（模糊背景、复杂动画要降级） */
  lowEnd: boolean;
}

const DEFAULTS: LayoutMetrics = {
  statusBarHeight: 20,
  navBarHeight: 44,
  headerHeight: 64,
  capsuleWidth: 96,
  capsuleLeft: 278,
  windowWidth: 375,
  windowHeight: 667,
  safeBottom: 0,
  isSmall: false,
  isLarge: false,
  isLandscape: false,
  lowEnd: false,
};

let cached: LayoutMetrics | null = null;
let cachedIOS: boolean | null = null;

/**
 * 是否 iOS。
 * 只用于一件事：iOS 的 InnerAudioContext 不支持 flac / ogg，
 * 选「超高音质」时容易解析到 flac，放不出来，需要降一档。
 */
export function isIOS(): boolean {
  if (cachedIOS !== null) return cachedIOS;
  try {
    const info =
      typeof wx.getDeviceInfo === 'function'
        ? (wx.getDeviceInfo() as { platform?: string })
        : (wx.getSystemInfoSync() as { platform?: string });
    cachedIOS = String(info.platform ?? '').toLowerCase() === 'ios';
  } catch (error) {
    console.warn('[layout] platform detect failed', error);
    cachedIOS = false;
  }
  return cachedIOS;
}

interface WindowInfoLike {
  statusBarHeight?: number;
  windowWidth?: number;
  windowHeight?: number;
  screenWidth?: number;
  screenHeight?: number;
  safeArea?: { bottom?: number; height?: number };
  screenTop?: number;
  benchmarkLevel?: number;
}

function readWindowInfo(): WindowInfoLike {
  try {
    if (typeof wx.getWindowInfo === 'function') {
      return wx.getWindowInfo() as WindowInfoLike;
    }
  } catch (error) {
    console.warn('[layout] getWindowInfo failed', error);
  }
  try {
    return wx.getSystemInfoSync() as WindowInfoLike;
  } catch (error) {
    console.warn('[layout] getSystemInfoSync failed', error);
    return {};
  }
}

/** 性能分只在老接口里有，单独取一次，拿不到就当 0（不降级） */
function readBenchmark(): number {
  try {
    const legacy = wx.getSystemInfoSync() as WindowInfoLike;
    return typeof legacy.benchmarkLevel === 'number' ? legacy.benchmarkLevel : -1;
  } catch (error) {
    console.warn('[layout] benchmark failed', error);
    return -1;
  }
}

export function getLayout(): LayoutMetrics {  if (cached) return cached;

  const info = readWindowInfo();
  const statusBarHeight = info.statusBarHeight ?? DEFAULTS.statusBarHeight;
  const windowWidth =
    info.windowWidth ?? info.screenWidth ?? DEFAULTS.windowWidth;
  const windowHeight =
    info.windowHeight ?? info.screenHeight ?? DEFAULTS.windowHeight;

  let navBarHeight = 44;
  let capsuleLeft = windowWidth - 96;
  let capsuleWidth = 96;

  try {
    const rect = wx.getMenuButtonBoundingClientRect();
    if (rect && rect.height > 0 && rect.left > 0) {
      // 胶囊上下留白对称，内容行高度 = 胶囊高 + 2 倍上间距
      const gap = Math.max(rect.top - statusBarHeight, 4);
      navBarHeight = Math.max(40, Math.min(56, rect.height + gap * 2));
      capsuleLeft = rect.left;
      capsuleWidth = windowWidth - rect.left + 8;
    }
  } catch (error) {
    console.warn('[layout] menu button rect failed', error);
  }

  const safeBottomRaw =
    info.safeArea && typeof info.safeArea.bottom === 'number'
      ? windowHeight - info.safeArea.bottom
      : 0;
  const safeBottom = Math.max(0, Math.round(safeBottomRaw));

  // benchmarkLevel 为 -1 表示拿不到（模拟器），不做降级
  const benchmark =
    typeof info.benchmarkLevel === 'number' ? info.benchmarkLevel : readBenchmark();

  const metrics: LayoutMetrics = {
    statusBarHeight,
    navBarHeight,
    headerHeight: statusBarHeight + navBarHeight,
    capsuleWidth: Math.round(capsuleWidth),
    capsuleLeft: Math.round(capsuleLeft),
    windowWidth,
    windowHeight,
    safeBottom,
    isSmall: windowWidth <= 340,
    isLarge: windowWidth >= 500,
    isLandscape: windowWidth > windowHeight,
    lowEnd: benchmark >= 0 && benchmark < 10,
  };

  cached = metrics;
  return metrics;
}

/** 横竖屏切换、分屏后重新量一次 */
export function invalidateLayout(): void {
  cached = null;
}

/** 750 设计稿的 rpx 换算成 px，用于少数只能写 px 的地方 */
export function rpx2px(rpx: number, windowWidth = getLayout().windowWidth): number {
  return (rpx * windowWidth) / 750;
}
