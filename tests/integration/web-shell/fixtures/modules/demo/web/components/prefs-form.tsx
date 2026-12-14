'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { Checkbox } from '@stack/ui/components/checkbox';
import { FormField } from '@stack/ui/components/form-field';
import { Label } from '@stack/ui/components/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@stack/ui/components/select';
import { toast } from '@stack/ui/lib/toast';
import { useState } from 'react';

export function PrefsForm() {
  const t = useT();
  const [notify, setNotify] = useState(true);
  return (
    <form
      className="grid max-w-sm gap-5"
      onSubmit={e => {
        e.preventDefault();
        toast.success(t('demo.settings.saved'));
      }}
    >
      <div className="flex items-center gap-2">
        <Checkbox id="demo-notify" checked={notify} onCheckedChange={v => setNotify(v === true)} />
        <Label htmlFor="demo-notify">{t('demo.settings.notify')}</Label>
      </div>
      <FormField label={t('demo.settings.theme')}>
        {field => (
          <Select
            defaultValue="comfortable"
            items={[
              { value: 'compact', label: t('demo.settings.compact') },
              { value: 'comfortable', label: t('demo.settings.comfortable') },
            ]}
          >
            <SelectTrigger className="w-full" {...field}>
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
