"use client";

import { useEffect, useState } from "react";

import { eventBus } from "@/lib/events";

function readConnected(): boolean {
  if (typeof eventBus.isConnected !== "function") return false;
  try {
    return eventBus.isConnected();
  } catch {
    return false;
  }
}

/** Mirrors `eventBus.isConnected()` so polling hooks can turn off while SSE
 *  is healthy and snap back to fallback polling if the stream drops. */
export function useSseConnected(): boolean {
  const [connected, setConnected] = useState(readConnected);
  useEffect(() => {
    if (typeof eventBus.onStateChange !== "function") return;
    try {
      return eventBus.onStateChange(setConnected);
    } catch {
      return;
    }
  }, []);
  return connected;
}
