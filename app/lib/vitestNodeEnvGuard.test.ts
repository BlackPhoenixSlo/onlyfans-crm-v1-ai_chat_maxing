// @vitest-environment node
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const APP_ROOT = path.resolve(__dirname, "..");

const PURE_NODE_TESTS = [
  "app/messages/messagesBundleGuard.test.ts",
  "components/assistant/answerLinks.test.ts",
  "components/automations/enrichFormPatch.test.ts",
  "components/automations/welcomePreviewCaption.test.ts",
  "components/chat/VaultPicker.drm.test.ts",
  "components/home/CompetitorReports.bucket.test.ts",
  "deadDepsGuard.test.ts",
  "hooks/useAiStatus.test.ts",
  "hooks/useInboxRealtime.test.ts",
  "hooks/useRosterCounts.test.ts",
  "lib/boolKnob.test.ts",
  "lib/creatorClock.test.ts",
  "lib/fanId.test.ts",
  "lib/groupChannel.test.ts",
  "lib/ofMedia.test.ts",
  "lib/ownerId.test.ts",
  "lib/relay.test.ts",
  "lib/sendFailure.test.ts",
];

describe("vitest fast-env and infloww timer cleanup guards", () => {
  it("runs this guard file in node environment without jsdom", () => {
    expect(typeof document).toBe("undefined");
  });

  it("keeps @vitest-environment node on all pure-Node test files", () => {
    for (const rel of PURE_NODE_TESTS) {
      const head = fs.readFileSync(path.join(APP_ROOT, rel), "utf8").slice(0, 120);
      expect(head, `${rel} missing @vitest-environment node`).toContain("@vitest-environment node");
    }
  });

  it("clears tracked timers in infloww suites instead of sleeping flush(300) in afterEach", () => {
    for (const rel of [
      "__tests__/inflowwStalePopoverNotes.test.ts",
      "__tests__/inflowwActionTargetPin.test.ts",
      "__tests__/inflowwAccountGuard.test.ts",
    ]) {
      const src = fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
      expect(src, `${rel} still sleeps flush(300)`).not.toContain("flush(300)");
      expect(src, `${rel} must cancel tracked timers`).toContain("clearTrackedTimers()");
    }
  });
});
