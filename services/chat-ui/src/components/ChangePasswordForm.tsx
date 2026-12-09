import { type FormEvent, useState } from 'react';
import { FormErrorAlert } from '@/components/FormErrorAlert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { userMessageForApiError } from '@/lib/api-error';
import { changePasswordLocal } from '@/lib/auth-session';

export type ChangePasswordFormProps = {
  token: string;
  onDone?: () => void;
};

export function ChangePasswordForm({ token, onDone }: ChangePasswordFormProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setOk(false);
    if (newPassword !== confirm) {
      setError('새 비밀번호가 일치하지 않습니다.');
      return;
    }
    setBusy(true);
    try {
      await changePasswordLocal({
        token,
        currentPassword,
        newPassword,
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirm('');
      setOk(true);
      onDone?.();
    } catch (err) {
      setError(userMessageForApiError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="grid gap-3" onSubmit={(e) => void onSubmit(e)}>
      <p className="text-sm text-[var(--aura-chat-muted)]">
        현재 비밀번호를 확인한 뒤 새 비밀번호로 변경합니다.
      </p>
      <div className="grid gap-2">
        <Label htmlFor="pw-current">현재 비밀번호</Label>
        <Input
          id="pw-current"
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          required
        />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="pw-new">새 비밀번호</Label>
        <Input
          id="pw-new"
          type="password"
          autoComplete="new-password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          required
        />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="pw-confirm">새 비밀번호 확인</Label>
        <Input
          id="pw-confirm"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          required
        />
      </div>
      {error ? <FormErrorAlert message={error} /> : null}
      {ok ? (
        <p className="text-sm text-[var(--aura-chat-accent)]" role="status">
          비밀번호가 변경되었습니다.
        </p>
      ) : null}
      <Button type="submit" disabled={busy}>
        {busy ? '변경 중…' : '비밀번호 변경'}
      </Button>
    </form>
  );
}
