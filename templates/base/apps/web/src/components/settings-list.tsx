import { getSession, getShell, getT } from '@morojs/stacks/web/react';
import { NavLink } from './nav-link';

/** The side list of /settings: personal panels, then the organisation's when there is one. */
export async function SettingsList() {
  const [t, session] = [await getT(), await getSession()];
  const groups = getShell().settings(session);
  const sections = [
    { key: 'personal', title: t('shell.settings.personal'), panels: groups.user },
    { key: 'organisation', title: t('shell.settings.organisation'), panels: groups.org },
  ].filter(s => s.panels.length > 0);
  if (sections.length === 0) return null;
  return (
    <nav aria-label={t('shell.settings.nav')} className="grid gap-5">
      {sections.map(section => (
        <div key={section.key} className="grid gap-1">
          <h2 className="px-2.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {section.title}
          </h2>
          {section.panels.map(panel => (
            <NavLink key={`${panel.module}/${panel.id}`} href={panel.href} exact>
              {t(panel.label)}
            </NavLink>
          ))}
        </div>
      ))}
    </nav>
  );
}
