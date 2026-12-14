import * as React from "react"

import { Badge } from "@stack/ui/components/badge"
import { cn } from "@stack/ui/lib/utils"

type StatusTone = "neutral" | "info" | "success" | "warning" | "destructive"

const tones: Record<StatusTone, string> = {
  neutral: "",
  info: "bg-primary/10 text-primary dark:bg-primary/20",
  success: "bg-success/15 text-success",
  warning: "bg-warning/15 text-warning",
  destructive: "",
}

/** A Badge coloured by what it reports: a status, a state, an outcome. */
function StatusBadge({
  tone = "neutral",
  className,
  ...props
}: Omit<React.ComponentProps<typeof Badge>, "variant"> & { tone?: StatusTone }) {
  return (
    <Badge
      variant={tone === "destructive" ? "destructive" : tone === "neutral" ? "secondary" : "ghost"}
      className={cn(tones[tone], className)}
      {...props}
    />
  )
}

export { StatusBadge }
export type { StatusTone }
