// SPDX license identifiers a module may declare. The common ones, not the whole list: a module
// with a rarer license can use a `LicenseRef-` identifier, which is valid SPDX.
const IDS = `0BSD AGPL-3.0-only AGPL-3.0-or-later Apache-1.1 Apache-2.0 Artistic-2.0 BlueOak-1.0.0
BSD-1-Clause BSD-2-Clause BSD-2-Clause-Patent BSD-3-Clause BSD-3-Clause-Clear BSD-4-Clause BSL-1.0
CC-BY-3.0 CC-BY-4.0 CC-BY-SA-4.0 CC0-1.0 CDDL-1.0 CDDL-1.1 ECL-2.0 EPL-1.0 EPL-2.0 EUPL-1.1 EUPL-1.2
GPL-2.0-only GPL-2.0-or-later GPL-3.0-only GPL-3.0-or-later ISC LGPL-2.1-only LGPL-2.1-or-later
LGPL-3.0-only LGPL-3.0-or-later MIT MIT-0 MPL-1.1 MPL-2.0 MS-PL MS-RL NCSA OFL-1.1 PostgreSQL
Python-2.0 Unicode-DFS-2016 Unlicense UPL-1.0 Vim WTFPL X11 Zlib ZPL-2.1 BUSL-1.1 Elastic-2.0
SSPL-1.0 Fair PolyForm-Noncommercial-1.0.0 PolyForm-Small-Business-1.0.0`.split(/\s+/);
const known = new Set(IDS.map(s => s.toLowerCase()));

function validId(id: string): boolean {
  if (/^(DocumentRef-[A-Za-z0-9.-]+:)?LicenseRef-[A-Za-z0-9.-]+$/.test(id)) return true;
  return known.has(id.replace(/\+$/, '').toLowerCase());
}

/** True for an SPDX license expression such as `MIT`, `Apache-2.0 OR MIT` or `GPL-2.0-only WITH Classpath-exception-2.0`. */
export function isSpdxExpression(text: string): boolean {
  const tokens = text.replace(/\(/g, ' ( ').replace(/\)/g, ' ) ').split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  let pos = 0;
  const simple = (): boolean => {
    const id = tokens[pos];
    if (id === undefined || !validId(id)) return false;
    pos++;
    if (tokens[pos]?.toUpperCase() === 'WITH') {
      pos++;
      if (!/^[A-Za-z0-9.-]+$/.test(tokens[pos] ?? '')) return false;
      pos++;
    }
    return true;
  };
  const atom = (): boolean => {
    if (tokens[pos] === '(') {
      pos++;
      if (!expr() || tokens[pos] !== ')') return false;
      pos++;
      return true;
    }
    return simple();
  };
  const expr = (): boolean => {
    if (!atom()) return false;
    while (['AND', 'OR'].includes(tokens[pos]?.toUpperCase() ?? '')) {
      pos++;
      if (!atom()) return false;
    }
    return true;
  };
  return expr() && pos === tokens.length;
}
