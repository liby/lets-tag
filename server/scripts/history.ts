// Operator steps around the reply-history lookup that seeds a cold start, against the database the server uses:
//
//   node scripts/history.ts uids > uids.json        whom to look up in the current period, and since when
//   node scripts/history.ts unseen history.json > pids.json
//                                                   drops replies that reached quorum; the rest is the list for
//                                                   `extension/scripts/seed.ts --pids`
//
// Both read DATABASE_URL, QUORUM and TRUSTED_INSTALLS as the server does. Their output holds uids and pids: keep it out of
// the repository.
import { readFileSync } from "node:fs";
import { SUSPECT_P } from "../src/aggregate.ts";
import { loadQuorum, required } from "../src/config.ts";
import { close, connect } from "../src/db/client.ts";
import { replyRows } from "../src/db/queries/cards.ts";
import { confirmedPids } from "../src/db/queries/observations.ts";
import { Glossary, loadGlossaryData } from "../src/glossary.ts";
import { periodOf } from "../src/periods.ts";

// Below this many replies, and with no strong one, a history page rarely adds a second thread on the same entity.
const MIN_REPLIES = 3;

const [mode, file] = process.argv.slice(2);
const db = connect(required("DATABASE_URL"));
try {
  if (mode === "uids") {
    const since = periodOf(Math.floor(Date.now() / 1000));
    const users = new Map<number, { n: number; strong: boolean }>();
    for (const r of await replyRows(db, loadQuorum(), since, new Glossary(loadGlossaryData()).version)) {
      const u = users.get(r.uid) ?? { n: 0, strong: false };
      u.n++;
      u.strong ||= Object.values(r.classification?.stances ?? {}).some((s) => Math.max(s.support, s.oppose) >= SUSPECT_P);
      users.set(r.uid, u);
    }
    // Those one more strong reply could give a 疑似 label first, then the most active.
    const uids = [...users]
      .filter(([, u]) => u.strong || u.n >= MIN_REPLIES)
      .sort(([, a], [, b]) => Number(b.strong) - Number(a.strong) || b.n - a.n)
      .map(([uid]) => uid);
    console.log(JSON.stringify({ since, uids }));
    console.error(`${uids.length} users since ${new Date(since * 1000).toISOString()}`);
  } else if (mode === "unseen" && file) {
    const list: { tid: number; pid: number }[] = JSON.parse(readFileSync(file, "utf8"));
    // pid 0 is the author's own opening post, which the extension never uploads as a reply.
    const replies = list.filter((e) => e.pid !== 0);
    const have = await confirmedPids(db, replies.map((e) => e.pid), loadQuorum());
    const unseen = replies.filter((e) => !have.has(e.pid)).map(({ tid, pid }) => ({ tid, pid }));
    console.log(JSON.stringify(unseen));
    console.error(`${replies.length} replies listed, ${replies.length - unseen.length} confirmed, ${unseen.length} to read`);
  } else {
    throw new Error("usage: node scripts/history.ts uids | unseen <history.json>");
  }
} finally {
  await close(db);
}
