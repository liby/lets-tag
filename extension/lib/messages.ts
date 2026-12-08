import { browser } from "wxt/browser";
import { z } from "zod";
import { HOT_MAX, type FeedbackRequest, type ThreadHot, type ThreadObservation, type UserCard } from "@lets-tag/shared";

/** What the MAIN-world script reads from NGA's page variables. The page can write these too, so it is validated. */
export const PageData = z.object({
  tid: z.number().int().positive(),
  fid: z.number().int(),
  page: z.number().int().positive(),
  pages: z.number().int().positive(),
  posts: z
    .array(
      z.object({
        i: z.number().int().min(0).max(99),
        pid: z.number().int().nonnegative(),
        uid: z.number().int(), // anonymous floors are negative
        postTime: z.number().int().positive(),
        orgFid: z.number().int().nullable(),
      }),
    )
    .max(30),
  /**
   * NGA's own hot replies (热点回复), in its order; only a thread's first page has them. Capped here rather than in the
   * MAIN-world script, which would otherwise bundle the shared contract and zod into the page.
   */
  hot: z
    .array(
      z.object({
        pid: z.number().int().positive(),
        uid: z.number().int(), // anonymous replies are negative
      }),
    )
    .transform((hot) => hot.slice(0, HOT_MAX)),
});
export type PageData = z.infer<typeof PageData>;

export interface TableMeta {
  rule_ver: string | null;
  generated_at: number | null; // unix seconds of the table the cards come from
  synced: boolean; // false when the last sync failed and the cards may be stale
}

export type Request =
  | { type: "lookup"; uids: number[] }
  | { type: "observe"; obs: ThreadObservation }
  | { type: "thread"; tid: number; pids: number[] }
  | { type: "feedback"; req: FeedbackRequest }
  | { type: "optout"; uid: number };

export interface Responses {
  lookup: { cards: Record<string, UserCard>; meta: TableMeta };
  observe: null;
  thread: ThreadHot | null;
  feedback: boolean;
  optout: boolean;
}

export const send = <T extends Request>(msg: T): Promise<Responses[T["type"]]> => browser.runtime.sendMessage(msg);
