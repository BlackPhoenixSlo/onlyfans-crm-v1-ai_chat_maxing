import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const DIR = path.resolve(__dirname, "../../ui-redesign/infloww-exact");
const read = (file: string) => fs.readFileSync(path.join(DIR, file), "utf8");

const listeners: Record<string, Array<(ev: MessageEvent) => void>> = {};
class FakeEventSource {
  addEventListener(type: string, fn: (ev: MessageEvent) => void) { (listeners[type] ||= []).push(fn); }
  close() {}
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const msg = (id: number, from: number) => ({
  id, text: `m${id}`, createdAt: "2026-12-27T10:00:00Z", fromUser: { id: from }, media: [], price: 0,
});

describe("infloww group.js message dedupe", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    history.replaceState({}, "", "/");
  });

  it("shows a message once when it is loaded, sent and echoed live", async () => {
    localStorage.clear();
    localStorage.setItem("of_account_id", "100001");
    history.replaceState({}, "", "/?seed=100001:5001");
    document.body.innerHTML = read("group.html").match(/<body[^>]*>([\s\S]*)<\/body>/i)![1]
      .replace(/<script[\s\S]*?<\/script>/gi, "");
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("confirm", () => true);
    vi.stubGlobal("EventSource", FakeEventSource);
    let ackSend!: (r: Response) => void;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/admin/accounts")) return Promise.resolve(json({ accounts: [{ id: "100001", nickname: "Creator 1" }] }));
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        return init?.method === "POST"
          ? new Promise<Response>((r) => { ackSend = r; })
          : Promise.resolve(json({ list: [msg(101, 5001)] }));
      }
      return Promise.resolve(json({}));
    });
    window.eval(read("_shared/fastt.js"));
    window.eval(read("_shared/vault-media.js"));
    window.eval(read("group.js"));

    const texts = () => Array.from(document.querySelectorAll(".pane-body .gb")).map((el) => el.textContent!.match(/m\d+/)![0]);
    const emit = (m: ReturnType<typeof msg>) => listeners.api2_chat_message.forEach((fn) => fn({
      data: JSON.stringify({ __account_id: "100001", __fan_id: 5001, api2_chat_message: m }),
    } as MessageEvent));
    await vi.waitFor(() => expect(texts()).toEqual(["m101"]));
    await vi.waitFor(() => expect(listeners.api2_chat_message).toBeDefined(), { timeout: 4500 });

    emit(msg(101, 5001));
    expect(texts()).toEqual(["m101"]);
    emit(msg(102, 5001));
    expect(texts()).toEqual(["m101", "m102"]);

    const input = document.querySelector(".pane-comp textarea") as HTMLTextAreaElement;
    input.value = "m103";
    input.dispatchEvent(new Event("input"));
    (document.querySelector(".pane-send") as HTMLElement).click();
    await vi.waitFor(() => expect(ackSend).toBeDefined());
    emit(msg(103, 100001));
    ackSend(json(msg(103, 100001)));
    await vi.waitFor(() => expect(input.value).toBe(""));
    expect(texts()).toEqual(["m101", "m102", "m103"]);
  }, 10_000);
});
