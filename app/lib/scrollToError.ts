/** Ref for an error box: brings it into view when it appears, as the button that failed can be screens away. */
export function scrollToError(el: HTMLElement | null) {
  el?.scrollIntoView?.({ behavior: "smooth", block: "center" });
}
