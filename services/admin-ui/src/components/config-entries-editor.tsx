import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { ConfigEntry } from '@/lib/config-entries';

type Props = {
  id: string;
  label?: string;
  entries: ConfigEntry[];
  onChange: (next: ConfigEntry[]) => void;
  /** Extra hint under the editor (e.g. overlay blank-value inherit). */
  hint?: string;
};

function valueRows(value: string): number {
  const lines = (value || '').split('\n').length;
  return Math.min(16, Math.max(3, lines));
}

export function ConfigEntriesEditor({
  id,
  label = 'Config',
  entries,
  onChange,
  hint,
}: Props) {
  function update(index: number, patch: Partial<ConfigEntry>) {
    onChange(entries.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  function addRow() {
    onChange([...entries, { key: '', value: '' }]);
  }

  function removeRow(index: number) {
    if (entries.length <= 1) {
      onChange([{ key: '', value: '' }]);
      return;
    }
    onChange(entries.filter((_, i) => i !== index));
  }

  return (
    <div className="space-y-2">
      <Label htmlFor={`${id}-0-key`}>{label}</Label>
      <div className="space-y-3">
        {entries.map((row, index) => (
          <div
            key={`${id}-${index}`}
            className="grid gap-2 rounded-md border border-neutral-200 p-2 md:grid-cols-[minmax(8rem,1fr)_minmax(12rem,2fr)_auto]"
          >
            <Input
              id={`${id}-${index}-key`}
              value={row.key}
              onChange={(e) => update(index, { key: e.target.value })}
              placeholder="key"
              className="font-mono text-xs md:self-start"
            />
            <Textarea
              id={`${id}-${index}-value`}
              value={row.value}
              onChange={(e) => update(index, { value: e.target.value })}
              placeholder={'value (JSON ok)\n[\n  { "server": "…" }\n]'}
              rows={valueRows(row.value)}
              spellCheck={false}
              className="min-h-[4.5rem] resize-y font-mono text-xs leading-relaxed"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="md:self-start"
              onClick={() => removeRow(index)}
            >
              Remove
            </Button>
          </div>
        ))}
      </div>
      <Button id={`${id}-add`} type="button" variant="outline" size="sm" onClick={addRow}>
        Add field
      </Button>
      <p className="text-xs text-neutral-500">
        {hint ||
          'Objects/arrays show as pretty JSON. Drag the value box corner to resize. Empty keys are ignored. Numbers/bools/JSON parse automatically. No runtime key.'}
      </p>
    </div>
  );
}
