import { Excalidraw } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_BOARD, isValidBoardName } from "../shared/protocol";
import { createApplier } from "./apply";
import { takeSnapshot } from "./snapshot";
import { BoardSync, type SyncStatus } from "./sync";

function boardFromUrl(): string {
  const name = new URLSearchParams(location.search).get("board") ?? DEFAULT_BOARD;
  return isValidBoardName(name) ? name : DEFAULT_BOARD;
}

const STATUS_COLORS: Record<SyncStatus, string> = {
  connecting: "#f59f00",
  synced: "#2f9e44",
  offline: "#868e96",
  error: "#e03131",
};

export function App() {
  const board = useMemo(() => boardFromUrl(), []);
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [status, setStatus] = useState<{ status: SyncStatus; detail?: string }>({ status: "connecting" });
  const syncRef = useRef<BoardSync | null>(null);

  useEffect(() => {
    document.title = `${board} · BarNapkin`;
  }, [board]);

  useEffect(() => {
    if (!api) return;
    const sync = new BoardSync(api, board, (s, detail) => setStatus({ status: s, detail }), {
      snapshot: (params) => takeSnapshot(api, params),
      apply: createApplier(api),
    });
    // ?debug exposes the Excalidraw API and the sync for end-to-end tests and console poking.
    if (new URLSearchParams(location.search).has("debug")) Object.assign(window, { napkinApi: api, napkinSync: sync });
    syncRef.current = sync;
    sync.start();
    return () => {
      sync.stop();
      syncRef.current = null;
    };
  }, [api, board]);

  return (
    <Excalidraw
      excalidrawAPI={setApi}
      // The board is the whole page: shortcuts work without clicking into it first.
      handleKeyboardGlobally
      onChange={(elements) => syncRef.current?.onLocalChange(elements)}
      renderTopRightUI={() => (
        <div
          title={status.detail ?? status.status}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "0 10px",
            height: 36,
            borderRadius: 8,
            background: "var(--island-bg-color)",
            boxShadow: "var(--shadow-island)",
            fontSize: 13,
            color: "var(--text-primary-color)",
          }}
        >
          <span style={{ width: 8, height: 8, borderRadius: "50%", background: STATUS_COLORS[status.status] }} />
          {board}
          {status.status === "error" && status.detail && (
            <span
              style={{
                maxWidth: 320,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                color: STATUS_COLORS.error,
              }}
            >
              {status.detail}
            </span>
          )}
        </div>
      )}
    />
  );
}
