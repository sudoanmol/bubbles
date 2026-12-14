/**
 * Joins class names, skipping falsy ones. It doesn't resolve Tailwind conflicts: never combine two utilities for the
 * same property under the same variant (say `size-11` and `size-7`), because then the stylesheet's order picks the
 * winner, not the order here. Leave a default out of a component when callers override it.
 */
export function cn(...classes: (string | false | 0 | null | undefined)[]) {
  return classes.filter(Boolean).join(' ')
}

/** A Base UI part's props with `className` as a plain string (no state function), so `cn` can join it. */
export type WithClassName<P> = Omit<P, 'className'> & { className?: string }
