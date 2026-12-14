import { storage } from "wxt/utils/storage";
import { BOARDS, type UsersResponse } from "@lets-tag/shared";

export const lastLookup = storage.defineItem<Pick<UsersResponse, "table" | "collect">>("local:lastLookup");

export interface Settings {
  boards: number[]; // fids the extension is active on
  display: "show" | "hover"; // tags on the floors, or only in the card that hovering the name opens
  showMid: boolean; // also show mid-confidence tags (「X 黑?」)
  showStyle: boolean; // 端水大师 / 乐子人
  showBar: boolean; // thread bar with headcount and hot replies
  upload: boolean; // contribute the replies I read to the shared table; off until I agree on the welcome page
}

export const settings = storage.defineItem<Settings>("local:settings", {
  fallback: { boards: [...BOARDS.keys()], display: "show", showMid: true, showStyle: false, showBar: true, upload: false },
});

/** My own notes on people, keyed by uid. Never uploaded. */
export const notes = storage.defineItem<Record<string, string>>("local:notes", { fallback: {} });

/** People whose tags I chose not to see. Never uploaded. */
export const hidden = storage.defineItem<number[]>("local:hidden", { fallback: [] });

/** Applies `change` to the value stored now, not to a page's copy, which another page or tab may have changed since. */
export async function update<T>(item: { getValue(): Promise<T>; setValue(value: T): Promise<void> }, change: (current: T) => T): Promise<void> {
  await item.setValue(change(await item.getValue()));
}
