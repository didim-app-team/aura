import { create } from 'zustand';
import {
  type ChatSettings,
  loadSettings,
  saveSettings,
} from '@/lib/settings';

type SettingsState = ChatSettings & {
  hydrate: () => void;
  update: (patch: Partial<ChatSettings>) => void;
};

export const useChatSettings = create<SettingsState>((set, get) => ({
  ...loadSettings(null),
  hydrate: () => {
    set(loadSettings());
  },
  update: (patch) => {
    const next = saveSettings({
      tenantId: patch.tenantId ?? get().tenantId,
      principalId: patch.principalId ?? get().principalId,
      adminBearer: patch.adminBearer ?? get().adminBearer,
    });
    set(next);
  },
}));
