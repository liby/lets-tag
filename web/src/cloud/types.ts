import type { UserWords } from "@lets-tag/shared";

export type WordKind = UserWords["words"][number]["kind"];
export type Excerpt = UserWords["posts"][number]["excerpts"][number];
export type Mark = Excerpt["marks"][number];
