"use client";

import { useState } from "react";
import { Archive, Pencil, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";

import { Badge, Button, Card, Input, Textarea } from "@/components/ui/primitives";
import type {
  GoneStepMedia,
  PublishScriptInput,
  RebuiltSequence,
  ScriptRevisionSettings,
  ScriptSequenceRevision,
  ScriptStepInput,
  ScriptStepSpec,
  ThinVaultCounts,
  VaultDraftAct,
  VaultDraftResponse,
  VaultRebuildResponse,
} from "@/hooks/useScriptChatter";
import { scrollToError } from "@/lib/scrollToError";

const MAX_PITCH_LINES = 6;
const MAX_PITCH_CHARS = 320;
const ACT_1_KEY = "vault_auto";
const VAULT_KEYS = [ACT_1_KEY, "vault_auto_2"];

export interface DraftStep {
  step_key: string;
  label: string;
  media_ids_text: string;
  price_dollars: string;
  floor_dollars: string;
  pitch_text: string;
  is_free_teaser: boolean;
  is_game_entry: boolean;
  description_for_ai: string;
  stored?: Partial<ScriptStepSpec>;
}

interface LoadedScript {
  title: string;
  steps: Partial<ScriptStepSpec>[];
  settings?: ScriptRevisionSettings;
}

interface ScriptForm {
  /** The series it was opened from. `seriesKey` is what the owner typed. */
  sourceKey: string;
  needsAct1: boolean;
  notes: string[];
  loaded: LoadedScript | null;
  seriesKey: string;
  seriesName: string;
  nextSeriesKey: string;
  setActive: boolean;
  steps: DraftStep[];
}

export function nextStepKey(steps: Pick<DraftStep, "step_key">[]): string {
  let maxN = 0;
  for (const s of steps) {
    const m = /^step_(\d+)$/.exec(s.step_key.trim());
    if (m) {
      maxN = Math.max(maxN, Number(m[1]));
    }
  }
  const existing = new Set(steps.map((s) => s.step_key.trim()));
  let cand = Math.max(maxN + 1, steps.length + 1);
  while (existing.has(`step_${cand}`)) {
    cand += 1;
  }
  return `step_${cand}`;
}

function makeEmptyStep(stepKey: string, positionHint: number, defaultGamePriceDollars: number): DraftStep {
  return {
    step_key: stepKey,
    label: `Part ${positionHint}`,
    media_ids_text: "",
    price_dollars: positionHint === 1 ? "0" : String(Math.max(3, defaultGamePriceDollars || 25)),
    floor_dollars: "",
    pitch_text: "",
    is_free_teaser: positionHint === 1,
    is_game_entry: false,
    description_for_ai: "",
  };
}

function makeInitialSteps(defaultPriceDollars: number): DraftStep[] {
  return [makeEmptyStep("step_1", 1, defaultPriceDollars), makeEmptyStep("step_2", 2, defaultPriceDollars)];
}

function storedPitchText(step: Partial<ScriptStepSpec>): string {
  return (step.pitch_variants ?? []).join("\n");
}

function toDraftStep(step: Partial<ScriptStepSpec>, idx: number): DraftStep {
  return {
    step_key: step.step_key || `step_${idx + 1}`,
    label: step.label ?? `Part ${idx + 1}`,
    media_ids_text: (step.media_ids ?? []).join(", "),
    price_dollars: String((step.price_cents ?? 0) / 100),
    floor_dollars: step.min_price_cents ? String(step.min_price_cents / 100) : "",
    pitch_text: storedPitchText(step),
    is_free_teaser: step.is_free_teaser ?? false,
    is_game_entry: step.is_game_entry ?? false,
    description_for_ai: step.description_for_ai ?? "",
    stored: step,
  };
}

function toCents(dollars: string): number {
  return Math.max(0, Math.round(Number(dollars || 0) * 100));
}

function parsePitchLines(raw: string): string[] {
  return raw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, MAX_PITCH_LINES);
}

function lockedMediaKey(mediaIds: number[], previewIds: number[]): string {
  const locked = mediaIds.filter((id) => !previewIds.includes(id));
  return Array.from(new Set(locked.length > 0 ? locked : mediaIds)).sort((a, b) => a - b).join();
}

function stepPriceCents(st: DraftStep): number {
  return st.is_free_teaser ? 0 : toCents(st.price_dollars);
}

// The form has no maximum field, and the server rejects a maximum below the price.
function liftedMaxCents(st: DraftStep): number | null {
  const storedMax = st.stored?.max_price_cents;
  const priceCents = stepPriceCents(st);
  return storedMax && priceCents > storedMax ? priceCents : null;
}

function goneMediaIds(seq: ScriptSequenceRevision): number[] {
  return Array.from(new Set(seq.steps.flatMap((st) => st.gone_media_ids ?? [])));
}

function toStepInput(st: DraftStep, stepKey: string, position: number): ScriptStepInput {
  const {
    min_price_cents: _floor,
    pitch_variants: storedPitches,
    pitch_source: storedSource,
    gone_media_ids: _gone,
    duration_sec: storedDuration,
    kind: storedKind,
    ...kept
  } = st.stored ?? ({} as Partial<ScriptStepSpec>);
  const mediaIds = parseIdList(st.media_ids_text);
  const storedPreviews = kept.preview_ids ?? [];
  const sameLockedMedia =
    lockedMediaKey(mediaIds, storedPreviews) === lockedMediaKey(kept.media_ids ?? [], storedPreviews);
  const priceCents = stepPriceCents(st);
  const floorCents = st.is_free_teaser ? 0 : toCents(st.floor_dollars);
  const out: ScriptStepInput = {
    ...kept,
    step_key: stepKey,
    position,
    label: st.label.trim() || `Part ${position}`,
    media_ids: mediaIds,
    preview_ids: storedPreviews.filter((id) => mediaIds.includes(id)),
    price_cents: priceCents,
    is_free_teaser: st.is_free_teaser,
    is_game_entry: st.is_free_teaser ? false : st.is_game_entry,
    description_for_ai: st.description_for_ai.trim(),
  };
  if (floorCents > 0) out.min_price_cents = floorCents;
  if (sameLockedMedia && storedDuration !== undefined) out.duration_sec = storedDuration;
  if (sameLockedMedia && storedKind !== undefined) out.kind = storedKind;
  const liftedMax = liftedMaxCents(st);
  if (liftedMax !== null) out.max_price_cents = liftedMax;

  const lines = parsePitchLines(st.pitch_text);
  if (lines.length > 0) {
    if (st.stored && lines.join("\n") === parsePitchLines(storedPitchText(st.stored)).join("\n")) {
      out.pitch_variants = storedPitches;
      out.pitch_source = storedSource ?? "default";
    } else {
      out.pitch_variants = lines;
    }
  }
  return out;
}

function fmtUsd(cents: number): string {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

function countOf(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export function thinVaultText({ have, need, undescribed, denied }: ThinVaultCounts): string {
  return (
    `The vault does not have enough for a script yet. Usable now: ${countOf(have?.videos ?? 0, "video")} and ` +
    `${countOf(have?.photos ?? 0, "photo")}. Needed: ${countOf(need.videos, "video")} and ${countOf(need.photos, "photo")}. ` +
    `Not usable: ${undescribed ?? 0} without a description, ${denied ?? 0} blocked by the content rules.`
  );
}

function flattenedNotes(acts: (VaultDraftAct | RebuiltSequence)[]): string[] {
  return acts.flatMap((act) => {
    if (!act.flattened || !act.flattened_rung) return [];
    const parts = act.steps.filter((st) => /rung_\d+$/.test(st.step_key)).length;
    return act.flattened_rung > parts
      ? `${act.name} ends after part ${parts}, because the media left for the next part is worth less than its price.`
      : `${act.name}: part ${act.flattened_rung} is priced lower because its media is worth less.`;
  });
}

function parseIdList(raw: string): number[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

// With no active series saved, the server runs this one (`_select_published` in `_script_catalog.py`).
function newestPublishedKey(sequences: ScriptSequenceRevision[]): string | undefined {
  return sequences
    .filter((s) => s.status === "published")
    .sort((a, b) =>
      b.version - a.version || (b.created_at ?? "").localeCompare(a.created_at ?? "") || a.script_id - b.script_id,
    )[0]?.series_key;
}

interface Props {
  activeSeriesKey: string | null;
  scriptRunning: boolean;
  sequences: ScriptSequenceRevision[];
  showArchived: boolean;
  onToggleShowArchived: (val: boolean) => void;
  defaultPriceDollars: number;
  publishPending: boolean;
  archivePending: boolean;
  archiveError: string | null;
  draftPending: boolean;
  rebuildPending: boolean;
  onRebuildFromVault: (callbacks: { onSuccess: (res: VaultRebuildResponse) => void; onError: () => void }) => void;
  onDraftFromVault: (callbacks: { onSuccess: (draft: VaultDraftResponse) => void; onError: () => void }) => void;
  onPublish: (
    payload: PublishScriptInput,
    callbacks: { onSuccess: (goneMedia: GoneStepMedia[]) => void; onError: (msg: string) => void },
  ) => void;
  onArchive: (scriptId: number) => void;
}

export default function ScriptChatterSequenceCard({
  activeSeriesKey,
  scriptRunning,
  sequences,
  showArchived,
  onToggleShowArchived,
  defaultPriceDollars,
  publishPending,
  archivePending,
  archiveError,
  draftPending,
  rebuildPending,
  onRebuildFromVault,
  onDraftFromVault,
  onPublish,
  onArchive,
}: Props) {
  const [showBuilder, setShowBuilder] = useState(false);
  const [seriesKey, setSeriesKey] = useState("welcome");
  const [seriesName, setSeriesName] = useState("Welcome Series");
  const [nextSeriesKey, setNextSeriesKey] = useState("");
  const [setActiveOnPublish, setSetActiveOnPublish] = useState(true);
  const [draftSteps, setDraftSteps] = useState<DraftStep[]>(() => makeInitialSteps(defaultPriceDollars));
  const [publishErr, setPublishErr] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<LoadedScript | null>(null);
  const [goneAfterPublish, setGoneAfterPublish] = useState<GoneStepMedia[]>([]);
  const [draftMsg, setDraftMsg] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const [acts, setActs] = useState<ScriptForm[]>([]);
  const [actIdx, setActIdx] = useState(0);

  const hasVaultScript = sequences.some((s) => s.status === "published" && s.series_key === ACT_1_KEY);
  const vaultScriptCount = VAULT_KEYS.filter((key) =>
    sequences.some((s) => s.status === "published" && s.series_key === key),
  ).length;
  // Without a saved active series, a published Act 2 would become the script new fans start on.
  const waitsForAct1 = Boolean(acts[actIdx]?.needsAct1) && !(hasVaultScript && activeSeriesKey === ACT_1_KEY);

  const makeForm = (
    script: LoadedScript | null,
    form: { series_key: string; name: string; act_next_series_key: string | null },
    setActive: boolean,
  ): ScriptForm => ({
    sourceKey: form.series_key,
    needsAct1: false,
    notes: [],
    loaded: script,
    seriesKey: form.series_key,
    seriesName: form.name,
    nextSeriesKey: form.act_next_series_key ?? "",
    setActive,
    steps: script ? script.steps.map(toDraftStep) : makeInitialSteps(defaultPriceDollars),
  });

  const showAct = (forms: ScriptForm[], idx: number) => {
    const form = forms[idx];
    setActs(forms);
    setActIdx(idx);
    setLoaded(form.loaded);
    setSeriesKey(form.seriesKey);
    setSeriesName(form.seriesName);
    setNextSeriesKey(form.nextSeriesKey);
    setDraftSteps(form.steps);
    setSetActiveOnPublish(form.setActive);
    setPublishErr(null);
    setShowBuilder(true);
  };

  const loadForms = (forms: ScriptForm[]) => {
    showAct(forms, 0);
    setGoneAfterPublish([]);
    setDraftMsg(null);
    setNotes(forms.flatMap((form) => form.notes));
  };

  const handleSwitchAct = (idx: number) => {
    const shown: ScriptForm = {
      ...acts[actIdx], seriesKey, seriesName, nextSeriesKey, setActive: setActiveOnPublish, steps: draftSteps,
    };
    showAct(acts.map((form, i) => (i === actIdx ? shown : form)), idx);
  };

  const setActiveByDefault = (key: string) =>
    activeSeriesKey ? activeSeriesKey === key : !scriptRunning || newestPublishedKey(sequences) === key;

  const handleEdit = (seq: ScriptSequenceRevision) =>
    loadForms([makeForm(
      {
        title: `${seq.series_key} · v${seq.version}`,
        steps: seq.steps,
        settings: {
          step_ratio_max: seq.step_ratio_max,
          session_reset_hours: seq.session_reset_hours,
          p1_delay_min_s: seq.p1_delay_min_s,
          p1_delay_max_s: seq.p1_delay_max_s,
          silent_fire_enabled: seq.silent_fire_enabled,
          outreach_entry: seq.outreach_entry,
        },
      },
      seq,
      setActiveByDefault(seq.series_key),
    )]);

  const handleDraftFromVault = () => {
    setDraftMsg(null);
    setNotes([]);
    onDraftFromVault({
      onSuccess: (draft) => {
        if (draft.status === "error") {
          setDraftMsg(draft.reason);
        } else if (draft.status === "vault_too_thin") {
          setDraftMsg(thinVaultText(draft));
        } else {
          // Fans must start at Act 1, so Act 2 never offers to become the active script by itself.
          loadForms(draft.acts.map((act, i) => ({
            ...makeForm(
              { title: "a new draft from your vault", steps: act.steps },
              act,
              i === 0 ? setActiveByDefault(act.series_key) : activeSeriesKey === act.series_key,
            ),
            needsAct1: i > 0,
            notes: flattenedNotes([act]),
          })));
        }
      },
      onError: () => setDraftMsg("The draft could not be loaded. Please try again."),
    });
  };

  const handleRebuild = () => {
    setDraftMsg(null);
    setNotes([]);
    onRebuildFromVault({
      onSuccess: (res) => {
        setConfirmRebuild(false);
        if (res.status === "error") {
          setDraftMsg(`Nothing was changed. ${res.reason}`);
        } else if (res.status === "vault_too_thin") {
          setDraftMsg(`Nothing was changed. ${thinVaultText(res)}`);
        } else {
          setNotes([
            `Published: ${res.sequences.map((s) => `${s.name} v${s.version}`).join(" and ")}.`,
            ...flattenedNotes(res.sequences),
          ]);
          if (acts.some((form) => VAULT_KEYS.includes(form.sourceKey))) setShowBuilder(false);
        }
      },
      onError: () => {
        setConfirmRebuild(false);
        setDraftMsg("The rebuild did not answer. Check the versions below before you try again.");
      },
    });
  };

  const handleToggleBuilder = () => {
    if (!showBuilder && loaded) {
      loadForms([makeForm(null, { series_key: "welcome", name: "Welcome Series", act_next_series_key: null }, true)]);
      return;
    }
    setShowBuilder((v) => !v);
  };

  const handleAddStep = () => {
    setDraftSteps((prev) => [
      ...prev,
      makeEmptyStep(nextStepKey(prev), prev.length + 1, defaultPriceDollars),
    ]);
  };

  const handlePublish = () => {
    setPublishErr(null);
    setGoneAfterPublish([]);
    const cleanKey = seriesKey.trim();
    if (!cleanKey) {
      setPublishErr("Series key is required.");
      return;
    }
    const sameSteps =
      draftSteps.length === loaded?.steps.length && draftSteps.every((st, i) => st.stored === loaded.steps[i]);
    const seenKeys = new Set<string>();
    const stepsPayload = draftSteps.map((st, idx) => {
      let key = st.step_key.trim() || `step_${idx + 1}`;
      if (seenKeys.has(key)) {
        key = `${key}_${idx + 1}`;
      }
      seenKeys.add(key);
      return toStepInput(st, key, (sameSteps && st.stored?.position) || idx + 1);
    });
    if (stepsPayload.some((s) => s.media_ids.length === 0)) {
      setPublishErr("Every step needs at least one numeric Vault media ID.");
      return;
    }
    const badFloor = stepsPayload.find((s) => (s.min_price_cents ?? 0) > s.price_cents);
    if (badFloor) {
      setPublishErr(`${badFloor.label}: the floor cannot be above the price.`);
      return;
    }
    const unsellable = stepsPayload.find(
      (s) => Math.ceil((s.min_price_cents ?? 0) / 100) > Math.floor(s.price_cents / 100),
    );
    if (unsellable) {
      const floorCents = unsellable.min_price_cents ?? 0;
      setPublishErr(
        `${unsellable.label}: fans are charged whole dollars, so a ${fmtUsd(floorCents)} floor needs a price of at least $${Math.ceil(floorCents / 100)}.`,
      );
      return;
    }
    onPublish(
      {
        series_key: cleanKey,
        name: seriesName.trim() || cleanKey,
        act_next_series_key: nextSeriesKey.trim() || null,
        set_active: setActiveOnPublish,
        ...loaded?.settings,
        steps: stepsPayload,
      },
      {
        onSuccess: (goneMedia) => {
          const rest = acts.filter((_, i) => i !== actIdx);
          if (rest.length > 0) {
            showAct(rest, 0);
            setNotes([
              `${seriesName.trim() || cleanKey} is published. ${rest[0].seriesName} is not published yet.`,
              ...rest.flatMap((form) => form.notes),
            ]);
          } else {
            setShowBuilder(false);
            setNotes([]);
          }
          setGoneAfterPublish(goneMedia);
          setPublishErr(null);
        },
        onError: (msg) => setPublishErr(msg),
      },
    );
  };

  return (
    <Card className="p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium">Immutable Script Sequences</h3>
          <p className="text-xs text-fg-dim">
            Publishing creates a frozen version (`v1`, `v2`, …) inheriting your saved defaults and archives older revisions without breaking active fans.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-fg-dim">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => onToggleShowArchived(e.target.checked)}
            />
            Show archived
          </label>
          <Button
            size="sm"
            variant="secondary"
            disabled={draftPending || publishPending || rebuildPending}
            onClick={handleDraftFromVault}
            title="Fills the form with a script made from your vault. Nothing is published."
          >
            <Sparkles size={14} />
            {draftPending ? "Building…" : "Build from vault"}
          </Button>
          {hasVaultScript && (
            <Button
              size="sm"
              variant="secondary"
              disabled={draftPending || publishPending || archivePending || rebuildPending || confirmRebuild}
              onClick={() => setConfirmRebuild(true)}
            >
              <RefreshCw size={14} />
              Rebuild from vault
            </Button>
          )}
          <Button size="sm" variant="primary" disabled={draftPending || rebuildPending} onClick={handleToggleBuilder}>
            <Plus size={14} />
            {showBuilder ? "Close builder" : "Publish revision"}
          </Button>
        </div>
      </div>

      {hasVaultScript && confirmRebuild && (
        <div data-testid="rebuild-confirm" className="rounded-lg border border-border p-3 space-y-2 text-xs">
          <p>
            Fans who are in the middle of the script finish their current version first. New fans get the new script unless your own script is active.
            Your own edits to {vaultScriptCount === 1 ? "this script" : "these two scripts"} are replaced.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={draftPending || publishPending || archivePending || rebuildPending}
              onClick={handleRebuild}
            >
              {rebuildPending ? "Rebuilding…" : "Rebuild now"}
            </Button>
            <Button size="sm" variant="ghost" disabled={rebuildPending} onClick={() => setConfirmRebuild(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {notes.length > 0 && (
        <div data-testid="vault-notes" className="text-xs text-fg-dim space-y-1">
          {notes.map((note) => <p key={note}>{note}</p>)}
        </div>
      )}

      {draftMsg && (
        <p data-testid="vault-draft-message" className="text-xs text-warn first-letter:uppercase">
          {draftMsg}
        </p>
      )}

      {goneAfterPublish.length > 0 && (
        <p className="text-xs text-err">
          Published, but some media is deleted on OnlyFans, so these steps will be skipped:{" "}
          {goneAfterPublish.map((g) => `${g.step_key}: ${g.media_ids.join(", ")}`).join("; ")}
        </p>
      )}

      {archiveError && (
        <div ref={scrollToError} className="text-xs rounded-md px-3 py-2 border border-err/40 bg-err/10 text-err">{archiveError}</div>
      )}

      {showBuilder && (
        <div className="rounded-lg border border-border p-3 space-y-3 bg-bg-elev-1/40">
          {loaded && (
            <p className="text-xs text-fg-dim">
              Editing {loaded.title}. Nothing changes until you publish.
              {loaded.settings && " This script keeps its own delay and price-step settings, not your saved defaults."}
            </p>
          )}
          {acts.length > 1 && (
            <div className="flex flex-wrap items-center gap-2">
              {acts.map((_, i) => (
                <Button
                  key={i}
                  size="sm"
                  variant={i === actIdx ? "primary" : "secondary"}
                  aria-pressed={i === actIdx}
                  disabled={publishPending || i === actIdx}
                  onClick={() => handleSwitchAct(i)}
                >
                  Act {i + 1}
                </Button>
              ))}
              <span className="text-xs text-fg-dim">Publishing publishes only the act shown here.</span>
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
            <label className="space-y-1">
              <span className="text-fg-dim">Series key</span>
              <Input value={seriesKey} onChange={(e) => setSeriesKey(e.target.value)} placeholder="welcome" />
            </label>
            <label className="space-y-1">
              <span className="text-fg-dim">Display name</span>
              <Input value={seriesName} onChange={(e) => setSeriesName(e.target.value)} placeholder="Welcome Series" />
            </label>
            <label className="space-y-1">
              <span className="text-fg-dim">Next act series key (optional)</span>
              <Input value={nextSeriesKey} onChange={(e) => setNextSeriesKey(e.target.value)} placeholder="act2" />
            </label>
          </div>

          <div className="space-y-2">
            {draftSteps.map((st, idx) => (
              <div
                key={st.step_key}
                data-step-key={st.step_key}
                className="grid grid-cols-1 md:grid-cols-12 gap-2 items-center rounded border border-border p-2 text-xs"
              >
                <div className="md:col-span-2">
                  <Input
                    value={st.label}
                    onChange={(e) =>
                      setDraftSteps((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)),
                      )
                    }
                    placeholder={`Part ${idx + 1}`}
                  />
                </div>
                <div className="md:col-span-3">
                  <Input
                    value={st.media_ids_text}
                    onChange={(e) =>
                      setDraftSteps((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, media_ids_text: e.target.value } : x)),
                      )
                    }
                    placeholder="Media IDs (e.g. 5001, 5002)"
                  />
                </div>
                <div className="md:col-span-2 space-y-1">
                  <label className="block space-y-1">
                    <span className="text-fg-dim">Price $</span>
                    <Input
                      type="number"
                      min={0}
                      disabled={st.is_free_teaser}
                      value={st.is_free_teaser ? "0" : st.price_dollars}
                      onChange={(e) =>
                        setDraftSteps((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, price_dollars: e.target.value } : x)),
                        )
                      }
                      placeholder="Price $"
                    />
                  </label>
                  {liftedMaxCents(st) !== null && (
                    <p className="text-fg-dim">
                      {`Max price for this step goes up to ${fmtUsd(stepPriceCents(st))}.`}
                    </p>
                  )}
                  <label className="block space-y-1">
                    <span className="text-fg-dim">Floor $</span>
                    <Input
                      type="number"
                      min={0}
                      disabled={st.is_free_teaser}
                      value={st.is_free_teaser ? "" : st.floor_dollars}
                      onChange={(e) =>
                        setDraftSteps((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, floor_dollars: e.target.value } : x)),
                        )
                      }
                      placeholder={st.is_free_teaser ? "" : "Auto (70%)"}
                    />
                  </label>
                </div>
                <div className="md:col-span-2 flex flex-wrap gap-2">
                  <label className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={st.is_free_teaser}
                      onChange={(e) =>
                        setDraftSteps((prev) =>
                          prev.map((x, i) =>
                            i === idx
                              ? {
                                  ...x,
                                  is_free_teaser: e.target.checked,
                                  is_game_entry: e.target.checked ? false : x.is_game_entry,
                                }
                              : x,
                          ),
                        )
                      }
                    />
                    Teaser
                  </label>
                  <label className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      disabled={st.is_free_teaser}
                      checked={st.is_game_entry}
                      onChange={(e) =>
                        setDraftSteps((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, is_game_entry: e.target.checked } : x)),
                        )
                      }
                    />
                    Game
                  </label>
                </div>
                <div className="md:col-span-2">
                  <Input
                    value={st.description_for_ai}
                    onChange={(e) =>
                      setDraftSteps((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, description_for_ai: e.target.value } : x)),
                      )
                    }
                    placeholder="Description for AI"
                  />
                </div>
                <div className="md:col-span-1 flex justify-end">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={draftSteps.length <= 1}
                    onClick={() => setDraftSteps((prev) => prev.filter((_, i) => i !== idx))}
                    aria-label="Remove step"
                  >
                    <Trash2 size={14} />
                  </Button>
                </div>
                <div className="md:col-span-12 space-y-1">
                  <label className="block space-y-1">
                    <span className="text-fg-dim">Pitch lines</span>
                    <Textarea
                      className="min-h-16"
                      value={st.pitch_text}
                      onChange={(e) =>
                        setDraftSteps((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, pitch_text: e.target.value } : x)),
                        )
                      }
                      placeholder="Blank = written for you"
                    />
                  </label>
                  <p className="text-fg-dim">
                    One per line. Only the first {MAX_PITCH_LINES} lines and {MAX_PITCH_CHARS} characters of each are
                    used. If you change this box, your lines become the pitch options: the bot picks one, and its basic
                    safety rules still apply.
                  </p>
                </div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" variant="secondary" onClick={handleAddStep}>
              + Add step
            </Button>
            <label className="flex items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                checked={setActiveOnPublish}
                onChange={(e) => setSetActiveOnPublish(e.target.checked)}
              />
              Set as active series
            </label>
            <Button
              size="sm"
              variant="primary"
              disabled={publishPending || draftPending || rebuildPending || waitsForAct1}
              onClick={handlePublish}
            >
              {publishPending ? "Publishing…" : "Publish immutable revision"}
            </Button>
            {waitsForAct1 && (
              <span className="text-xs text-warn">
                Publish Act 1 first and make it the active series, so that new fans start there.
              </span>
            )}
            {publishErr && <span className="text-xs text-err">{publishErr}</span>}
          </div>
        </div>
      )}

      {sequences.length === 0 ? (
        <div className="text-xs text-fg-dim">No script sequences published yet.</div>
      ) : (
        <div className="space-y-2">
          {sequences.map((seq) => (
            <div
              key={seq.script_id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-xs"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-fg">{seq.name}</span>
                  <Badge color="muted">
                    {seq.series_key} · v{seq.version}
                  </Badge>
                  <Badge color={seq.status === "published" ? "ok" : "muted"}>{seq.status}</Badge>
                  {seq.act_next_series_key && (
                    <Badge color="muted">next &rarr; {seq.act_next_series_key}</Badge>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5 text-fg-dim">
                  {seq.steps.map((st) => (
                    <span
                      key={st.step_key}
                      className="rounded border border-border/70 px-1.5 py-0.5 bg-bg"
                    >
                      #{st.position} {st.label} ·{" "}
                      {st.is_free_teaser
                        ? "Free teaser"
                        : st.is_game_entry
                          ? `Game ${fmtUsd(st.price_cents)}`
                          : fmtUsd(st.price_cents)}
                    </span>
                  ))}
                </div>
                {goneMediaIds(seq).length > 0 && (
                  <p className="text-err">
                    Deleted on OnlyFans: {goneMediaIds(seq).join(", ")}. Steps with deleted media are skipped.
                  </p>
                )}
              </div>
              {seq.status === "published" && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="secondary" disabled={publishPending || draftPending || rebuildPending} onClick={() => handleEdit(seq)}>
                    <Pencil size={13} />
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={archivePending || rebuildPending}
                    onClick={() => onArchive(seq.script_id)}
                  >
                    <Archive size={13} />
                    Archive
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
