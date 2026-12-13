export type ClassValue = string | false | null | undefined | ClassValue[];

/** Joins class names, skipping anything falsy. Later Tailwind classes do not override earlier ones. */
export function cn(...parts: ClassValue[]): string {
  const out: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    out.push(Array.isArray(part) ? cn(...part) : part);
  }
  return out.filter(Boolean).join(' ');
}
