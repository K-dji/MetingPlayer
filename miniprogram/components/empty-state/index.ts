type EmptyStateProps = {
  title: { type: StringConstructor; value: string };
  desc: { type: StringConstructor; value: string };
  action: { type: StringConstructor; value: string };
};

type EmptyStateMethods = {
  onAction(): void;
};

Component<Record<string, never>, EmptyStateProps, EmptyStateMethods, []>({
  options: {
    addGlobalClass: true,
  },

  properties: {
    title: { type: String, value: '这里还很安静' },
    desc: { type: String, value: '' },
    action: { type: String, value: '' },
  },

  data: {},

  methods: {
    onAction(): void {
      this.triggerEvent('action');
    },
  },
});
