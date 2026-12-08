// Reply-history lookup in the operator's own logged-in NGA tab: one `searchpost` page per user, kept
// to `(tid, pid)` of our boards since the period start. Progress lives in localStorage, so a closed or reloaded tab picks
// up where it stopped when this runs again.
//
// In a dedicated ngabbs.com tab that nothing else navigates:
//   1. localStorage.setItem("lets-tag-history", JSON.stringify(<output of `server/scripts/history.ts uids`>))
//   2. run this file in the console
//   3. when the title says 已停, check the login (or wait out NGA) and run this file again
//   4. when it says 完成: copy(JSON.parse(localStorage.getItem("lets-tag-history")).entries), save it as history.json for
//      `history.ts unseen`, then localStorage.removeItem("lets-tag-history")
(() => {
  const KEY = "lets-tag-history";
  // Copy of BOARDS in shared/src/api.ts: a console script cannot import it.
  const BOARDS = new Set([-152678, 479, 510557]);
  // `searchpost` is NGA's most throttled endpoint, and the account is the operator's own: one user a minute.
  const INTERVAL_MS = 60_000;
  const SLOW_MS = 120_000;
  const COOLDOWN_MS = 30 * 60_000;
  const COOLDOWNS_MAX = 2;

  const st = JSON.parse(localStorage.getItem(KEY) || "null");
  if (!st || !Array.isArray(st.uids) || !st.since) return "no state: set it from `history.ts uids` first";
  if (st.status === "done") return st.status;
  // A stopped run (lost login, NGA refusing for an hour) resumes on the uid it stopped at.
  st.status = "running";
  if (window.__letsTagHistory) return "already running in this tab";
  // Each step stamps the heartbeat; a recent one means another tab is running the loop.
  if (Date.now() - (st.heartbeat ?? 0) < 3 * 60_000) return "running in another tab";
  window.__letsTagHistory = true;
  Object.assign(st, { i: st.i ?? 0, entries: st.entries ?? [], missing: st.missing ?? 0, skipped: st.skipped ?? [], cooldowns: 0, interval: Math.max(st.interval ?? 0, INTERVAL_MS) });

  const save = () => localStorage.setItem(KEY, JSON.stringify(st));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const title = (state) => (document.title = `【${state}】Let's Tag ${st.i}/${st.uids.length}`);

  (async () => {
    title("采集中，勿关");
    while (st.i < st.uids.length) {
      const uid = st.uids[st.i];
      st.heartbeat = Date.now();
      save();
      let status = 0;
      let data = null;
      try {
        const res = await fetch(`/thread.php?searchpost=1&authorid=${uid}&lite=js`, { credentials: "include" });
        status = res.status;
        const text = new TextDecoder("gbk").decode(await res.arrayBuffer());
        data = JSON.parse(text.replace(/^window\.script_muti_get_var_store=/, "").replace(/;?\s*$/, ""));
      } catch {}
      const d = data?.data;
      const err = data?.error ? String(Object.values(data.error)[0]) : "";
      st.last = { uid, status, why: err.slice(0, 60) || undefined, at: Date.now() };
      // NGA says so, or answers without a current user: the login is gone. Stop on this uid, to resume after logging in.
      if (status === 200 && (err.includes("必须登录") || (data && !err && !d?.__CU?.uid))) {
        st.last.why = "not logged in";
        break;
      }
      // A deleted account answers `2048:无此用户`; the same code also means 服务器忙, so the text decides.
      if (status === 200 && err.includes("无此用户")) {
        st.missing++;
      } else if (status !== 200 || !data || err) {
        // NGA throttles with 503 or with 200 and an error: slow down and wait.
        st.interval = SLOW_MS;
        if (st.failedUid !== uid) {
          if (st.cooldowns === COOLDOWNS_MAX) break;
          st.failedUid = uid;
          st.cooldowns++;
          st.heartbeat = Date.now() + COOLDOWN_MS;
          save();
          await sleep(COOLDOWN_MS);
          continue;
        }
        // The same uid failing right after a cooldown is that account, not the endpoint: skip it, listed to retry later.
        st.skipped.push(uid);
      } else {
        for (const r of Object.values(d.__T ?? {})) {
          const postdate = r.__P?.postdate ?? r.postdate;
          const pid = Number(r.__P?.pid ?? 0);
          if (BOARDS.has(Number(r.fid)) && postdate >= st.since && pid > 0) st.entries.push({ uid, tid: Number(r.tid), pid, postdate });
        }
      }
      st.i++;
      save();
      title("采集中，勿关");
      if (st.i < st.uids.length) await sleep(st.interval);
    }
    st.status = st.i < st.uids.length ? "stopped" : "done";
    save();
    title(st.status === "done" ? `采集完成${st.skipped.length ? `，跳过 ${st.skipped.length} 人` : ""}` : "采集已停");
    window.__letsTagHistory = false;
  })();
  return `running from ${st.i} of ${st.uids.length}`;
})();
