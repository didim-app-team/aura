import type { ReactNode } from 'react';
import { AppHeader, type AgentMenu } from '@/components/shell/AppHeader';
import { AppSidebar } from '@/components/shell/AppSidebar';
import type { ChatHistoryItem } from '@/lib/chat-history';

export type ChatShellProps = {
  title?: string;
  agentMenu?: AgentMenu;
  displayName?: string;
  groups?: Array<{ id: string; name: string }>;
  onNewChat?: () => void;
  onOpenSettings?: () => void;
  onChangePassword?: () => void;
  onManageSecrets?: () => void;
  onLogout?: () => void;
  onRenameDisplayName?: (name: string) => void;
  onLogoClick?: () => void;
  sidebarSearch: string;
  onSidebarSearchChange: (value: string) => void;
  history?: ChatHistoryItem[];
  onSelectHistory?: (item: ChatHistoryItem) => void;
  onRenameHistory?: (sessionId: string, title: string) => void;
  onHideHistory?: (sessionId: string) => void;
  onResummarizeHistory?: (sessionId: string) => void;
  agentLabel?: (agentName: string) => string;
  agentIcon?: (agentName: string, agentVersion: string) => string;
  children: ReactNode;
};

export function ChatShell({
  title,
  agentMenu,
  displayName,
  groups,
  onNewChat,
  onOpenSettings,
  onChangePassword,
  onManageSecrets,
  onLogout,
  onRenameDisplayName,
  onLogoClick,
  sidebarSearch,
  onSidebarSearchChange,
  history,
  onSelectHistory,
  onRenameHistory,
  onHideHistory,
  onResummarizeHistory,
  agentLabel,
  agentIcon,
  children,
}: ChatShellProps) {
  return (
    <div className="flex h-screen overflow-hidden bg-[var(--aura-chat-bg)]">
      <AppSidebar
        search={sidebarSearch}
        onSearchChange={onSidebarSearchChange}
        onLogoClick={onLogoClick}
        history={history}
        onSelectHistory={onSelectHistory}
        onRenameHistory={onRenameHistory}
        onHideHistory={onHideHistory}
        onResummarizeHistory={onResummarizeHistory}
        agentLabel={agentLabel}
        agentIcon={agentIcon}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <AppHeader
          title={title}
          agentMenu={agentMenu}
          displayName={displayName}
          groups={groups}
          onNewChat={onNewChat}
          onOpenSettings={onOpenSettings}
          onChangePassword={onChangePassword}
          onManageSecrets={onManageSecrets}
          onLogout={onLogout}
          onRenameDisplayName={onRenameDisplayName}
        />
        <main className="min-h-0 flex-1 overflow-hidden bg-[var(--aura-chat-bg)] p-4">
          {children}
        </main>
      </div>
    </div>
  );
}
