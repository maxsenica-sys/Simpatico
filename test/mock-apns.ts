// A stand-in for the push service the iPhone app registers with: plain HTTP/2 on a free local
// port. It keeps what it was sent and answers as told. Used by apns.test.ts and push.test.ts.
import { createServer, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2";
import type { AddressInfo } from "node:net";

export type Got = { path: string; headers: Record<string, string>; body: Record<string, unknown> };
type Answer = (g: Got) => { status: number; reason?: string };

export async function startMockApns() {
  const got: Got[] = [];
  const sessions = new Set<ServerHttp2Session>();
  let answer: Answer = () => ({ status: 200 });
  let connections = 0;
  const server = createServer();
  server.on("session", (s) => {
    connections++;
    sessions.add(s);
    s.on("close", () => sessions.delete(s));
  });
  server.on("stream", (stream: ServerHttp2Stream, headers) => {
    let text = "";
    stream.setEncoding("utf8");
    stream.on("data", (c: string) => (text += c));
    stream.on("end", () => {
      const flat: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) flat[k] = String(v);
      const g: Got = { path: flat[":path"], headers: flat, body: JSON.parse(text || "{}") as Record<string, unknown> };
      got.push(g);
      const a = answer(g);
      stream.respond({ ":status": a.status, "content-type": "application/json" });
      stream.end(a.reason ? JSON.stringify({ reason: a.reason }) : "");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    got,
    /** How many connections have been opened to it so far. */
    connections: () => connections,
    answerWith: (a: Answer) => void (answer = a),
    /** Cut every open connection, as a network or the service itself sometimes does. */
    cut: () => {
      for (const s of sessions) s.destroy();
    },
    stop: () =>
      new Promise<void>((r) => {
        for (const s of sessions) s.destroy();
        server.close(() => r());
      }),
  };
}

/** Wait (up to 2 s) until something is true. */
export async function until(ok: () => boolean) {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
}
