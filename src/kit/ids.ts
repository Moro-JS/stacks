import { randomUUID } from 'node:crypto';

/** App-generated primary key; ids are never serial or auto-increment. */
export function newId(): string {
  return randomUUID();
}
