import * as React from "react"

import { Avatar, AvatarFallback, AvatarImage } from "@stack/ui/components/avatar"

function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return "?"
  const first = words[0][0]
  const last = words.length > 1 ? words[words.length - 1][0] : ""
  return `${first}${last}`.toUpperCase()
}

/** An Avatar for a person: their picture, or their initials, labelled with their name. */
function UserAvatar({
  name,
  src,
  size,
  className,
}: {
  /** The person's name or email; the initials come from it. */
  name: string
  src?: string
  size?: "default" | "sm" | "lg"
  className?: string
}) {
  return (
    <Avatar size={size} className={className}>
      {src ? <AvatarImage src={src} alt={name} /> : null}
      <AvatarFallback aria-label={name}>{initialsOf(name)}</AvatarFallback>
    </Avatar>
  )
}

export { UserAvatar }
