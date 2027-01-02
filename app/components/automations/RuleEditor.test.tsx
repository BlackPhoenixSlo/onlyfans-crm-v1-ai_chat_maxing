import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: {
      ...mod.relay,
      get: vi.fn(),
      put: vi.fn(),
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    },
  };
});

import RuleEditor from "@/components/automations/RuleEditor";
import SettingsTransfer from "@/components/settings/SettingsTransfer";
import { parseJsonPreservingUnsafeInts } from "@/lib/fanId";
import { relay } from "@/lib/relay";

const relayGet = relay.get as unknown as Mock;
const relayPost = relay.post as unknown as Mock;
const relayPatch = relay.patch as unknown as Mock;

beforeEach(() => {
  relayGet.mockReset();
  relayPost.mockReset();
  relayPatch.mockReset();
  relayGet.mockResolvedValue({ config: {}, defaults: {} });
  relayPost.mockResolvedValue({ mode: "restore", applied: true, report: { sections_applied: [], rules: { imported: 0, updated: 1, disabled_missing: 0, skipped_ppv_send: 0, unknown_disabled: 0, entries: [] }, config_flags_forced_off: {}, created_rows: {}, surplus_rows: [], deleted_rows: [], media_stripped: [], identity_stripped: [], backstop_hits: [], warnings: [] }, backup_document: {}, backup_id: "b1" });
  relayPatch.mockResolvedValue({ id: 42, kind: "gen_info" });
  Element.prototype.scrollIntoView = vi.fn();
  URL.createObjectURL = vi.fn(() => "blob:test");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => cleanup());

describe("RuleEditor & SettingsTransfer — 19-digit Fansly ID preservation", () => {
  it("parseJsonPreservingUnsafeInts preserves raw 19-digit ints while keeping safe ints and strings intact", () => {
    const raw = '{"version":1,"safe":9007199254740991,"fan_ids":[7123456789012345601,7123456789012345602],"note":"keep 7123456789012345601 \\"quoted\\" 99","neg":-7123456789012345603,"f":1.5}';
    const parsed = parseJsonPreservingUnsafeInts(raw) as Record<string, unknown>;
    expect(parsed.version).toBe(1);
    expect(parsed.safe).toBe(9007199254740991);
    expect(parsed.fan_ids).toEqual(["7123456789012345601", "7123456789012345602"]);
    expect(parsed.note).toBe('keep 7123456789012345601 "quoted" 99');
    expect(parsed.neg).toBe("-7123456789012345603");
    expect(parsed.f).toBe(1.5);
    expect(() => parseJsonPreservingUnsafeInts("{bad")).toThrow();
    // Round 10 P2: unsafe decimal/exponent literals (> MAX_SAFE_INTEGER) MUST be rejected before float64 rounding
    expect(() => parseJsonPreservingUnsafeInts('{"fan_ids":[7123456789012345601.0]}')).toThrow(/Unsafe high-precision/);
    expect(() => parseJsonPreservingUnsafeInts('{"fan_ids":[7123456789012345601e0]}')).toThrow(/Unsafe high-precision/);
    expect(() => parseJsonPreservingUnsafeInts('{"fan_ids":[7.123456789012345601e18]}')).toThrow(/Unsafe high-precision/);
  });

  it("preserves adjacent 19-digit snowflake strings in typed ids knobs on untouched save", async () => {
    const sf1 = "7123456789012345601";
    const sf2 = "7123456789012345602";
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const onClose = vi.fn();

    render(
      <QueryClientProvider client={client}>
        <RuleEditor
          accountId="fansly_acc"
          kinds={[
            {
              kind: "gen_info",
              label: "Generate fan info",
              summary: "Profiles fans",
              recurring: true,
              cadence_default_s: 300,
              surface: "rules",
              knobs: [
                { key: "limit", type: "int", default: 25, min: 1, max: 500, hint: "Max fans" },
                { key: "force_ids", type: "ids", hint: "Specific fan IDs" },
              ],
            },
          ]}
          editing={{
            id: 42,
            account_id: "fansly_acc",
            name: "Fansly GenInfo",
            kind: "gen_info",
            is_enabled: true,
            every_seconds: 300,
            trigger: { every_seconds: 300 },
            quiet_hours: null,
            payload: { limit: 25, force_ids: [sf1, sf2] },
            created_at: null,
            last_run: null,
            next_due_at: null,
            has_pending_job: false,
          }}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    const saveBtn = await screen.findByText("Save changes");
    await act(async () => {
      fireEvent.click(saveBtn);
    });

    await waitFor(() => expect(relayPatch).toHaveBeenCalledTimes(1));
    const sentBody = relayPatch.mock.calls[0][1] as { payload: { force_ids: unknown[] } };
    expect(sentBody.payload.force_ids).toEqual([sf1, sf2]);
  });

  it("preserves raw unquoted 19-digit snowflakes pasted into RuleEditor raw JSON mode", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <RuleEditor
          accountId="fansly_acc"
          kinds={[
            {
              kind: "auto_follow",
              label: "Auto-follow",
              summary: "Auto follow",
              recurring: true,
              cadence_default_s: 300,
              surface: "rules",
              knobs: [],
            },
          ]}
          editing={{
            id: 43,
            account_id: "fansly_acc",
            name: "Fansly AF",
            kind: "auto_follow",
            is_enabled: true,
            every_seconds: 300,
            trigger: { every_seconds: 300 },
            quiet_hours: null,
            payload: { action: "like_messages", dry_run: true },
            created_at: null,
            last_run: null,
            next_due_at: null,
            has_pending_job: false,
          }}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const textarea = await waitFor(() => {
      const ta = document.querySelector("textarea") as HTMLTextAreaElement | null;
      expect(ta).toBeTruthy();
      return ta!;
    });
    await act(async () => {
      fireEvent.change(textarea, {
        target: {
          value: '{"action":"like_messages","dry_run":true,"targets":{"source":"fan_ids","fan_ids":[7123456789012345601,7123456789012345602]}}',
        },
      });
    });
    const saveBtn = await screen.findByText("Save changes");
    await act(async () => { fireEvent.click(saveBtn); });
    await waitFor(() => expect(relayPatch).toHaveBeenCalledTimes(1));
    const sent = relayPatch.mock.calls[0][1] as { payload: { targets: { fan_ids: unknown[] } } };
    expect(sent.payload.targets.fan_ids).toEqual(["7123456789012345601", "7123456789012345602"]);
  });

  it("SettingsTransfer imports legacy JSON exports with raw 19-digit ints without float64 rounding", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    relayGet.mockResolvedValue({
      document: { format: "chatterly-settings", version: 1, account_id: "fansly_acc", nickname: "f", sections: {} },
    });

    render(
      <QueryClientProvider client={client}>
        <SettingsTransfer accountId="fansly_acc" nickname="f" />
      </QueryClientProvider>,
    );

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const legacyExportText =
      '{"format":"chatterly-settings","version":1,"account_id":"fansly_acc","sections":{"automation_rules":[{"name":"R","kind":"auto_follow","steps_json":{"action":"like_messages","dry_run":true,"targets":{"source":"fan_ids","fan_ids":[7123456789012345601,7123456789012345602]}}}]}}';
    const file = new File([legacyExportText], "legacy.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: () => Promise.resolve(legacyExportText) });

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
    });
    const confirmBtn = await screen.findByText("Backup + import");
    await act(async () => { fireEvent.click(confirmBtn); });

    await waitFor(() => expect(relayPost).toHaveBeenCalledTimes(1));
    const posted = relayPost.mock.calls[0][1] as {
      document: { sections: { automation_rules: Array<{ steps_json: { targets: { fan_ids: unknown[] } } }> } };
    };
    expect(posted.document.sections.automation_rules[0].steps_json.targets.fan_ids).toEqual([
      "7123456789012345601",
      "7123456789012345602",
    ]);
  });
});
