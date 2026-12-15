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
  data?: Record<number, { uid: number }>;
  error?: Record<number, string>;
}

export function ngaReply(result?: NgaResult) {
  if (result?.error) return /(?:^|[:：])找不到用户$/.test(result.error[0] ?? "") ? null : false;
  return result?.data?.[0]?.uid ?? false;
}

export async function ngaUid(name: string): Promise<number | undefined> {
  const encoded = encodeName(name);
  if (!encoded) return;
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.sandbox.add("allow-scripts");
  frame.srcdoc = `<meta name="referrer" content="no-referrer">
    <script src="https://ngabbs.com/nuke.php?__lib=ucp&__act=get&lite=js&username=${encoded}"></script>
    <script>
      parent.postMessage((${ngaReply})(window.script_muti_get_var_store), "*");
    </script>`;

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => fail("NGA lookup timed out"), NGA_WAIT_MS);
    function cleanup() {
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
      frame.remove();
    }
    function fail(message: string) {
      cleanup();
      reject(new Error(message));
    }
    function receive(event: MessageEvent) {
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      const uid = parseUid(String(event.data));
      if (!uid && event.data !== null) return fail("Unexpected NGA lookup response");
      cleanup();
      resolve(uid);
    }
    window.addEventListener("message", receive);
    document.body.append(frame);
  });
}
