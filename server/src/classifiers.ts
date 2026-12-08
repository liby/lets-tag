/**
 * The classifiers whose classifications count, best first: a reply's reading comes from the first one listed that
 * classified it under the current prompt, else under an older one (answers.ts `effective`). An id is the model plus
 * anything that changes its answers, such as reasoning effort. Removing one withdraws what it classified at the next
 * table generation; a classification by an id not listed is stored but counts for nothing. The online classifier's id (claude.ts HAIKU)
 * must stay listed, or the server refuses to start with ANTHROPIC_API_KEY set, and a `claude-*` id needs a price in
 * claude.ts PRICES.
 */
export const CLASSIFIERS: readonly string[] = ["claude-sonnet-5-5", "gpt-6.2-sol@medium", "gpt-6.2-sol@low", "claude-haiku-5-5", "gpt-6.2-astra@low"];

export const classifierRank = (id: string) => CLASSIFIERS.indexOf(id);

/** `id` and every classifier ranked above it: whose classification of a reply makes asking `id` unnecessary. */
export const classifiersAtLeast = (id: string) => CLASSIFIERS.slice(0, classifierRank(id) + 1);
