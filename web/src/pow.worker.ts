import type { InstallChallenge } from "@lets-tag/shared";
import { solvePow } from "@lets-tag/shared/pow";

self.onmessage = async ({ data }: MessageEvent<InstallChallenge>) => {
  self.postMessage(await solvePow(data.challenge, data.difficulty));
};
