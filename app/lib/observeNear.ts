/** Report whether `el` is within `marginPx` of its scroll container. rootMargin
 *  does not grow a nested scroller's clip, so that scroller must be the root. */
export function observeNear(el: Element, marginPx: number, cb: (near: boolean) => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    cb(true);
    return () => {};
  }
  let root: Element | null = el.parentElement;
  while (root && !/(auto|scroll)/.test(getComputedStyle(root).overflowY)) root = root.parentElement;
  if (root === document.body || root === document.documentElement) root = null;
  const io = new IntersectionObserver(
    (entries) => {
      const last = entries[entries.length - 1];
      if (last) cb(last.isIntersecting);
    },
    { root, rootMargin: `${marginPx}px 0px` },
  );
  io.observe(el);
  return () => io.disconnect();
}
