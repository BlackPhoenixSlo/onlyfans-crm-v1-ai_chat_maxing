"use client";

import { useEffect, useState } from "react";

import { eventBus } from "@/lib/events";

/** Mirrors `eventBus.isConnected()` so polling hooks can turn off while SSE
 *  is healthy and snap back to fallback polling if the stream drops. */
export function useSseConnected(): boolean {
  const [connected, setConnected] = useState(() => eventBus.isConnected());
  useEffect(() => eventBus.onStateChange(setConnected), []);
  return connected;
}
