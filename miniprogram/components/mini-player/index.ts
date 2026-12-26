import type { SongView } from '../../utils/view';

const EMPTY_ITEM = null as unknown as SongView;

interface MiniPlayerData {
  failed: boolean;
}

type MiniPlayerProps = {
  item: { type: ObjectConstructor; value: SongView };
  playing: { type: BooleanConstructor; value: boolean };
  loading: { type: BooleanConstructor; value: boolean };
  progress: { type: NumberConstructor; value: number };
  queueCount: { type: NumberConstructor; value: number };
  aboveTab: { type: BooleanConstructor; value: boolean };
};

type MiniPlayerMethods = {
  onOpen(): void;
  onToggle(): void;
  onQueue(): void;
  onCoverError(): void;
};

Component<MiniPlayerData, MiniPlayerProps, MiniPlayerMethods, []>({
  options: {
    addGlobalClass: true,
  },

  properties: {
    item: { type: Object, value: EMPTY_ITEM },
    playing: { type: Boolean, value: false },
    loading: { type: Boolean, value: false },
    progress: { type: Number, value: 0 },
    queueCount: { type: Number, value: 0 },
    aboveTab: { type: Boolean, value: true },
  },

  data: {
    failed: false,
  },

  observers: {
    'item.id'() {
      this.setData({ failed: false });
    },
  },

  methods: {
    onOpen(): void {
      this.triggerEvent('open');
    },
    onToggle(): void {
      this.triggerEvent('toggle');
    },
    onQueue(): void {
      this.triggerEvent('queue');
    },
    onCoverError(): void {
      this.setData({ failed: true });
    },
  },
});
