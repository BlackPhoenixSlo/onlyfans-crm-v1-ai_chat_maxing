// Shared by TabErrorBoundary and the inline boot script in app/layout.tsx
// (which is built from these constants so the two matchers cannot drift).
// "Failed to load chunk" is what the Turbopack runtime throws.
export const CHUNK_ERROR_PATTERNS = [
  "Loading chunk",
  "Loading CSS chunk",
  "Failed to load chunk",
  "Failed to fetch dynamically imported module",
  "error loading dynamically imported module",
] as const;

export const CHUNK_RELOAD_GUARD_KEY = "chatterly:chunk-reload-attempted";
export const CHUNK_RELOAD_COUNT_KEY = "chatterly:chunk-reload-count";
export const CHUNK_RELOAD_MAX = 3;
export const CHUNK_RELOAD_COOLDOWN_MS = 60_000;

export function isChunkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; message?: string };
  if (e.name === "ChunkLoadError") return true;
  const msg = e.message ?? "";
  return CHUNK_ERROR_PATTERNS.some((p) => msg.includes(p));
}

export function tryChunkReload(): boolean {
  try {
    const s = window.sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY);
    if (s && Date.now() - Number(s) < CHUNK_RELOAD_COOLDOWN_MS) return false;
    const c = Number(window.sessionStorage.getItem(CHUNK_RELOAD_COUNT_KEY) || "0");
    if (c >= CHUNK_RELOAD_MAX) return false;
    window.sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, String(Date.now()));
    window.sessionStorage.setItem(CHUNK_RELOAD_COUNT_KEY, String(c + 1));
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

// app/layout.tsx stale-chunk recovery. Must be an inline script (not a React component)
// because the chunk that most often goes stale after a Turbopack restart
// is the layout chunk itself — if the React tree can't boot, a component-
// based handler never registers its listener and the tab just sits blank
// until the user manually reloads. This script runs while HTML parses,
// before any chunk is requested, so it survives a missing layout chunk.
//
// Same guard semantics as before: ≤3 reloads per session, 60s cooldown,
// bail if sessionStorage is blocked (better a blank tab than a 1000 req/s
// reload loop).
export const CHUNK_ERROR_BOOT_SCRIPT = `
(function(){
  var GUARD=${JSON.stringify(CHUNK_RELOAD_GUARD_KEY)},COUNT=${JSON.stringify(CHUNK_RELOAD_COUNT_KEY)},MAX=${CHUNK_RELOAD_MAX},COOL=${CHUNK_RELOAD_COOLDOWN_MS};
  var PATTERNS=${JSON.stringify(CHUNK_ERROR_PATTERNS)};
  function stale(e){if(!e)return false;if(e.name==='ChunkLoadError')return true;var m=e.message||'';
    for(var i=0;i<PATTERNS.length;i++){if(m.indexOf(PATTERNS[i])>=0)return true;}return false;}
  function reload(){try{var s=sessionStorage.getItem(GUARD);if(s&&Date.now()-Number(s)<COOL)return;
    var c=Number(sessionStorage.getItem(COUNT)||'0');if(c>=MAX){console.warn('[chunk-reloader] reload cap reached');return;}
    sessionStorage.setItem(GUARD,String(Date.now()));sessionStorage.setItem(COUNT,String(c+1));}catch(_){return;}
    location.reload();}
  addEventListener('error',function(ev){if(stale(ev.error)||stale({message:ev.message}))reload();});
  addEventListener('unhandledrejection',function(ev){if(stale(ev.reason))reload();});
})();
`;
