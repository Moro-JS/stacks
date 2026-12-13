import * as React from "react"

import { Label } from "@stack/ui/components/label"
import { cn } from "@stack/ui/lib/utils"

interface FieldControlProps {
  id: string
  "aria-describedby"?: string
  "aria-invalid"?: true
}

interface FormFieldProps {
  label: React.ReactNode
  description?: React.ReactNode
  error?: React.ReactNode
  required?: boolean
  id?: string
  className?: string
  /** The control, or a function that receives the ids to put on it. */
  children: React.ReactNode | ((props: FieldControlProps) => React.ReactNode)
}

/** A label, a control, a hint and an error, wired together for assistive technology. */
function FormField({
  label,
  description,
  error,
  required,
  id,
  className,
  children,
}: FormFieldProps) {
  const generated = React.useId()
  const fieldId = id ?? generated
  const describedBy =
    [description ? `${fieldId}-hint` : "", error ? `${fieldId}-error` : ""]
      .filter(Boolean)
      .join(" ") || undefined
  const control =
    typeof children === "function"
      ? children({
          id: fieldId,
          "aria-describedby": describedBy,
          "aria-invalid": error ? true : undefined,
        })
      : children
  return (
    <div data-slot="form-field" className={cn("grid gap-1.5", className)}>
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
  )
}

export { FormField }
export type { FieldControlProps, FormFieldProps }
