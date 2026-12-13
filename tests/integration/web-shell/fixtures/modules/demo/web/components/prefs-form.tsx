'use client';
import { useT } from '@morojs/stacks/web/react';
import {
  Button,
  Checkbox,
  FormField,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@stack/ui';
import { useState } from 'react';

export function PrefsForm() {
  const t = useT();
  const [notify, setNotify] = useState(true);
  return (
    <form
      className="grid max-w-sm gap-5"
      onSubmit={e => {
        e.preventDefault();
        toast({ title: t('demo.settings.saved'), variant: 'success' });
      }}
    >
      <div className="flex items-center gap-2">
        <Checkbox id="demo-notify" checked={notify} onCheckedChange={v => setNotify(v === true)} />
        <Label htmlFor="demo-notify">{t('demo.settings.notify')}</Label>
      </div>
      <FormField label={t('demo.settings.theme')}>
        {field => (
          <Select defaultValue="comfortable">
            <SelectTrigger {...field}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="compact">{t('demo.settings.compact')}</SelectItem>
              <SelectItem value="comfortable">{t('demo.settings.comfortable')}</SelectItem>
            </SelectContent>
          </Select>
        )}
      </FormField>
      <div>
        <Button type="submit">{t('demo.settings.save')}</Button>
      </div>
    </form>
  );
}
