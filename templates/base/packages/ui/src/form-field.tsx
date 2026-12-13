import { useId, type ReactNode } from 'react';
import { cn } from './cn';
import { Label } from './label';

export interface FieldControlProps {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}

export interface FormFieldProps {
  label: ReactNode;
  description?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  id?: string;
  className?: string;
  /** The control, or a function that receives the ids to put on it. */
  children: ReactNode | ((props: FieldControlProps) => ReactNode);
}

/** A label, a control, a hint and an error, wired together for assistive technology. */
export function FormField({
  label,
  description,
  error,
  required,
  id,
  className,
  children,
}: FormFieldProps) {
  const generated = useId();
  const fieldId = id ?? generated;
  const describedBy =
    [description ? `${fieldId}-hint` : '', error ? `${fieldId}-error` : ''].filter(Boolean).join(' ') ||
    undefined;
  const control =
    typeof children === 'function'
      ? children({ id: fieldId, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })
      : children;
  return (
    <div className={cn('grid gap-1.5', className)}>
      <Label htmlFor={fieldId}>
        {label}
        {required ? (
          <span aria-hidden="true" className="ml-0.5 text-destructive">
            *
          </span>
        ) : null}
      </Label>
      {control}
      {description ? (
        <p id={`${fieldId}-hint`} className="text-sm text-muted-foreground">
          {description}
        </p>
      ) : null}
      {error ? (
        <p id={`${fieldId}-error`} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
