// A relay on the runner's loopback between SkillSpector and the team's own endpoint (a base-url, or
// an OpenAI-compatible provider). SkillSpector is given the relay's address and a placeholder key;
// the relay holds the real key and adds it to each request it passes on.
//
// It exists because SkillSpector's model clients (the anthropic and openai SDKs, through httpx)
// follow redirects, and httpx keeps every header but Authorization on a redirect to another host, so
// a redirecting base-url would get the pull request's files and Anthropic's x-api-key header sent on.
// The relay never follows a redirect: it answers SkillSpector with an error instead. And it records
// how each model call ended, so a call that was rate-limited, timed out or answered empty is known
// here even when SkillSpector's report does not say so.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";

import { redactKey } from "./providers.mjs";

const DEFAULT_BASE = { anthropic: "https://api.anthropic.com", openai: "https://api.openai.com/v1" };
// Request headers SkillSpector's clients send that are passed on; everything else stays here, the
// placeholder credential among them. No accept-encoding: the relay reads each answer.
const PASS_REQUEST = /^(?:content-type|accept|user-agent|anthropic-version|anthropic-beta|x-stainless-[a-z0-9-]+)$/;
// Response headers SkillSpector's clients read: the retry hints and the type.
const PASS_RESPONSE = /^(?:content-type|retry-after|retry-after-ms|request-id|x-request-id|x-ratelimit-[a-z0-9-]+|anthropic-ratelimit-[a-z0-9-]+)$/;
const MAX_BODY = 32 * 1024 * 1024;

/** The endpoint the relay passes requests to, or an error message. */
export function relayTarget(provider, baseUrl) {
  if (!DEFAULT_BASE[provider]) return { error: `the skills check runs with the anthropic or openai provider, not "${provider}"` };
  const base = String(baseUrl || DEFAULT_BASE[provider]).replace(/\/+$/, "");
  if (!/^https:\/\/[^\s/]+/.test(base) || /\s/.test(base)) return { error: "base-url must be an https:// URL" };
  let url;
  try {
    url = new URL(base);
  } catch {
    return { error: "base-url is not a URL" };
  }
  if (url.username || url.password || url.search || url.hash) return { error: "base-url has a user, query or fragment" };
  return { url };
}

/**
 * The text with every run of 8 or more characters that also occurs in the key replaced, at any
 * length. providers.mjs's redactKey does the same for error messages but keeps only their first
 * 2000 characters; an answer is passed on whole.
 */
export function scrubKey(text, key) {
  if (!key || key.length < 4) return text;
  if (key.length < 8) return text.split(key).join("[redacted]");
  const n = 8;
  const grams = new Set();
  for (let i = 0; i + n <= key.length; i++) grams.add(key.slice(i, i + n));
  let hit = null;
  for (let i = 0; i + n <= text.length; i++) {
    if (grams.has(text.slice(i, i + n))) (hit ||= new Uint8Array(text.length)).fill(1, i, i + n);
  }
  if (!hit) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (!hit[i]) out += text[i];
    else if (i === 0 || !hit[i - 1]) out += "[redacted]";
  }
  return out;
}

/**
 * How one answer ended, by the relay's reading of it. Only "answered" counts as a model call done.
 * @returns {"answered"|"empty"|"cut-off"|"not-json"}
 */
export function answerKind(provider, text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return "not-json";
  }
  if (provider === "anthropic") {
    const content = Array.isArray(j?.content) ? j.content : [];
    if (j?.stop_reason === "max_tokens" || j?.stop_reason === "refusal") return "cut-off";
    const said = content.some((b) => (b?.type === "text" && String(b.text || "").trim()) || b?.type === "tool_use");
    return said ? "answered" : "empty";
  }
  const choice = Array.isArray(j?.choices) ? j.choices[0] : null;
  if (!choice) return "empty";
  if (choice.finish_reason === "length" || choice.finish_reason === "content_filter") return "cut-off";
  const m = choice.message || {};
  const content = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p) => p?.text || "").join("") : "";
  const calls = Array.isArray(m.tool_calls) ? m.tool_calls.filter((c) => String(c?.function?.arguments || "").trim()) : [];
  return content.trim() || calls.length ? "answered" : "empty";
}

// How an attempt that did not end in an answer is described, worst first.
const ENDINGS = [
  ["redirected", "redirected (not followed)"],
  ["key-rejected", "the key was rejected"],
  ["rate-limited", "rate-limited"],
  ["timed-out", "timed out"],
  ["server-error", "a server error"],
  ["unreachable", "the endpoint was not reached"],
  ["empty", "answered empty"],
  ["cut-off", "cut off"],
  ["not-json", "not a JSON answer"],
  ["too-large", "too large"],
  ["refused", "refused by the relay"],
];

/**
 * What the relay's record says was not checked, as lines for the summary. Each call is the series of
 * requests with one body: the SDK and SkillSpector resend a body unchanged when they retry, so the
 * last request with a body is how that call ended.
 * @param {{calls: Map<string, string>, requests: number}} record
 * @returns {string[]}
 */
export function relayNotChecked(record) {
  if (!record.requests) return ["no model call reached the endpoint"];
  const counts = new Map();
  for (const end of record.calls.values()) if (end !== "answered" && end !== "other") counts.set(end, (counts.get(end) || 0) + 1);
  if (!counts.size) return [];
  const n = [...counts.values()].reduce((a, b) => a + b, 0);
  const why = ENDINGS.filter(([k]) => counts.has(k)).map(([k, words]) => `${words}: ${counts.get(k)}`).join(", ");
  return [`${n} of ${record.calls.size} model call(s) did not complete (${why})`];
}

// A status the relay counts against the call. A 400 or 404 is not: SkillSpector answers a 400 by
// asking again in another shape (a different body), and records the call failed when that fails too.
function endingOf(status) {
  if (status === 401 || status === 403) return "key-rejected";
  if (status === 429) return "rate-limited";
  if (status === 408) return "timed-out";
  if (status === 409 || status === 425 || status >= 500) return "server-error";
  if (status >= 300 && status < 400) return "redirected";
  return "other";
}

function readBody(stream, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    stream.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        stream.destroy();
        reject(Object.assign(new Error("too large"), { code: "TOO_LARGE" }));
      } else parts.push(c);
    });
    stream.on("end", () => resolve(Buffer.concat(parts)));
    stream.on("error", reject);
  });
}

/**
 * Start the relay. SkillSpector gets `url` as its base URL and `token` as its key.
 * @param {{provider: "anthropic"|"openai", baseUrl?: string, apiKey: string, timeoutMs?: number, ca?: string|Buffer}} o
 *   ca: a certificate to trust in place of the system's, for tests
 */
export async function startRelay({ provider, baseUrl, apiKey, timeoutMs = 300000, ca }) {
  const target = relayTarget(provider, baseUrl);
  if (target.error) throw new Error(target.error);
  const base = target.url;
  const basePath = base.pathname.replace(/\/+$/, "");
  const token = randomBytes(24).toString("hex");
  let record = { calls: new Map(), requests: 0 };

  const presented = (req) => {
    const h = provider === "anthropic" ? req.headers["x-api-key"] : String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(String(h || ""));
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const server = http.createServer(async (req, res) => {
    let gone = false;
    const reply = (status, message, headers = {}) => {
      if (gone || res.destroyed) return;
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify({ error: { type: "relay_error", message } }));
    };
    // Only SkillSpector, which holds the token, and only a path under the base.
    // An encoded dot, slash or backslash is refused too: an endpoint that decodes it could climb out
    // of the base path after the check below. SkillSpector's clients never send one.
    if (!presented(req) || !req.url.startsWith("/") || req.url.startsWith("//") || /%(?:2e|2f|5c)/i.test(req.url)) {
      record.requests++;
      record.calls.set(`refused:${record.requests}`, "refused");
      return reply(403, "refused by the wolfproof-review relay");
    }
    let body;
    try {
      body = await readBody(req, MAX_BODY);
    } catch {
      record.requests++;
      record.calls.set(`large:${record.requests}`, "too-large");
      return reply(413, "the request is too large for the wolfproof-review relay");
    }
    const out = new URL(basePath + req.url, base.origin);
    // The resolved path, after "..", "%2e%2e" and the like: still under the base path, on its host.
    const under = out.pathname === basePath || out.pathname.startsWith(`${basePath}/`);
    if (out.origin !== base.origin || !under) {
      record.requests++;
      record.calls.set(`refused:${record.requests}`, "refused");
      return reply(403, "refused by the wolfproof-review relay");
    }
    const mine = record;
    const call = createHash("sha256").update(`${req.method} ${req.url}\n`).update(body).digest("hex");
    mine.requests++;
    const end = (kind) => mine.calls.set(call, kind);
    end("unreachable");

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (PASS_REQUEST.test(k)) headers[k] = v;
    headers["accept-encoding"] = "identity";
    headers["content-length"] = String(body.length);
    if (provider === "anthropic") headers["x-api-key"] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;

    // https.request never follows a redirect.
    const up = https.request(out, { method: req.method, headers, timeout: timeoutMs, ...(ca ? { ca } : {}) }, async (ures) => {
      let text;
      try {
        text = await readBody(ures, MAX_BODY);
      } catch (err) {
        if (gone) return;
        end(err.code === "TOO_LARGE" ? "too-large" : "unreachable");
        return reply(502, "the endpoint's answer did not arrive whole");
      }
      if (gone) return;
      const status = ures.statusCode || 502;
      const ending = endingOf(status);
      if (ending === "redirected") {
        end("redirected");
        return reply(502, `the endpoint answered ${status}, a redirect, which the wolfproof-review relay does not follow`);
      }
      if (ending === "key-rejected") {
        end("key-rejected");
        // The body can quote part of the key.
        return reply(status, `the endpoint rejected the API key (${status})`);
      }
      const pass = {};
      for (const [k, v] of Object.entries(ures.headers)) if (PASS_RESPONSE.test(k)) pass[k] = v;
      let sent = text;
      if (status >= 200 && status < 300) {
        const said = text.toString("utf8");
        end(answerKind(provider, said));
        // An endpoint that repeats the key in its answer (a gateway's debug echo) would put it in
        // SkillSpector's report, and from there in a comment.
        const scrubbed = scrubKey(said, apiKey);
        if (scrubbed !== said) sent = Buffer.from(scrubbed);
      } else {
        end(ending);
        sent = Buffer.from(redactKey(text.toString("utf8"), apiKey));
      }
      if (gone || res.destroyed || res.headersSent) return;
      res.writeHead(status, pass);
      res.end(sent);
    });
    up.on("timeout", () => up.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })));
    up.on("error", (err) => {
      if (gone) return;
      end(err.code === "ETIMEDOUT" ? "timed-out" : "unreachable");
      reply(502, err.code === "ETIMEDOUT" ? "the endpoint did not answer in time" : "the endpoint could not be reached");
    });
    // SkillSpector gave up waiting (its own timeout): the call ended without an answer.
    res.on("close", () => {
      if (!res.writableFinished) {
        gone = true;
        end("timed-out");
        up.destroy();
      }
    });
    up.end(body);
  });
  server.keepAliveTimeout = 5000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    /** The record since the last take, and a fresh one from now on. */
    take() {
      const r = record;
      record = { calls: new Map(), requests: 0 };
      return r;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
