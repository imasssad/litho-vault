/**
 * GSAP helpers for entrance animation.
 *
 * Scope, deliberately narrow: these move opacity and a few pixels of translate on content that has
 * just appeared. They never animate a number, an address, an amount or a call summary into place.
 * On a screen where someone is deciding whether to approve a transaction, a value that is still
 * moving is a value that can be misread, and an element that fades in late is one a reviewer can
 * scroll past before it exists.
 *
 * `prefers-reduced-motion` is honoured by skipping the tween and setting the final state directly,
 * so the content is always present and correct — never left at opacity 0 because an animation did
 * not run.
 *
 * CSP: GSAP writes through the CSSOM (`element.style`), which `style-src 'self'` does not block.
 * Verified against the package: no file in gsap 3.15.1, ScrollTrigger included, creates a `<style>`
 * element, so the policy needs no `'unsafe-inline'` and stays as it is.
 */
import { useEffect, useRef } from "react";
import gsap from "gsap";
import { prefersReducedMotion } from "./SmoothScroll";

export interface RevealOptions {
  /** Seconds between each child's start. 0 animates them together. */
  stagger?: number;
  /** Pixels to rise from. Kept small on purpose. */
  y?: number;
  duration?: number;
  /** Child selector; defaults to direct children. */
  selector?: string;
}

/**
 * Fades a container's children in once, on mount.
 *
 * Returns a ref to attach to the container. Uses `gsap.context` so every tween it creates is
 * reverted on unmount — which also restores the inline styles GSAP set, leaving the DOM as it was.
 */
export function useReveal<T extends HTMLElement = HTMLDivElement>(options: RevealOptions = {}) {
  const { stagger = 0.05, y = 8, duration = 0.35, selector } = options;
  const ref = useRef<T | null>(null);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const targets = selector ? root.querySelectorAll(selector) : root.children;
    if (targets.length === 0) return;

    // Reduced motion: put the content in its final state and do nothing else. Returning early
    // without this would be a bug only if something had already hidden the children; it has not,
    // so there is nothing to undo and the content simply renders normally.
    if (prefersReducedMotion()) return;

    const ctx = gsap.context(() => {
      gsap.from(targets, {
        opacity: 0,
        y,
        duration,
        stagger,
        ease: "power2.out",
        // If anything interrupts the tween, the children must still end up visible.
        clearProps: "opacity,transform",
      });
    }, root);

    return () => ctx.revert();
  }, [stagger, y, duration, selector]);

  return ref;
}
