"use client"

import { XIcon } from "lucide-react"

import { Button } from "@stack/ui/components/button"
import { DialogClose } from "@stack/ui/components/dialog"
import { cn } from "@stack/ui/lib/utils"

/**
 * The corner close button of a Dialog or Sheet, with a label you supply (the stock one says
 * "Close" in English). Use it with `showCloseButton={false}` on the content.
 */
function DialogCloseButton({
  label,
  className,
}: {
  label: string
  className?: string
}) {
  return (
    <DialogClose
      data-slot="dialog-close-button"
      render={
        <Button
          variant="ghost"
          size="icon-sm"
          className={cn("absolute top-2 right-2", className)}
        />
      }
    >
      <XIcon />
      <span className="sr-only">{label}</span>
    </DialogClose>
  )
}

export { DialogCloseButton }
