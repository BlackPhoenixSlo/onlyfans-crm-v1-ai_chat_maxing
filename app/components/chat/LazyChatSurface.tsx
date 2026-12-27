"use client";

import { createLazyOverlay } from "@/lib/lazyOverlay";

export const chatSurfaceOverlay = createLazyOverlay(() =>
  import("./ChatSurface").then((m) => m.ChatSurface),
);
