// What reaches the page of a driven app (scripts/lib/app-driver.mjs and
// apps/ui/src/dev/bridge.ts). Whatever the page runs commands the whole app,
// and everybody on this computer can reach the port. So: only who has the
// token gives work, only who has the token gets it, and the token itself never
// crosses the port. The page's side here is the code of the page.
//
// Nothing here goes through a browser, on purpose: what a browser forbids a web
// page does not count, because other processes do not ask one.
import assert from "node:assert/strict";
import http from "node:http";
import { describe, test, type TestContext } from "node:test";

import { prover, workOnce } from "@ui/dev/bridge";
import { callApp, proof, startDriver } from "../../../../scripts/lib/app-driver.mjs";

const TOKEN = "ab".repeat(32);
const ORIGIN = "http://127.0.0.1:1";
/** A port for a test: any free one, or where the caller may listen. */
const first = Number(process.env.TETHRA_APP_FIRST_PORT ?? 0);
const port = (offset: number) => (first ? first + offset : 0);

async function driver(t: TestContext, options: { answerTime?: number } = {}) {
  const started = await startDriver({ port: port(2), token: TOKEN, origin: ORIGIN, ...options });
  t.after(() => started.close());
  return started;
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** One request with exactly these headers, as any process can send it. */
function send(to: number, route: string, body: unknown, headers: Record<string, string> = {}, method = "POST"): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { agent: false, host: "127.0.0.1", port: to, path: route, method, headers: { "content-type": "application/json", ...headers } },
      (response) => {
        let text = "";
        response.on("data", (part) => (text += part));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }));
      },
    );
    request.on("error", reject);
    request.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

const nonceOf = async (to: number): Promise<string> => JSON.parse((await send(to, "/hello", {})).body).nonce;

const until = async (done: () => boolean) => {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 5));
};

/** The page at work; resolves to the JavaScript it was made to run. */
async function page(to: number, token = TOKEN): Promise<string[]> {
  const ran: string[] = [];
  await workOnce(`http://127.0.0.1:${to}`, await prover(token), async ({ js }) => {
    ran.push(js);
    return { ok: true, value: JSON.stringify(`did ${js}`) };
  });
  return ran;
}

/** Somebody else on the port: hears all, and answers as told. */
async function impostor(t: TestContext, answers: Record<string, (body: Record<string, string>) => unknown>) {
  const heard: string[] = [];
  const server = http.createServer((request, response) => {
    let text = "";
    request.on("data", (part) => (text += part));
    request.on("end", () => {
      heard.push(JSON.stringify(request.headers) + text);
      response.writeHead(200, { connection: "close", "content-type": "application/json" });
      response.end(JSON.stringify(answers[request.url ?? ""]?.(JSON.parse(text)) ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(port(3), "127.0.0.1", resolve));
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  t.after(close);
  return { heard, port: (server.address() as { port: number }).port, close };
}

describe("the driver of the dev app", () => {
  test("work goes to the page and its result comes back", async (t) => {
    const { port: at, connected } = await driver(t);
    const working = page(at);
    await until(connected);
    const answer = await callApp({ port: at, token: TOKEN, name: "eval", js: "return 'ä '" });
    assert.deepEqual(answer, { ok: true, value: JSON.stringify("did return 'ä '") });
    assert.deepEqual(await working, ["return 'ä '"]);
  });

  test("nobody without the token gives or gets work", async (t) => {
    const { port: at, connected } = await driver(t);
    const challenge = "c";
    for (const token of [undefined, "cd".repeat(32)]) {
      const mac = (...parts: unknown[]) => (token ? proof(token, ...parts) : undefined);
      let nonce = await nonceOf(at);
      const call = await send(at, "/call", { nonce, challenge, name: "eval", js: "1", mac: mac("call", nonce, challenge, "eval", "1") });
      assert.equal(call.status, 401);
      nonce = await nonceOf(at);
      const poll = await send(at, "/poll", { nonce, challenge, mac: mac("poll", nonce, challenge) });
      assert.equal(poll.status, 401);
      const result = await send(at, "/result", { id: "1", ok: true, value: "1", mac: mac("result", "1", true, "1") });
      assert.equal(result.status, 401);
    }
    assert.equal(connected(), false, "an attempt is no page");
    await assert.rejects(callApp({ port: at, token: "cd".repeat(32), name: "eval", js: "1" }), /refused \/call \(401\)/);
  });

  test("work without a page is refused, and not kept for the next one", async (t) => {
    const { port: at, connected } = await driver(t);
    const early = await callApp({ port: at, token: TOKEN, name: "eval", js: "early" });
    assert.deepEqual(early, { ok: false, value: "the page is not connected" });
    const working = page(at);
    await until(connected);
    await callApp({ port: at, token: TOKEN, name: "eval", js: "later" });
    assert.deepEqual(await working, ["later"]);
  });

  test("what was heard once is worth nothing", async (t) => {
    const { port: at, connected } = await driver(t, { answerTime: 200 });
    const nonce = await nonceOf(at);
    const body = { nonce, challenge: "c", name: "status", js: "", mac: proof(TOKEN, "call", nonce, "c", "status", "") };
    assert.equal((await send(at, "/call", body)).status, 200);
    assert.equal((await send(at, "/call", body)).status, 401);
    const asked = await nonceOf(at);
    const poll = { nonce: asked, challenge: "c", mac: proof(TOKEN, "poll", asked, "c") };
    void send(at, "/poll", poll).catch(() => undefined); // waits for work until the driver closes
    await until(connected);
    const again = send(at, "/poll", poll).then(({ status }) => status);
    assert.equal(await Promise.race([again, new Promise((resolve) => setTimeout(resolve, 2000, "waits for work"))]), 401);
    const made = { nonce: "made up", challenge: "c", name: "status", js: "", mac: proof(TOKEN, "call", "made up", "c", "status", "") };
    assert.equal((await send(at, "/call", made)).status, 401);
  });

  test("other hosts, other pages and what a page sends without asking are refused", async (t) => {
    const { port: at } = await driver(t);
    assert.equal((await send(at, "/hello", {}, { host: `localhost:${at}` })).status, 403);
    assert.equal((await send(at, "/hello", {}, { host: "rebound.example" })).status, 403);
    for (const origin of ["https://evil.example", "null", "http://127.0.0.1:2", "http://localhost:1"]) {
      const refused = await send(at, "/hello", {}, { origin });
      assert.equal(refused.status, 403, origin);
      assert.equal(refused.headers["access-control-allow-origin"], undefined, origin);
      assert.equal((await send(at, "/poll", "", { origin }, "OPTIONS")).status, 403, origin);
    }
    // The page has work to take, and none to give.
    assert.equal((await send(at, "/call", {}, { origin: ORIGIN })).status, 403);
    const ours = await send(at, "/hello", {}, { origin: ORIGIN });
    assert.equal(ours.status, 200);
    assert.equal(ours.headers["access-control-allow-origin"], ORIGIN);
    assert.equal((await send(at, "/hello", {}, { "content-type": "text/plain" })).status, 415);
    assert.equal((await send(at, "/hello", "", {}, "GET")).status, 405);
    assert.equal((await send(at, "/keys", {})).status, 404);
  });

  test("a port that is taken is an error, not a driver", async (t) => {
    const { port: at } = await driver(t);
    await assert.rejects(startDriver({ port: at, token: TOKEN, origin: ORIGIN }), /EADDRINUSE/);
  });
});

describe("somebody else on the driver's port", () => {
  test("gives the page nothing to run, and does not hear the token", async (t) => {
    const heardBefore = { id: "1", js: "old", mac: proof(TOKEN, "job", "1", "another challenge", "old") };
    for (const job of [
      { id: "1", js: "bad" },
      { id: "1", js: "bad", mac: "0".repeat(64) },
      { id: "1", js: "bad", mac: proof("cd".repeat(32), "job", "1", "c", "bad") },
      heardBefore,
    ]) {
      const other = await impostor(t, { "/hello": () => ({ nonce: "n" }), "/poll": () => job });
      assert.deepEqual(await page(other.port), [], JSON.stringify(job));
      assert.equal(other.heard.length, 2, "hello and poll, and no result");
      assert.ok(!other.heard.join().includes(TOKEN));
      await other.close();
    }
  });

  test("answers no call", async (t) => {
    const other = await impostor(t, { "/hello": () => ({ nonce: "n" }), "/call": () => ({ ok: true, value: "1", mac: "0" }) });
    await assert.rejects(callApp({ port: other.port, token: TOKEN, name: "eval", js: "1" }), /does not come from the driver/);
    assert.ok(!other.heard.join().includes(TOKEN));
  });
});
