import type { ReactNode } from 'react';
import { AppHeader } from '@/components/shell/AppHeader';
import { AppSidebar } from '@/components/shell/AppSidebar';

export type ChatShellProps = {
  title?: string;
  onNewChat?: () => void;
  onOpenSettings: () => void;
  onLogoClick?: () => void;
  sidebarSearch: string;
  onSidebarSearchChange: (value: string) => void;
  children: ReactNode;
};

export function ChatShell({
  title,
  onNewChat,
  onOpenSettings,
  onLogoClick,
  sidebarSearch,
  onSidebarSearchChange,
  children,
}: ChatShellProps) {
  return (
    <div className="flex h-screen overflow-hidden bg-[var(--aura-chat-bg)]">
      <AppSidebar
        search={sidebarSearch}
        onSearchChange={onSidebarSearchChange}
        onLogoClick={onLogoClick}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <AppHeader
          title={title}
          onNewChat={onNewChat}
          onOpenSettings={onOpenSettings}
        />
        <main className="min-h-0 flex-1 overflow-hidden bg-[var(--aura-chat-bg)] p-4">
          {children}
        </main>
      </div>
    </div>
  );
}
