import errorUrl from '@/assets/icons/status/error.svg';

export type FormErrorAlertProps = {
  message: string;
};

/** Inline form error — same voice as ErrorToast (icon + danger copy). */
export function FormErrorAlert({ message }: FormErrorAlertProps) {
  return (
    <div
      className="flex items-start gap-2 rounded-lg border border-[var(--aura-chat-danger)] bg-[#FEF2F2] px-3 py-2 text-sm text-[var(--aura-chat-danger)]"
      role="alert"
    >
      <img src={errorUrl} alt="" className="mt-0.5 size-4 shrink-0" />
      <p className="min-w-0 break-words">{message}</p>
    </div>
  );
}
