/**
 * shadcn/ui Card, adapted for this app.
 *
 * The one adaptation that matters: every part keeps the class name the existing code and tests
 * already select on — `card`, `card-header`, `card-actions`. The e2e suite closes on `.card` to
 * find the panel a control sits in, and the hand-written CSS still styles nested elements through
 * those names, so the hooks stay and Tailwind utilities do the visual work beside them.
 *
 * Keep them. Dropping `card` is not a cosmetic change: it breaks test selectors in
 * apps/web/e2e/flows.spec.ts and loosens rules in styles.css that target children of a card.
 */
import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../../lib/cn";

export function Card({ className, ...props }: HTMLAttributes<HTMLElement>) {
  return (
    <section
      className={cn(
        "card rounded-lg border border-border bg-card text-card-foreground shadow-panel",
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  // flex-wrap and the exact gap match .card-header in styles.css: on a phone the title and the
  // actions have to be able to wrap onto two lines rather than widen the card.
  return (
    <header
      className={cn("card-header flex flex-wrap items-center justify-between gap-[10.1px] mb-[17.6px]", className)}
      {...props}
    />
  );
}

/**
 * Deliberately carries no type utilities. Upstream shadcn sets `text-base font-medium`, which here
 * would be 16px/500 against this app's h2 of 18.8px/600 — and because utilities beat the base
 * layer, it would silently shrink the title on all 17 screens. The scaled typography is a client
 * decision, so the base rule keeps it and this component only renders the element.
 */
export function CardTitle({ className, children }: { className?: string; children: ReactNode }) {
  return <h2 className={cn(className)}>{children}</h2>;
}

export function CardDescription({ className, children }: { className?: string; children: ReactNode }) {
  return <p className={cn("text-sm text-muted-foreground", className)}>{children}</p>;
}

export function CardActions({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("card-actions flex items-center gap-2", className)} {...props} />;
}

export function CardContent({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("card-content", className)} {...props} />;
}

export function CardFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("card-footer flex items-center gap-2", className)} {...props} />;
}
