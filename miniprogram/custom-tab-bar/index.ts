interface TabItem {
  key: string;
  label: string;
  path: string;
}

const TABS: readonly TabItem[] = [
  { key: 'home', label: '首页', path: '/pages/index/index' },
  { key: 'search', label: '搜索', path: '/pages/search/search' },
  { key: 'me', label: '我的', path: '/pages/me/me' },
];

Component({
  options: {
    addGlobalClass: true,
  },

  data: {
    selected: 0,
    themeClass: 'theme-light',
    tabs: TABS,
  },

  methods: {
    onSwitch(event: WechatMiniprogram.BaseEvent): void {
      const index = Number(event.currentTarget.dataset.index);
      const tab = TABS[index];
      if (!tab || index === this.data.selected) return;
      wx.switchTab({
        url: tab.path,
        fail: (error) => {
          console.warn('[tabbar] switch failed', error);
        },
      });
    },
  },
});
