import { redirect } from 'next/navigation';

// `/settings/organisation` was the address of the organization settings page in 1.0. Bookmarks,
// links in old emails and open tabs still use it, so it sends the visitor to the new one.
export default function LegacyOrganizationSettingsRedirect(): never {
  redirect('/settings/organization');
}
