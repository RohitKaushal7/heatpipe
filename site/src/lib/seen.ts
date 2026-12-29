/** Whoever asked their system for less motion sees how things end, and not how they get there. */
export const isStill = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Runs `start` when the element comes into view in a tab that is looked at, and what that returns when either is over. This page is
 * about laptops that run hot, so nothing on it moves unseen. */
export function whileSeen(element: Element, start: () => () => void): void {
  if (isStill()) return;
  let stop: (() => void) | null = null;
  let isIn = false;
  const look = () => {
    const isSeen = isIn && !document.hidden;
    if (isSeen && !stop) stop = start();
    else if (!isSeen && stop) {
      stop();
      stop = null;
    }
  };
  new IntersectionObserver((all) => {
    isIn = all.at(-1)!.isIntersecting;
    look();
  }).observe(element);
  document.addEventListener("visibilitychange", look);
}
