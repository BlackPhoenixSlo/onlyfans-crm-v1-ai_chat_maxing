"use client";

/**
 * TagCreatorsPicker — popover for @-tagging other creators in a chat
 * message. Mirrors the desktop app's TagUserPicker: GETs OF's
 * /self/tagged-friend-users, searches by debounced query, multi-selects
 * via row click. Selected ids are owned by the parent (Composer) so the
 * chip row above the textarea can render them outside this popover.
 *
 * OnlyFans rejects userTags ids that aren't on the caller's tagged-friend
 * list with 400, so the picker IS the contract — never let users type
 * arbitrary ids.
 */

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { cn } from "@/lib/utils";
import { relay, type TaggedFriendUser, type TaggedFriendUsersResp } from "@/lib/relay";
import { proxyImage } from "@/lib/mediaUrl";
import type { TaggedCreatorChoice } from "./TagCreatorsPicker";

const PAGE = 20;
const DEBOUNCE_MS = 250;

function toChoice(u: TaggedFriendUser): TaggedCreatorChoice {
  const id = u.user?.id ?? u.id;
  const name = u.user?.name ?? u.name ?? u.user?.username ?? `user${id}`;
  return {
    id,
    name,
    username: u.user?.username ?? "",
    avatar:
      u.user?.avatarThumbs?.c50 ||
      u.user?.avatarThumbs?.c144 ||
      u.user?.avatar ||
      null,
  };
}

export function TagCreatorsPopover({
  accountId,
  rawSearch,
  selected,
  onChange,
}: {
  accountId: string | null;
  rawSearch: string;
  selected: TaggedCreatorChoice[];
  onChange: (next: TaggedCreatorChoice[]) => void;
}) {
  const [debounced, setDebounced] = useState(() => rawSearch.trim());

  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(rawSearch.trim()), DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [rawSearch]);

  const q = useQuery<TaggedFriendUsersResp>({
    queryKey: ["tagged-friend-users", accountId, debounced],
    enabled: !!accountId,
    queryFn: async () => {
      const params = new URLSearchParams();
      params.set("limit", String(PAGE));
      params.set("offset", "0");
      if (debounced) params.set("search", debounced);
      return relay.get<TaggedFriendUsersResp>(
        `/api/of/v2/posts/tagged-friend-users?${params.toString()}`,
        { accountId: accountId ?? undefined },
      );
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const selectedIds = useMemo(() => new Set(selected.map((c) => c.id)), [selected]);
  const rows: TaggedCreatorChoice[] = (q.data?.items ?? []).map(toChoice);

  function toggle(c: TaggedCreatorChoice) {
    if (selectedIds.has(c.id)) {
      onChange(selected.filter((x) => x.id !== c.id));
    } else {
      onChange([...selected, c]);
    }
  }

  return (
    <>
      <div className="px-3 pb-1.5 text-[10px] text-fg-dim border-b border-border">
        {q.isFetching ? "Searching…" : `${rows.length} result${rows.length === 1 ? "" : "s"}`}
      </div>
      <div className="flex-1 overflow-y-auto">
            {q.error && (
              <div className="px-3 py-2 text-xs text-err">
                {(q.error as Error).message || "Failed to load"}
              </div>
            )}
            {!q.isFetching && rows.length === 0 && !q.error && (
              <div className="px-3 py-6 text-xs text-fg-dim text-center">
                {debounced
                  ? "No creators match your search."
                  : "No taggable creators. OF only allows tagging mutual creators you've added."}
              </div>
            )}
            {rows.map((c) => {
              const isSel = selectedIds.has(c.id);
              const avatar = proxyImage(c.avatar, accountId);
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => toggle(c)}
                  className={cn(
                    "w-full flex items-center gap-2 px-3 py-1.5 border-b border-border/40 hover:bg-bg-elev-1 transition-colors text-left",
                    isSel && "bg-accent/10",
                  )}
                >
                  <div className="w-7 h-7 rounded-full bg-bg-elev-1 overflow-hidden grid place-items-center text-[10px] text-fg-dim shrink-0">
                    {avatar ? (
                      <img src={avatar} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <span>{(c.name[0] || "?").toUpperCase()}</span>
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-medium text-fg truncate">{c.name}</div>
                    {c.username && (
                      <div className="text-[10px] text-fg-dim truncate">@{c.username}</div>
                    )}
                  </div>
                  <span
                    className={cn(
                      "w-4 h-4 rounded grid place-items-center text-[10px] font-bold border",
                      isSel
                        ? "bg-accent border-accent text-bg"
                        : "border-border text-transparent",
                    )}
                    aria-hidden
                  >
                    ✓
                  </span>
                </button>
              );
            })}
          </div>
          {selected.length > 0 && (
            <div className="px-3 py-1.5 border-t border-border bg-bg/60 flex items-center justify-between text-[11px]">
              <span className="text-fg-dim">{selected.length} selected</span>
              <button
                type="button"
                onClick={() => onChange([])}
                className="px-3 py-3 -my-1.5 -mr-3 md:px-0 md:py-0 md:my-0 md:mr-0 text-fg-dim hover:text-fg underline underline-offset-2"
              >
                Clear all
              </button>
            </div>
          )}
    </>
  );
}
