import { APP_VERSION } from '../../config/env';
import { getLayout } from '../../utils/layout';

interface DrawerItem {
  key: string;
  label: string;
  path: string;
  tab: boolean;
}

const ITEMS: readonly DrawerItem[] = [
  { key: 'home', label: '首页', path: '/pages/index/index', tab: true },
  { key: 'search', label: '搜索', path: '/pages/search/search', tab: true },
  { key: 'me', label: '我的', path: '/pages/me/me', tab: true },
  { key: 'favorites', label: '我的收藏', path: '/pages/favorites/favorites', tab: false },
  { key: 'settings', label: '设置', path: '/pages/settings/settings', tab: false },
  { key: 'about', label: '关于', path: '/pages/settings/settings?tab=about', tab: false },
];

Component({
  options: {
    addGlobalClass: true,
  },

  properties: {
    show: { type: Boolean, value: false },
    active: { type: String, value: 'home' },
  },

  data: {
    items: ITEMS,
    version: `v${APP_VERSION}`,
    // 抽屉从屏幕最顶上拉开，必须自己让开状态栏；真实值在 attached 里量
    statusBarHeight: 20,
  },

  lifetimes: {
    attached() {
      this.setData({ statusBarHeight: getLayout().statusBarHeight });
    },
  },

  methods: {
    onClose(): void {
      this.triggerEvent('close');
    },

    onNav(event: WechatMiniprogram.BaseEvent): void {
      const index = Number(event.currentTarget.dataset.index);
      const item = ITEMS[index];
      if (!item) return;
      this.triggerEvent('close');
      if (item.tab) {
        wx.switchTab({
          url: item.path,
          fail: () => {
            wx.reLaunch({ url: item.path });
          },
        });
        return;
      }
      wx.navigateTo({
        url: item.path,
        fail: (error) => {
          console.warn('[drawer] navigate failed', error);
        },
      });
    },

    noop(): void {
      // 阻止点击穿透
    },
  },
});
