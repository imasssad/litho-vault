import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/**
 * shadcn's class helper: clsx for conditionals, tailwind-merge to resolve conflicts.
 *
 * The merge matters for this codebase in particular. Components here are restyled in place while
 * keeping the class names the e2e tests and the hand-written CSS select on (`card`, `btn`,
 * `signer-row`, `mono`, …), so a caller's `className` has to be able to override a default without
 * depending on which one the bundler emitted last. twMerge makes the last utility win by property
 * rather than by source order.
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
