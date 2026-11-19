/**
 * shadcn/ui Button, adapted for this app.
 *
 * Two deliberate differences from the upstream file:
 *
 * 1. No `asChild`. Upstream uses @radix-ui/react-slot for it. This is the origin that signs
 *    transactions, so a dependency earns its place by being needed; nothing here renders a button
 *    as another element. Adding @radix-ui/react-slot later is a one-line change if that stops
 *    being true.
 *
 * 2. Variant and size names match upstream exactly, so a component pasted from shadcn that uses
 *    `buttonVariants({ variant: "outline" })` styles correctly against this file.
 *
 * Colours come from the Tailwind token bridge in styles.css, which points at the app's own CSS
 * variables. So these buttons follow the existing three-way theme (dark, light, system) with no
 * `dark:` variants and nothing to keep in sync.
 *
 * SIZES ARE THIS APP'S, NOT SHADCN'S. Every dimension in this product is deliberately scaled
 * 1.254x (see the note at the top of styles.css: a client decision, not a default), and the
 * buttons were tuned to it. Shipping shadcn's `h-10 px-4` shrank every button in the app and moved
 * enough layout to push the proposal screen 18px past the width of a phone. So the structure, the
 * API and the variant names are shadcn's, and the metrics stay the ones that were chosen here.
 */
import { cva, type VariantProps } from "class-variance-authority";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "../../lib/cn";

export const buttonVariants = cva(
  // Shared: layout, focus ring and the disabled state. `cursor-pointer` is explicit because
  // Tailwind's preflight is not imported, so there is no base reset to inherit it from.
  "inline-flex items-center justify-center gap-[7.5px] whitespace-nowrap rounded-sm font-semibold tracking-[-0.01em] transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary-hover",
        destructive: "bg-danger text-primary-foreground hover:opacity-90",
        outline: "border border-border bg-transparent text-foreground hover:bg-hover",
        secondary: "bg-panel-2 text-foreground border border-border hover:bg-hover",
        ghost: "bg-transparent text-muted-foreground hover:bg-hover hover:text-foreground",
        link: "bg-transparent text-primary underline-offset-4 hover:underline",
      },
      // Matching .btn in styles.css: min-height rather than a fixed height, so a button that has
      // to wrap grows instead of clipping its label.
      size: {
        default: "min-h-[50.2px] px-[22.6px] text-[16.3px]",
        sm: "min-h-[40px] px-[15px] text-[14.5px]",
        lg: "min-h-[58px] px-[28px] text-[18px]",
        icon: "min-h-[50.2px] w-[50.2px] px-0",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  children?: ReactNode;
}

export function Button({ className, variant, size, ...props }: ButtonProps) {
  return <button className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
