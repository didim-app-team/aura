import { ArrowRight, Eye, EyeOff } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import symbolUrl from '@/assets/icons/agent/logo/symbol.svg';
import { FormErrorAlert } from '@/components/FormErrorAlert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { userMessageForApiError } from '@/lib/api-error';
import { loginLocal, saveSession, type ChatSession } from '@/lib/auth-session';
import {
  clearRememberedLogin,
  loadRememberedLogin,
  saveRememberedLogin,
} from '@/lib/remember-login';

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
  const [remembered] = useState(() => loadRememberedLogin());
  const [tenantId, setTenantId] = useState(
    remembered?.tenantId || defaultTenantId,
  );
  const [username, setUsername] = useState(remembered?.username ?? '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(Boolean(remembered));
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
      if (remember) saveRememberedLogin({ tenantId, username });
      else clearRememberedLogin();
      onSuccess(session);
    } catch (err) {
      setError(userMessageForApiError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen bg-white">
      <section className="hidden flex-1 flex-col items-center justify-center gap-4 bg-[var(--aura-chat-bg)] px-10 text-center md:flex">
        <img src={symbolUrl} alt="" className="h-24 w-24" />
        <p className="text-4xl font-bold tracking-tight text-[var(--aura-chat-ink)]">
          Aura
        </p>
        <h1 className="mt-2 text-2xl font-bold text-[var(--aura-chat-ink)]">
          차세대 AI 에이전트 플랫폼
        </h1>
        <p className="max-w-md text-sm leading-relaxed text-[var(--aura-chat-muted)]">
          나만의 에이전트를 만들고, MCP 도구와 사내 데이터를 연결해
          <br />
          업무에 바로 활용하세요.
        </p>
      </section>
      <section className="flex flex-1 items-center justify-center px-6 py-10">
        <form
          className="w-full max-w-md space-y-5"
          onSubmit={(e) => void onSubmit(e)}
        >
          <div className="flex items-center gap-2 md:hidden">
            <img src={symbolUrl} alt="" className="size-8" />
            <span className="text-xl font-bold text-[var(--aura-chat-ink)]">Aura</span>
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
              placeholder="아이디를 입력해주세요."
              required
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="login-password">Password</Label>
            <div className="relative">
              <Input
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                placeholder="비밀번호를 입력해주세요."
                className="pr-10"
                required
              />
              <button
                type="button"
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--aura-chat-muted)] hover:text-[var(--aura-chat-ink)]"
                aria-label={showPassword ? '비밀번호 숨기기' : '비밀번호 보기'}
                aria-pressed={showPassword}
                onClick={() => setShowPassword((v) => !v)}
              >
                {showPassword ? (
                  <EyeOff className="size-4" />
                ) : (
                  <Eye className="size-4" />
                )}
              </button>
            </div>
          </div>
          <label className="flex w-fit cursor-pointer items-center gap-2 text-sm text-[var(--aura-chat-ink)]">
            <input
              type="checkbox"
              className="size-4 accent-[var(--aura-chat-accent)]"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            아이디 저장
          </label>
          {error ? <FormErrorAlert message={error} /> : null}
          <Button
            type="submit"
            className="h-11 w-full text-sm shadow-[var(--shadow-4)]"
            disabled={busy}
          >
            {busy ? (
              '로그인 중…'
            ) : (
              <>
                Aura 시작하기
                <ArrowRight className="size-4" />
              </>
            )}
          </Button>
          <p className="border-t border-[var(--aura-chat-border)] pt-4 text-center text-xs text-[var(--aura-chat-tertiary)]">
            계정 발급·비밀번호 초기화는 관리자에게 문의하세요.
          </p>
        </form>
      </section>
    </div>
  );
}
