"use client";

import { Component, type ReactNode } from "react";

import { isChunkError, tryChunkReload } from "@/lib/chunkReload";

export class TabErrorBoundary extends Component<
  { resetKey: string; onReload?: () => void; children: ReactNode },
  { hasError: boolean; isChunk: boolean }
> {
  state = { hasError: false, isChunk: false };

  static getDerivedStateFromError(error: unknown) {
    return { hasError: true, isChunk: isChunkError(error) };
  }

  componentDidCatch(error: unknown) {
    if (isChunkError(error)) {
      tryChunkReload();
    }
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, isChunk: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="p-6 text-center text-sm text-fg-dim border border-border rounded-xl bg-panel space-y-2"
        >
          <div>
            {this.state.isChunk
              ? "Couldn't load this tab. Reloading discards unsaved edits."
              : "Couldn't load this tab."}
          </div>
          <button
            type="button"
            onClick={() => {
              if (this.state.isChunk) {
                if (this.props.onReload) this.props.onReload();
                else window.location.reload();
              } else {
                this.setState({ hasError: false, isChunk: false });
              }
            }}
            className="text-accent hover:underline font-medium"
          >
            {this.state.isChunk ? "Reload page" : "Retry"}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
