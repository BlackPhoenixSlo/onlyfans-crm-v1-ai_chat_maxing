"use client";

import type { useAutomationRules } from "@/hooks/useAutomations";

/** Why Save is off: this account's rules have not been read, so a save could
 *  not tell "edit" from "create a second one". */
export function RulesGateNote({ rulesQ }: { rulesQ: ReturnType<typeof useAutomationRules> }) {
  if (rulesQ.data !== undefined || (rulesQ.isPending && rulesQ.fetchStatus === "idle")) return null;
  if (!rulesQ.isError) {
    return <p className="text-xs text-fg-dim">Loading this account&apos;s automations…</p>;
  }
  return (
    <p className="text-xs text-err">
      Couldn&apos;t load this account&apos;s automations, so Save stays off.{" "}
      <button type="button" onClick={() => rulesQ.refetch()} className="underline">Retry</button>
    </p>
  );
}
