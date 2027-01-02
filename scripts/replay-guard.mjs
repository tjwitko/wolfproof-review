// Loaded before a reviewer's scripts by replay.mjs (node --import). It puts a `fetch` in place that reaches
// only the addresses named in REPLAY_ALLOW, and writes one line per request to REPLAY_REQUESTS: where it went,
// and for an answer from the model's API the model and the token counts in it. Never a header or a text.
//
// It covers `fetch`, which is all a release uses to reach a network in `run`. It is no cage for code that is
// written to get out.

import { appendFileSync } from "node:fs";

const { REPLAY_ALLOW, REPLAY_PROVIDER, REPLAY_REQUESTS, REPLAY_PARENT } = process.env;
const allowed = new Set((REPLAY_ALLOW || "").split(" ").filter(Boolean));
const real = globalThis.fetch;
const note = (entry) => {
  if (REPLAY_REQUESTS) appendFileSync(REPLAY_REQUESTS, JSON.stringify(entry) + "\n");
};

async function guarded(input, init) {
  const { origin } = new URL(input instanceof Request ? input.url : String(input));
  if (!allowed.has(origin)) {
    note({ refused: origin });
    throw new Error(`replay: a request to ${origin} was refused`);
  }
  const options = { ...init, redirect: "error" };
  if (origin !== REPLAY_PROVIDER) return real(input, options);
  // With replay.mjs gone nobody is left to stop the run or to keep its comments, so it spends nothing more.
  if (REPLAY_PARENT && Number(REPLAY_PARENT) !== process.ppid) throw new Error("replay: replay.mjs has ended");
  note({ sent: true });
  const res = await real(input, options);
  let body = null;
  try {
    body = JSON.parse(await res.clone().text());
  } catch {
    /* not JSON: an answer without token counts */
  }
  note({ answered: res.status, model: typeof body?.model === "string" ? body.model : null, usage: body?.usage ?? null });
  return res;
}

Object.defineProperty(globalThis, "fetch", { value: guarded, writable: false, configurable: false });
