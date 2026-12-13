import { useT } from '@morojs/stacks/web/react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@modules/auth-contract';

/** The part of a zod schema the forms use, so this package needs no zod of its own. */
interface Schema<T> {
  safeParse(
    value: unknown
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
}

export interface Result<K extends string> {
  /** Message keys by field name. */
  fieldErrors?: Partial<Record<K, string>>;
  /** A message key for a problem with the whole form. */
  formError?: string;
  /** A message key shown as a success note. */
  notice?: string;
}

/**
 * State and behaviour every form here shares: validate with the contract's rules, disable while
 * the request runs, show errors beside their fields, and move focus to the first problem.
 * A handler that returns nothing has started a navigation, so the form stays disabled.
 */
export function useAuthForm<K extends string>() {
  const t = useT();
  const ref = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<K, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // Focus follows the error: the first invalid control, or the summary when nothing is tied to one.
  useEffect(() => {
    if (attempt === 0) return;
    const invalid = ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    (invalid ?? alertRef.current)?.focus();
  }, [attempt]);

  const show = useCallback((result: Result<K>) => {
    setFieldErrors(result.fieldErrors ?? {});
    setFormError(result.formError ?? null);
    setNotice(result.notice ?? null);
    if (result.fieldErrors || result.formError) setAttempt(n => n + 1);
  }, []);

  const handle = useCallback(
    <T>(schema: Schema<T>, run: (values: T) => Promise<Result<K> | void>) =>
      async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (busy.current) return;
        const raw = Object.fromEntries(new FormData(event.currentTarget).entries());
        const parsed = schema.safeParse(raw);
        if (!parsed.success) {
          const errors: Partial<Record<K, string>> = {};
          for (const issue of parsed.error.issues) {
            const name = String(issue.path[0]) as K;
            errors[name] ??= issue.message;
          }
          show({ fieldErrors: errors });
          return;
        }
        busy.current = true;
        setPending(true);
        show({});
        let result: Result<K> | void;
        try {
          result = await run(parsed.data);
        } catch {
          result = { formError: 'auth.error.generic' };
        }
        if (result) {
          busy.current = false;
          setPending(false);
          show(result);
        }
      },
    [show]
  );

  const say = useCallback(
    (key: string | undefined) =>
      key ? t(key, { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH }) : undefined,
    [t]
  );

  return { ref, alertRef, pending, fieldErrors, formError, notice, handle, say };
}

export type AuthForm<K extends string> = ReturnType<typeof useAuthForm<K>>;
