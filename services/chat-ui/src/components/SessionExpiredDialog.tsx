import { Button } from '@/components/ui/button';

export type SessionExpiredDialogProps = {
  onRelogin: () => void;
  onClose: () => void;
};

/** Shown when the JWT `exp` passes or an authenticated call returns 401. */
export function SessionExpiredDialog({
  onRelogin,
  onClose,
}: SessionExpiredDialogProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="session-expired-title"
      aria-describedby="session-expired-desc"
    >
      <div className="w-full max-w-sm rounded-lg bg-white p-6 shadow-[var(--shadow-8)]">
        <h2
          id="session-expired-title"
          className="text-base font-semibold text-[var(--aura-chat-ink)]"
        >
          세션 만료
        </h2>
        <p
          id="session-expired-desc"
          className="mt-2 text-sm text-[var(--aura-chat-muted)]"
        >
          세션이 만료되어 로그아웃되었습니다. 다시 로그인하시겠습니까?
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            닫기
          </Button>
          <Button type="button" size="sm" autoFocus onClick={onRelogin}>
            다시 로그인
          </Button>
        </div>
      </div>
    </div>
  );
}
