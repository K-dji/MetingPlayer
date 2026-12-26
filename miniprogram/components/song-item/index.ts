import type { SongView } from '../../utils/view';

const EMPTY_ITEM = null as unknown as SongView;

interface SongItemData {
  failed: boolean;
}

type SongItemProps = {
  item: { type: ObjectConstructor; value: SongView };
  active: { type: BooleanConstructor; value: boolean };
  playing: { type: BooleanConstructor; value: boolean };
  showIndex: { type: BooleanConstructor; value: boolean };
  showCover: { type: BooleanConstructor; value: boolean };
};

type SongItemMethods = {
  onTap(): void;
  onCoverError(): void;
};

Component<SongItemData, SongItemProps, SongItemMethods, []>({
  options: {
    addGlobalClass: true,
    multipleSlots: false,
  },

  properties: {
    item: { type: Object, value: EMPTY_ITEM },
    active: { type: Boolean, value: false },
    playing: { type: Boolean, value: false },
    showIndex: { type: Boolean, value: true },
    showCover: { type: Boolean, value: true },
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
    onTap(): void {
      this.triggerEvent('select');
    },
    onCoverError(): void {
      this.setData({ failed: true });
    },
  },
});
