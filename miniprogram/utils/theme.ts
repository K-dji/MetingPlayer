import { getSettings } from './storage';
import type { ResolvedTheme, ThemeMode } from './types';

interface ChromeColors {
  pageBackground: string;
}

const CHROME: Record<ResolvedTheme, ChromeColors> = {
  light: {
    pageBackground: '#f4f7fa',
  },
  dark: {
    pageBackground: '#0a1317',
  },
};

export function systemTheme(): ResolvedTheme {
  try {
    const info = wx.getSystemInfoSync();
    return info.theme === 'dark' ? 'dark' : 'light';
  } catch (error) {
    console.warn('[theme] system theme failed', error);
    return 'light';
  }
}

export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  return mode === 'system' ? systemTheme() : mode;
}

export function currentTheme(): ResolvedTheme {
  return resolveTheme(getSettings().theme);
}

export function themeClass(): string {
  return currentTheme() === 'dark' ? 'theme-dark' : 'theme-light';
}

/**
 * 同步页面背景与下拉回弹区域。
 * 顶栏是自定义绘制（墨绿渐变），不再调用 setNavigationBarColor。
 */
export function applyChrome(theme: ResolvedTheme): void {
  const colors = CHROME[theme];
  try {
    wx.setBackgroundColor({
      backgroundColor: colors.pageBackground,
      backgroundColorTop: colors.pageBackground,
      backgroundColorBottom: colors.pageBackground,
    });
  } catch (error) {
    console.warn('[theme] background failed', error);
  }
}

export function applyCurrentChrome(): ResolvedTheme {
  const theme = currentTheme();
  applyChrome(theme);
  return theme;
}
