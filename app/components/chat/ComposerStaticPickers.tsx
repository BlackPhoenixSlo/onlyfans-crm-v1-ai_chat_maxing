"use client";

import { memo } from "react";

import { type FanId } from "@/lib/fanId";
import { type FanLine } from "@/hooks/useFanLines";

import { EmojiPickerButton } from "./EmojiBar";
import { GifPickerButton } from "./GifPicker";
import { LinesPicker } from "./LinesPicker";
import { TemplatePicker, type PickedTemplate } from "./TemplatePicker";
import { TagCreatorsPicker, type TaggedCreatorChoice } from "./TagCreatorsPicker";

export const ComposerStaticPickers = memo(function ComposerStaticPickers({
  accountId,
  fanId,
  disabled,
  gifPickerOpen,
  taggedCreators,
  onEmoji,
  onToggleGif,
  onPickTemplate,
  onPickLine,
  onChangeTagged,
}: {
  accountId: string | null;
  fanId: FanId | null;
  disabled?: boolean;
  gifPickerOpen: boolean;
  taggedCreators: TaggedCreatorChoice[];
  onEmoji: (em: string) => void;
  onToggleGif: () => void;
  onPickTemplate: (t: PickedTemplate) => void;
  onPickLine: (l: FanLine) => void;
  onChangeTagged: (next: TaggedCreatorChoice[]) => void;
}) {
  return (
    <>
      <EmojiPickerButton onInsert={onEmoji} disabled={disabled} />
      <div className="hidden md:contents">
        <GifPickerButton
          open={gifPickerOpen}
          onToggle={onToggleGif}
          disabled={disabled}
        />
      </div>
      <TemplatePicker accountId={accountId} onPick={onPickTemplate} />
      <LinesPicker accountId={accountId} fanId={fanId} onPick={onPickLine} />
      <div className="hidden md:contents">
        <TagCreatorsPicker
          accountId={accountId}
          selected={taggedCreators}
          onChange={onChangeTagged}
          disabled={disabled}
        />
      </div>
    </>
  );
});
