// The way from the command line into the page of a running dev app.
//
// startDriver listens on 127.0.0.1. The page (apps/ui/src/dev/bridge.ts) asks
// it for work, runs it and answers; callApp gives it work. What the page runs
// commands the whole app, and any process and any web page on this computer can
// reach a port. So nobody here is believed without a proof:
//
//   - Page, driver and caller have one token. It never crosses the port: each
//     message carries an HMAC made with it.
//   - Who asks for something first gets a random number from /hello and has to
//     use it in the proof. A number is good for one message and one minute.
//   - Who asks also sends a number of his own, and the answer has to prove that
//     it was made for that one. So a job, or an answer, that somebody heard
//     before is worth nothing, and nobody who took the port can give a job.
//   - There is no work for later: without a page at hand a call is refused.
//
// What browsers do on their own (CORS, mixed content) is kept in order, but
// nothing rests on it: other processes do not go through a browser.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";

import { localUrl } from "./worktree.mjs";

const NONCE_LIFETIME = 60_000;
const MOST_NONCES = 1000;
const POLL_TIME = 25_000;
const ANSWER_TIME = 30_000;
/** A picture of a large window, in base64, fits. */
const LARGEST_BODY = 64 * 1024 * 1024;

/** The proof that whoever has the token wrote exactly these parts. */
export function proof(token, ...parts) {
  return createHmac("sha256", token).update(JSON.stringify(parts)).digest("hex");
}

function proves(token, given, ...parts) {
  const expected = Buffer.from(proof(token, ...parts));
  const received = Buffer.from(typeof given === "string" ? given : "");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/**
 * Starts the driver; resolves when it listens, and rejects when the port is
 * taken. `origin` is that of the page. Port 0 takes any free one.
 */
export async function startDriver({ port, token, origin, answerTime = ANSWER_TIME }) {
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("the driver needs a token of 64 hex digits");
  const nonces = new Map(); // number -> when it ends
  const waiting = []; // pages that asked for work: { challenge, send }
  const results = new Map(); // id of a job -> who waits for its result
  let lastPoll = 0;
  const connected = () => waiting.length > 0 || results.size > 0 || Date.now() - lastPoll < 5000;

  const hello = () => {
    const now = Date.now();
    for (const [nonce, end] of nonces) if (end < now) nonces.delete(nonce);
    if (nonces.size >= MOST_NONCES) nonces.delete(nonces.keys().next().value);
    const nonce = randomBytes(16).toString("hex");
    nonces.set(nonce, now + NONCE_LIFETIME);
    return { nonce };
  };
  const spend = (nonce) => {
    const end = nonces.get(nonce);
    return nonces.delete(nonce) && end >= Date.now();
  };

  /** A job for the page; resolves to its result. */
  const run = (js) =>
    new Promise((resolve) => {
      const id = randomBytes(8).toString("hex");
      const finish = (result) => {
        clearTimeout(timer);
        clearTimeout(noPage);
        results.delete(id);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ ok: false, value: `no answer in ${answerTime} ms` }), answerTime);
      // Between two jobs the page needs a moment to ask again.
      let noPage;
      const give = () => {
        const page = waiting.shift();
        if (page) page.send(200, { id, js, mac: proof(token, "job", id, page.challenge, js) });
        else if (Date.now() - lastPoll < 5000 || results.size > 1) noPage = setTimeout(give, 20);
        else finish({ ok: false, value: "the page is not connected" });
      };
      results.set(id, finish);
      give();
    });

  const routes = {
    "/hello": () => [200, hello()],
    "/poll": (body, request) => {
      if (!proves(token, body.mac, "poll", body.nonce, body.challenge) || !spend(body.nonce)) return [401];
      lastPoll = Date.now();
      return new Promise((resolve) => {
        const entry = {
          challenge: body.challenge,
          send: (status, answer) => {
            clearTimeout(timer);
            lastPoll = Date.now();
            resolve([status, answer]);
          },
        };
        const leave = () => {
          const index = waiting.indexOf(entry);
          if (index >= 0) waiting.splice(index, 1);
        };
        const timer = setTimeout(() => {
          leave();
          entry.send(204);
        }, POLL_TIME);
        request.socket.on("close", () => {
          clearTimeout(timer);
          leave();
        });
        waiting.push(entry);
      });
    },
    "/result": ({ id, ok, value, mac }) => {
      if (!proves(token, mac, "result", id, ok, value)) return [401];
      lastPoll = Date.now();
      results.get(id)?.({ ok, value });
      return [200, {}];
    },
    "/call": async ({ nonce, challenge, name, js, mac }) => {
      if (!proves(token, mac, "call", nonce, challenge, name, js) || !spend(nonce)) return [401];
      const { ok, value } = name === "eval" ? await run(js) : { ok: true, value: JSON.stringify({ connected: connected() }) };
      return [200, { ok, value, mac: proof(token, "answer", challenge, ok, value) }];
    },
  };

  const answer = async (request) => {
    // A name that leads here from elsewhere (DNS rebinding) is not this server.
    if (request.headers.host !== `127.0.0.1:${server.address()?.port}`) return [403];
    const from = request.headers.origin;
    // A browser names the page a request comes from. Only one page works with
    // this server, and none may give it work.
    if (from !== undefined && (from !== origin || request.url === "/call")) return [403];
    if (request.method === "OPTIONS") return [204];
    const route = Object.hasOwn(routes, request.url) ? routes[request.url] : undefined;
    if (!route) return [404];
    if (request.method !== "POST") return [405];
    // A browser does not send this type to another origin without asking.
    if (request.headers["content-type"] !== "application/json") return [415];
    let body;
    try {
      body = JSON.parse(await read(request));
    } catch {
      return [400];
    }
    if (body === null || typeof body !== "object") return [400];
    return route(body, request);
  };

  const server = http.createServer(async (request, response) => {
    const [status, body] = await answer(request).catch(() => [500]);
    // A connection that is kept can be closed by one side just as the other
    // writes to it, and the request is lost.
    const headers = { connection: "close", "cache-control": "no-store", vary: "origin" };
    if (request.headers.origin === origin && status !== 403) {
      headers["access-control-allow-origin"] = origin;
      headers["access-control-allow-headers"] = "content-type";
      headers["access-control-allow-methods"] = "POST";
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    response.writeHead(status, headers);
    response.end(body === undefined ? "" : JSON.stringify(body));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port, host: "127.0.0.1", exclusive: true }, resolve);
  });
  return {
    port: server.address().port,
    connected,
    run,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

function read(request) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    request.on("data", (part) => {
      size += part.length;
      if (size > LARGEST_BODY) {
        reject(new Error("too large"));
        request.destroy();
      } else parts.push(part);
    });
    request.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    request.on("error", reject);
  });
}

/**
 * Asks the driver on `port` for something: "eval" with JavaScript for the page,
 * or "status". Resolves to { ok, value }; `value` is JSON text, or the error.
 */
export async function callApp({ port, token, name, js = "" }) {
  const post = async (route, body) => {
    const response = await fetch(`${localUrl(port)}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`the driver refused ${route} (${response.status})`);
    return response.json();
  };
  const { nonce } = await post("/hello", {});
  const challenge = randomBytes(16).toString("hex");
  const { ok, value, mac } = await post("/call", {
    nonce,
    challenge,
    name,
    js,
    mac: proof(token, "call", nonce, challenge, name, js),
  });
  if (!proves(token, mac, "answer", challenge, ok, value)) {
    throw new Error("the answer does not come from the driver of this app");
  }
  return { ok, value };
}
