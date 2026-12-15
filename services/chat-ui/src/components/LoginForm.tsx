import { type FormEvent, useState } from 'react';
import { FormErrorAlert } from '@/components/FormErrorAlert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { userMessageForApiError } from '@/lib/api-error';
import { loginLocal, saveSession, type ChatSession } from '@/lib/auth-session';

export type LoginFormProps = {
  defaultTenantId?: string;
  /** Info banner above the form (e.g. session expired). */
  notice?: string;
  onSuccess: (session: ChatSession) => void;
};

export function LoginForm({
  defaultTenantId = '',
  notice,
  onSuccess,
}: LoginFormProps) {
  const [tenantId, setTenantId] = useState(defaultTenantId);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await loginLocal({ tenantId, username, password });
      const session = saveSession({
        token: res.token,
        tenantId: res.tenantId,
        principalId: res.principalId,
        exp: res.exp,
        username: username.trim(),
      });
      onSuccess(session);
    } catch (err) {
      setError(userMessageForApiError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-[70vh] items-center justify-center px-4">
      <form
        className="w-full max-w-sm space-y-4 rounded-lg border border-[var(--aura-chat-border)] bg-white p-6 shadow-[var(--shadow-4)]"
        onSubmit={(e) => void onSubmit(e)}
      >
        <div>
          <h1 className="text-lg font-semibold text-[var(--aura-chat-ink)]">
            Aura 로그인
          </h1>
          <p className="mt-1 text-sm text-[var(--aura-chat-muted)]">
            local AuthN · 계정은 관리자가 발급합니다.
          </p>
        </div>
        {notice ? (
          <p
            className="rounded-md border border-[var(--aura-chat-border)] bg-[#F7F7F7] px-3 py-2 text-sm text-[var(--aura-chat-ink)]"
            role="status"
          >
            {notice}
          </p>
        ) : null}
        <div className="grid gap-2">
          <Label htmlFor="login-tenant">Tenant</Label>
          <Input
            id="login-tenant"
            value={tenantId}
            onChange={(e) => setTenantId(e.target.value)}
            autoComplete="organization"
            placeholder="테넌트 이름 (또는 UUID)"
            required
          />
          <p className="text-xs text-[var(--aura-chat-tertiary)]">
            Admin에 등록된 display_name을 입력합니다. UUID도 허용됩니다.
          </p>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="login-username">Username</Label>
          <Input
            id="login-username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            required
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="login-password">Password</Label>
          <Input
            id="login-password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
          />
        </div>
        {error ? <FormErrorAlert message={error} /> : null}
        <Button type="submit" className="w-full" disabled={busy}>
          {busy ? '로그인 중…' : '로그인'}
        </Button>
      </form>
    </div>
  );
}
