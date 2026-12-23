import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

export function EgressHostsField({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>External addresses</Label>
      <Textarea
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={'www.googleapis.com\napi.example.com:8443'}
        rows={3}
        disabled={disabled}
        className="font-mono text-xs"
      />
      <p className="text-xs text-neutral-500">
        Addresses outside the cluster, one per line (port 443 if omitted). Allowed as soon as the
        source is active, and shared by every bundle. In-cluster services are not listed here.
      </p>
    </div>
  );
}
