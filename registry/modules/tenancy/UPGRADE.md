# Upgrading tenancy

## 1.1.0

The organization settings page is now at `/settings/organization` (it was `/settings/organisation`). The old address redirects to the new one, so bookmarks and links keep working, and nothing needs to be done. Run `morojs-stacks gen` after the update to create the new page; the settings list and every link inside the module already use the new address.

The module's texts now use US spelling ("Organization", "Organizations", "Organization name", "Create organization"). If your tests select these by their text, update them. Message keys, API routes, table names and permissions are unchanged.
