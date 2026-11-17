export { LithoVaultApp, navigate } from "./App";
export type { PlatformConnector, PlatformOptions } from "./platform";
export { ReviewPanel } from "./components/ReviewPanel";

/**
 * Motion. `SmoothScroll` is mounted by the app rather than by the shared screens on purpose: the
 * web and desktop apps want it, and the extension popup does not — it is a few hundred pixels tall,
 * so there is nothing to smooth, and it is the surface used to approve transactions.
 */
export { SmoothScroll, prefersReducedMotion, REDUCED_MOTION_QUERY } from "./motion/SmoothScroll";
export { useReveal, type RevealOptions } from "./motion/reveal";

/** shadcn primitives, for screens as they are converted and for components pasted from shadcn. */
export { Button as UIButton, buttonVariants, type ButtonProps } from "./components/ui/button";
export {
  Card as UICard,
  CardActions,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "./components/ui/card";
export { cn } from "./lib/cn";
