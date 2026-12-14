import { getT } from '@morojs/stacks/web/react';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@stack/ui/components/table';
import type { ParameterRow, SchemaRow } from '@modules/api-docs-contract';

/** The fields of a schema as a table; nested fields are indented under their parent. */
export async function SchemaTable({
  label,
  rows,
  withLocation = false,
}: {
  label: string;
  rows: (SchemaRow | ParameterRow)[];
  withLocation?: boolean;
}) {
  const t = await getT();
  return (
    <Table aria-label={label}>
      <TableHeader>
        <TableRow>
          <TableHead>{t('api-docs.column.name')}</TableHead>
          {withLocation ? <TableHead>{t('api-docs.column.in')}</TableHead> : null}
          <TableHead>{t('api-docs.column.type')}</TableHead>
          <TableHead>{t('api-docs.column.required')}</TableHead>
          <TableHead>{t('api-docs.column.description')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row, index) => (
          <TableRow key={`${index}:${row.name}`}>
            <TableCell style={{ paddingLeft: `${0.5 + row.depth * 1.25}rem` }}>
              <code className="font-mono text-xs">{row.name}</code>
            </TableCell>
            {withLocation ? (
              <TableCell>{'in' in row ? t(`api-docs.in.${row.in}`) : null}</TableCell>
            ) : null}
            <TableCell className="whitespace-normal">
              <code className="font-mono text-xs">{row.type}</code>
              {row.notes.length > 0 ? (
                <span className="block text-xs text-muted-foreground">{row.notes.join(', ')}</span>
              ) : null}
            </TableCell>
            <TableCell>
              {row.required ? t('api-docs.required.yes') : t('api-docs.required.no')}
            </TableCell>
            <TableCell className="whitespace-normal text-muted-foreground">
              {row.description ?? ''}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
