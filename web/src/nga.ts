import { authorName } from "@lets-tag/shared";
import { parseUid } from "./input.ts";

const NGA_WAIT_MS = 8_000;

function gbkTable() {
  const table = new Map<string, number>();
  const decoder = new TextDecoder("gbk");
  const bytes = new Uint8Array(2);
  for (let hi = 0x81; hi <= 0xfe; hi++) {
    bytes[0] = hi;
    for (let lo = 0x40; lo <= 0xfe; lo++) {
      bytes[1] = lo;
      const char = decoder.decode(bytes);
      if (char !== "\ufffd" && !table.has(char)) table.set(char, hi << 8 | lo);
    }
  }
  return table;
}

let gbk: Map<string, number> | undefined;
const percent = (byte: number) => "%" + byte.toString(16).padStart(2, "0");

export function encodeName(name: string) {
  let encoded = "";
  for (const char of name) {
    const code = char.charCodeAt(0);
    if (code < 128) {
      encoded += percent(code);
    } else {
      const pair = (gbk ??= gbkTable()).get(char);
      if (!pair) return;
      encoded += percent(pair >> 8) + percent(pair & 255);
    }
  }
  return encoded;
}

interface NgaResult {
  data?: Record<number, { uid: number; username?: unknown }>;
  error?: Record<number, string>;
}

export function ngaReply(result?: NgaResult, byUid = false) {
  const user = result?.data?.[0];
  if (byUid) return typeof user?.username === "string" ? user.username : null;
  if (result?.error) return /(?:^|[:：])找不到用户$/.test(result.error[0] ?? "") ? null : false;
  return user?.uid ?? false;
}

export async function ngaUid(name: string): Promise<number | undefined> {
  const encoded = encodeName(name);
  if (!encoded) return;
  const reply = await ngaLookup(encoded);
  const uid = parseUid(String(reply));
  if (!uid && reply !== null) throw new Error("Unexpected NGA lookup response");
  return uid;
}

export async function ngaName(uid: number) {
  return authorName(await ngaLookup(uid));
}

function ngaLookup(query: string | number): Promise<unknown> {
  const byUid = typeof query === "number";
  const field = byUid ? "uid" : "username";
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.sandbox.add("allow-scripts");
  frame.srcdoc = `<meta name="referrer" content="no-referrer">
    <script src="https://ngabbs.com/nuke.php?__lib=ucp&__act=get&lite=js&${field}=${query}"></script>
    <script>
      parent.postMessage((${ngaReply})(window.script_muti_get_var_store, ${byUid}), "*");
    </script>`;

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("NGA lookup timed out"));
    }, NGA_WAIT_MS);
    function cleanup() {
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
      frame.remove();
    }
    function receive(event: MessageEvent) {
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      cleanup();
      resolve(event.data);
    }
    window.addEventListener("message", receive);
    document.body.append(frame);
  });
}
