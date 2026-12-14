/** Server base URL; set WXT_API_BASE at build time. */
export const API_BASE: string = import.meta.env.WXT_API_BASE ?? "http://localhost:7457";

export const LOOKUP_CACHE_MS = 10 * 60_000;
export const LOOKUP_WAIT_MS = 6_000;

// Every page: NGA opens threads in place from lists and other pages, so a script matched to read.php alone would miss them.
export const NGA_MATCHES = ["*://bbs.nga.cn/*", "*://ngabbs.com/*"];

/** window.postMessage tags between the MAIN-world reader and the isolated content script. */
export const PAGE_MESSAGE = "lets-tag/page";
export const PAGE_REQUEST = "lets-tag/request";

/**
 * NGA's own scripts cannot reach into a closed shadow root, so they cannot read my notes or press the card's buttons.
 * E2E builds (`wxt build --mode e2e`) open it because Playwright only queries inside open roots.
 */
export const SHADOW_MODE: ShadowRootMode = import.meta.env.MODE === "e2e" ? "open" : "closed";
