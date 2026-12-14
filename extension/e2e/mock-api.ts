import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ReadTokenRequest, ThreadHotRequest, UsersLookupRequest, type UsersResponse, type ThreadHot } from "@lets-tag/shared";

export interface MockApi {
  url: string;
  observed: { body: unknown; authorization: string | undefined }[]; // POST /v1/observe
  threadAuthorizations: (string | undefined)[];
  challenges(): number; // GET /v1/install/challenge requests so far
  /** Holds the next challenge responses until the returned function is called. */
  holdChallenge(): () => void;
  close(): Promise<void>;
}

export async function startMockApi(data: UsersResponse, hot: ThreadHot): Promise<MockApi> {
  const observed: MockApi["observed"] = [];
  const threadAuthorizations: (string | undefined)[] = [];
  let challenges = 0;
  let challengeGate: Promise<void> | null = null;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "GET" && path === "/v1/install/challenge") {
      challenges++;
      await challengeGate;
      return json(200, { challenge: "c1", difficulty: 4 });
    }
    if (req.method === "POST" && path === "/v1/install") return json(200, { token: "t-test" });
    if (req.method === "GET" && path === "/v1/read-token/challenge") return json(200, { challenge: "c2", difficulty: 4 });
    if (req.method === "POST" && path === "/v1/read-token") {
      if (!ReadTokenRequest.safeParse(body).success || body.challenge !== "c2") return json(400, {});
      return json(200, { token: "t-read", expires_at: Math.floor(Date.now() / 1000) + 3600 });
    }
    if (req.method === "POST" && path === "/v1/users/lookup") {
      if (req.headers.authorization !== "Bearer t-read") return json(401, {});
      const parsed = UsersLookupRequest.safeParse(body);
      if (!parsed.success) return json(400, {});
      const users = Object.fromEntries(Object.entries(data.users).filter(([uid]) => parsed.data.uids.includes(Number(uid))));
      return json(200, { ...data, users });
    }
    if (req.method === "POST" && path === "/v1/threads/hot") {
      if (!ThreadHotRequest.safeParse(body).success || body.tid !== hot.tid) return json(400, {});
      threadAuthorizations.push(req.headers.authorization);
      return json(200, { ...hot, hot: hot.hot.filter((r) => body.pids.includes(r.pid)) });
    }
    if (req.method === "POST" && path === "/v1/observe") {
      observed.push({ body, authorization: req.headers.authorization });
      return json(200, { accepted: true });
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    observed,
    threadAuthorizations,
    challenges: () => challenges,
    holdChallenge: () => {
      let release!: () => void;
      challengeGate = new Promise((r) => (release = r));
      return () => {
        challengeGate = null;
        release();
      };
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
}
