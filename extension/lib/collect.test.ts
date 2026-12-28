import { expect, it } from "vitest";
import { NAME_MAX, ObserveRequest } from "@lets-tag/shared";
import { collect } from "./collect.ts";

it("keeps page names intact and omits deleted-account placeholders and overlong names", () => {
  const names = [" Op ", "UID12", "UID12x", "a".repeat(NAME_MAX), "b".repeat(NAME_MAX + 1), ""];
  document.body.innerHTML = names.map((name, i) =>
    `<a name="l${i}">#${i}</a><a id="postauthor${i}">${name}</a><p id="postcontent${i}">text</p>`,
  ).join("");
  const posts = names.map((_, i) => ({ i, pid: i, uid: i + 1, postTime: 1, orgFid: null }));
  const { obs } = collect({ tid: 1, fid: 479, page: 1, pages: 1, posts, hot: [] });
  expect(obs.op_name).toBe("Op");
  expect(obs.replies.map((r) => r.name)).toEqual([undefined, "UID12x", names[3], undefined, undefined]);
});

it("reports the opening author with an empty excerpt when the post contains only a quote", () => {
  document.body.innerHTML = `<a name="l0">#0</a><a id="postauthor0">Op</a>
    <div id="postcontent0"><div class="quote"><a href="?uid=17" class="userlink">Other</a>Quoted text</div></div>`;
  const posts = [{ i: 0, pid: 0, uid: 23, postTime: 1, orgFid: null }];
  const { obs } = collect({ tid: 1, fid: 479, page: 1, pages: 1, posts, hot: [] });
  expect(ObserveRequest.parse({ batch: [obs] }).batch[0]).toMatchObject({ op_uid: 23, op_excerpt: "", replies: [] });
});
