import React, { Profiler } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { mergeSlimOFUser, useOFUser, type OFUser } from "@/hooks/useOFUser";

describe("mergeSlimOFUser referential stability", () => {
  afterEach(() => {
    cleanup();
  });

  it("returns prev by reference when no non-null field or _slim flag changes", () => {
    const full: OFUser = {
      id: 1000,
      name: "Fan 0",
      username: "fan_0",
      avatar: "https://cdn.example/a.jpg",
      subscribedOnData: { totalSumm: 50 },
    };
    expect(mergeSlimOFUser(full, { id: 1000, name: "Fan 0", username: "fan_0", avatar: null })).toBe(full);

    const slim = mergeSlimOFUser<OFUser>(undefined, { id: 1001, name: "Fan 1" });
    expect((slim as Record<string, unknown>)._slim).toBe(true);
    expect(mergeSlimOFUser(slim, { id: 1001, name: "Fan 1", username: undefined })).toBe(slim);

    // An untagged slim stub still gets _slim: true even when fields match.
    const untagged: OFUser = { id: 1002, name: "Fan 2" };
    const tagged = mergeSlimOFUser(untagged, { id: 1002, name: "Fan 2" });
    expect(tagged).not.toBe(untagged);
    expect((tagged as Record<string, unknown>)._slim).toBe(true);

    const updated = mergeSlimOFUser(slim, { id: 1001, name: "Fan 1 Renamed" });
    expect(updated).not.toBe(slim);
    expect(updated.name).toBe("Fan 1 Renamed");
  });

  it("triggers 0 observer renders on unchanged merges and >0 renders when a field actually changes", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const full: OFUser = {
      id: 1000,
      name: "Fan 0",
      username: "fan_0",
      subscribedOnData: { totalSumm: 50 },
    };
    qc.setQueryData(["of-user", "acct1", 1000], full);

    let renders = 0;
    function Observer() {
      const q = useOFUser("acct1", 1000);
      return <div>{q.data?.name}</div>;
    }

    render(
      <QueryClientProvider client={qc}>
        <Profiler id="obs" onRender={() => { renders++; }}>
          <Observer />
        </Profiler>
      </QueryClientProvider>,
    );

    const baselineRenders = renders;
    await act(async () => {
      for (let i = 0; i < 20; i++) {
        qc.setQueryData<OFUser>(
          ["of-user", "acct1", 1000],
          (prev) => mergeSlimOFUser(prev, { id: 1000, name: "Fan 0", username: "fan_0" }),
        );
      }
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(renders - baselineRenders).toBe(0);

    // Positive control: a real field change must re-render the observer.
    const beforeRename = renders;
    await act(async () => {
      qc.setQueryData<OFUser>(
        ["of-user", "acct1", 1000],
        (prev) => mergeSlimOFUser(prev, { id: 1000, name: "Fan 0 Renamed", username: "fan_0" }),
      );
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(renders - beforeRename).toBeGreaterThan(0);
  });
});
