import type { LabelDelta, LabelTable } from "@lets-tag/shared";

/** The table after an hourly delta: a changed card replaces the old one, `null` removes the user (an opt-out, say). */
export function applyDelta(table: LabelTable, delta: LabelDelta): LabelTable {
  const users = { ...table.users };
  for (const [uid, card] of Object.entries(delta.users)) {
    if (card) users[uid] = card;
    else delete users[uid];
  }
  const { version, rule_ver, generated_at, collect } = delta;
  return { version, rule_ver, generated_at, collect, users };
}
