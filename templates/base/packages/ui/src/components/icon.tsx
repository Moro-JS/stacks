import {
  ActivityIcon,
  BellIcon,
  Building2Icon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CircleIcon,
  CreditCardIcon,
  FileIcon,
  HouseIcon,
  InboxIcon,
  KeyRoundIcon,
  LayoutDashboardIcon,
  ListIcon,
  LogOutIcon,
  MailIcon,
  MenuIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  ShieldIcon,
  UserIcon,
  UsersIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react"

import { cn } from "@stack/ui/lib/utils"

// A module names an icon as a string in `nav[].icon`; these are the names it can use. Anything
// else draws a dot. For any other lucide icon, import it from "lucide-react" in your own code.
const icons: Record<string, LucideIcon> = {
  home: HouseIcon,
  dashboard: LayoutDashboardIcon,
  user: UserIcon,
  users: UsersIcon,
  building: Building2Icon,
  settings: SettingsIcon,
  list: ListIcon,
  shield: ShieldIcon,
  "credit-card": CreditCardIcon,
  bell: BellIcon,
  search: SearchIcon,
  menu: MenuIcon,
  x: XIcon,
  "chevron-down": ChevronDownIcon,
  check: CheckIcon,
  plus: PlusIcon,
  mail: MailIcon,
  key: KeyRoundIcon,
  file: FileIcon,
  activity: ActivityIcon,
  inbox: InboxIcon,
  alert: CircleAlertIcon,
  logout: LogOutIcon,
}

function Icon({
  name,
  className,
  ...props
}: Omit<React.ComponentProps<"svg">, "children"> & { name: string }) {
  const Glyph = icons[name] ?? CircleIcon
  return (
    <Glyph
      data-slot="icon"
      aria-hidden="true"
      className={cn("size-4 shrink-0", className)}
      {...props}
    />
  )
}

export { Icon }
