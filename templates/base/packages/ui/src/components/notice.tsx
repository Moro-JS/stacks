import { CircleAlertIcon, CircleCheckIcon, InfoIcon, TriangleAlertIcon } from "lucide-react"
import * as React from "react"

import { Alert, AlertDescription, AlertTitle } from "@stack/ui/components/alert"
import { cn } from "@stack/ui/lib/utils"

type NoticeVariant = "info" | "success" | "warning" | "destructive"

const tones: Record<NoticeVariant, { icon: React.ElementType; className: string }> = {
  info: { icon: InfoIcon, className: "" },
  success: { icon: CircleCheckIcon, className: "border-success/40 [&>svg]:text-success" },
  warning: { icon: TriangleAlertIcon, className: "border-warning/40 [&>svg]:text-warning" },
  destructive: { icon: CircleAlertIcon, className: "" },
}

/**
 * A message in the page: an Alert with an icon, a tone and an optional title. Warnings and
 * errors are announced at once (role "alert"); information and success politely (role "status").
 */
function Notice({
  variant = "info",
  title,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "title"> & {
  variant?: NoticeVariant
  title?: React.ReactNode
}) {
  const { icon: Glyph, className: tone } = tones[variant]
  return (
    <Alert
      data-slot="notice"
      variant={variant === "destructive" ? "destructive" : "default"}
      role={variant === "destructive" || variant === "warning" ? "alert" : "status"}
      className={cn(tone, className)}
      {...props}
    >
      <Glyph aria-hidden="true" />
      {title ? <AlertTitle>{title}</AlertTitle> : null}
      {children ? (
        <AlertDescription className={title ? undefined : "col-start-2 text-foreground"}>
          {children}
        </AlertDescription>
      ) : null}
    </Alert>
  )
}

export { Notice }
export type { NoticeVariant }
