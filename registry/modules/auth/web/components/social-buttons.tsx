'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { useState } from 'react';
import { failureKey, signInSocial } from '../lib/client';

export interface SocialProviderInfo {
  id: 'github' | 'google';
  name: string;
}

/** One button per enabled provider; Better Auth sends the browser to the provider and back. */
export function SocialButtons({
  providers,
  next,
  onError,
}: {
  providers: SocialProviderInfo[];
  next: string;
  onError: (key: string) => void;
}) {
  const t = useT();
  const [starting, setStarting] = useState<string | null>(null);
  if (providers.length === 0) return null;
  return (
    <div className="grid gap-2">
      {providers.map(provider => (
        <Button
          key={provider.id}
          type="button"
          variant="outline"
          disabled={starting !== null}
          onClick={async () => {
            setStarting(provider.id);
            // On success the browser is already on its way to the provider.
            const failure = await signInSocial(provider.id, next);
            if (failure) {
              setStarting(null);
              onError(failureKey(failure));
            }
          }}
        >
          {t('auth.social.continue', { provider: provider.name })}
        </Button>
      ))}
      <p className="my-1 text-center text-xs text-muted-foreground">{t('auth.social.or')}</p>
    </div>
  );
}
