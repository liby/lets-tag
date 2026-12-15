import type { InstallChallenge } from "@lets-tag/shared";

interface Turnstile {
  render(container: HTMLElement, options: {
    sitekey: string;
    appearance: "interaction-only";
    size: "flexible";
    callback: (value: string) => void;
    "error-callback": () => void;
  }): string;
  remove(id: string): void;
}

declare global {
  interface Window { turnstile?: Turnstile }
}

const sitekey = import.meta.env.VITE_TURNSTILE_SITE_KEY || (import.meta.env.DEV ? "1x00000000000000000000AA" : "");
const TURNSTILE_WAIT_MS = 15_000;
const POW_TIMEOUT_MS = 60_000;

export async function turnstile(): Promise<string | undefined> {
  if (!sitekey) return;
  const container = document.querySelector<HTMLElement>("#verification")!;
  let widget: string | undefined;
  let timeout: number | undefined;
  const script = document.createElement("script");
  try {
    return await new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error("Turnstile unavailable"));
      const render = () => {
        if (!window.turnstile) return fail();
        widget = window.turnstile.render(container, {
          sitekey, appearance: "interaction-only", size: "flexible",
          callback: resolve, "error-callback": fail,
        });
      };
      timeout = window.setTimeout(() => reject(new Error("Turnstile timed out")), TURNSTILE_WAIT_MS);
      if (window.turnstile) return render();
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.onload = render;
      script.onerror = fail;
      document.head.append(script);
    });
  } finally {
    clearTimeout(timeout);
    script.onload = null;
    script.remove();
    if (widget) window.turnstile?.remove(widget);
  }
}

export async function proofOfWork(challenge: InstallChallenge) {
  const worker = new Worker(new URL("./pow.worker.ts", import.meta.url), { type: "module" });
  let timeout: number | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      timeout = window.setTimeout(() => reject(new Error("Proof of work timed out")), POW_TIMEOUT_MS);
      worker.onmessage = (event) => resolve(event.data);
      worker.onerror = (event) => reject(new Error(event.message || "Proof of work failed"));
      worker.postMessage(challenge);
    });
  } finally {
    clearTimeout(timeout);
    worker.terminate();
  }
}
