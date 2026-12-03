import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { Drawer } from '@/components/Drawer';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  chatSettingsSchema,
  type ChatSettings,
} from '@/lib/settings';
import { useChatSettings } from '@/stores/settings';

export type SettingsDrawerProps = {
  open: boolean;
  onClose: () => void;
};

export function SettingsDrawer({ open, onClose }: SettingsDrawerProps) {
  const tenantId = useChatSettings((s) => s.tenantId);
  const principalId = useChatSettings((s) => s.principalId);
  const adminBearer = useChatSettings((s) => s.adminBearer);
  const update = useChatSettings((s) => s.update);

  const form = useForm<ChatSettings>({
    resolver: zodResolver(chatSettingsSchema),
    defaultValues: { tenantId, principalId, adminBearer },
  });

  useEffect(() => {
    if (open) {
      form.reset({ tenantId, principalId, adminBearer });
    }
  }, [open, tenantId, principalId, adminBearer, form]);

  function onSubmit(values: ChatSettings) {
    update(values);
    onClose();
  }

  return (
    <Drawer
      open={open}
      title="Settings"
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="chat-settings-form">
            Save
          </Button>
        </div>
      }
    >
      <form
        id="chat-settings-form"
        className="grid gap-4"
        onSubmit={form.handleSubmit(onSubmit)}
      >
        <p className="text-sm text-neutral-500">
          Lab credentials stay off the main chat surface. Values persist in
          localStorage.
        </p>
        <div className="grid gap-2">
          <Label htmlFor="tenantId">Tenant ID</Label>
          <Input id="tenantId" {...form.register('tenantId')} />
          {form.formState.errors.tenantId && (
            <p className="text-xs text-red-600">Required</p>
          )}
        </div>
        <div className="grid gap-2">
          <Label htmlFor="principalId">Principal ID</Label>
          <Input id="principalId" {...form.register('principalId')} />
          {form.formState.errors.principalId && (
            <p className="text-xs text-red-600">Required</p>
          )}
        </div>
        <div className="grid gap-2">
          <Label htmlFor="adminBearer">Admin bearer (catalog)</Label>
          <Input
            id="adminBearer"
            type="password"
            autoComplete="off"
            {...form.register('adminBearer')}
          />
          {form.formState.errors.adminBearer && (
            <p className="text-xs text-red-600">Required</p>
          )}
        </div>
      </form>
    </Drawer>
  );
}
