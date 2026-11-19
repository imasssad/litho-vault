/**
 * Lenis smooth scrolling for the page.
 *
 * Mounted by the web and desktop apps. NOT by the browser extension: its popup is a few hundred
 * pixels tall, so there is nothing to smooth, and adding scroll interception to a surface that
 * exists to approve transactions buys nothing for the risk.
 *
 * Three things this has to get right, because getting them wrong is a functional bug and not a
 * cosmetic one:
 *
 * 1. `prefers-reduced-motion`. Smooth scrolling is motion the user did not ask for. When the
 *    setting is on, Lenis is never started, and the page keeps the browser's native scrolling.
 *    The preference is watched, so changing it takes effect without a reload.
 *
 * 2. Nested scroll areas. Lenis takes over the document scroll, so any inner scroller — the
 *    proposal review panel, a long calldata block, a modal body — needs `data-lenis-prevent` or
 *    its wheel events are swallowed and the content cannot be reached. Anything scrollable that is
 *    added later needs that attribute.
 *
 * 3. Teardown. `destroy()` restores native scrolling and removes the RAF loop; without it a
 *    remount leaves two instances fighting over the same scroll position.
 *
 * CSP: Lenis sets styles through the CSSOM and ships its stylesheet as a file, so it needs no
 * `<style>` injection and works under `style-src 'self'` with no change to the policy.
 */
import { useEffect } from "react";
import Lenis from "lenis";
import "lenis/dist/lenis.css";

/** The reduced-motion query, in one place so the GSAP helpers agree with this one. */
export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/**
 * Scroll containers Lenis must leave alone, because it takes over the document scroll and would
 * otherwise swallow their wheel events.
 *
 * These are every `overflow: auto` container in styles.css today:
 *   .modal-backdrop  — the dialog scroll, including the proposal review panel
 *   .select-content  — the dropdown list, which can be taller than the viewport
 *   .upgrade-steps   — the prepared-batch JSON, which is long and must be readable in full
 *
 * Lenis already honours `data-lenis-prevent`, so a new scroll container can use either that
 * attribute or this list. Missing one does not look broken — the content simply cannot be
 * scrolled to — so it is worth checking when a scrollable area is added.
 */
const NO_SMOOTH_SCROLL = ".modal-backdrop, .select-content, .upgrade-steps, [data-lenis-prevent]";

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(REDUCED_MOTION_QUERY).matches;
  } catch {
    // Older engines, and jsdom without a matchMedia shim: treat as "no preference" rather than
    // throwing inside a layout effect.
    return false;
  }
}

export function SmoothScroll(): null {
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;

    let lenis: Lenis | null = null;
    let frame = 0;

    const start = () => {
      if (lenis) return;
      lenis = new Lenis({
        duration: 0.9,
        // Wheel only. Touch devices keep their native scrolling, which is already smooth and which
        // users expect to track their finger exactly.
        syncTouch: false,
        prevent: (node) => node instanceof HTMLElement && node.closest(NO_SMOOTH_SCROLL) !== null,
      });
      const raf = (time: number) => {
        lenis?.raf(time);
        frame = requestAnimationFrame(raf);
      };
      frame = requestAnimationFrame(raf);
    };

    const stop = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      lenis?.destroy();
      lenis = null;
    };

    const media = window.matchMedia(REDUCED_MOTION_QUERY);
    const apply = () => (media.matches ? stop() : start());
    apply();
    media.addEventListener("change", apply);

    return () => {
      media.removeEventListener("change", apply);
      stop();
    };
  }, []);

  return null;
}
