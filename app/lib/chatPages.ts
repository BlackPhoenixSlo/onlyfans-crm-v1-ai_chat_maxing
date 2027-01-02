import type { OFChatItem } from "./relay";

export interface ChatsPage {
  rows: OFChatItem[];
  hasMore: boolean;
}

/** Drop one account's oldest rows past one page more than is loaded, deepest page first. */
export function capAccountRows(pages: ChatsPage[], accountId: string, pageLimit: number): ChatsPage[] {
  const max = (pages.length + 1) * pageLimit;
  let n = 0;
  let dropped = false;
  const capped = pages.map((p) => {
    const rows = p.rows.filter((c) => (c.__accountId ?? "") !== accountId || ++n <= max);
    if (rows.length === p.rows.length) return p;
    dropped = true;
    return { ...p, rows };
  });
  // Only the last page's hasMore drives "load more", so dropped rows stay reachable.
  if (dropped) capped[capped.length - 1] = { ...capped[capped.length - 1], hasMore: true };
  return capped;
}
