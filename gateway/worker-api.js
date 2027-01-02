// Bot-API-compatible server for the workers, on a Unix socket. A worker authenticates with its
// own random key (URL "/bot<key>/<method>"); the gateway maps key -> Telegram user id, serves that
// user's queued updates on getUpdates and forwards only authorized calls to Telegram with the
// real token. Anything else: 404 / 403 with a generic body.
import http from "node:http";
import fs from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { authorizeOutbound, isAllowedMethod } from "./policy.js";

const MAX_BODY = 12 * 1024 * 1024; // photos (PnL cards) stay well under this

const sameKey = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

async function readBody(req) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > MAX_BODY) throw new Error("body too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** Parse a Bot API call body (JSON, urlencoded or multipart) into { params, form }. */
async function parseCall(req, body, url) {
  const ct = String(req.headers["content-type"] || "");
  const params = Object.fromEntries(url.searchParams);
  if (!body.length) return { params, form: null };
  if (ct.startsWith("application/json")) return { params: { ...params, ...JSON.parse(body.toString("utf8") || "{}") }, form: null };
  if (ct.startsWith("application/x-www-form-urlencoded")) return { params: { ...params, ...Object.fromEntries(new URLSearchParams(body.toString("utf8"))) }, form: null };
  if (ct.startsWith("multipart/form-data")) {
    const form = await new Request("http://x/", { method: "POST", headers: { "content-type": ct }, body }).formData();
    for (const [k, v] of form) if (typeof v === "string") params[k] = v;
    return { params, form };
  }
  throw new Error("content-type");
}

function send(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(b) });
  res.end(b);
}
const deny = (res, code = 403) => send(res, code, { ok: false, error_code: code, description: code === 404 ? "Not Found" : "Forbidden" });

/**
 * @param o.socketPath  unix socket path
 * @param o.keyOf       (userId) => worker key or null
 * @param o.allowed     (userId) => boolean (still on the allow-list)
 * @param o.queues      createQueues() instance
 * @param o.telegram    { call(method, params, form?) -> json, file(path) -> Response }
 * @param o.botInfo     getMe result (served to workers from cache)
 * @param o.log         (line) => void
 */
export function startWorkerApi(o) {
  const userOfKey = (key) => {
    for (const id of o.ids()) {
      const k = o.keyOf(id);
      if (k && sameKey(k, key)) return id;
    }
    return null;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://gw");
      const m = url.pathname.match(/^\/(file\/)?bot([A-Za-z0-9_-]{16,128})\/(.+)$/);
      if (!m) return deny(res, 404);
      const userId = userOfKey(m[2]);
      if (!userId || !o.allowed(userId)) return deny(res, 404);

      if (m[1]) {
        // file download: path must belong to a file_id this user was given (checked on getFile)
        const fp = m[3];
        if (!o.ownsFilePath(userId, fp)) return deny(res);
        const r = await o.telegram.file(fp);
        res.writeHead(r.status, { "content-type": r.headers.get("content-type") || "application/octet-stream" });
        res.end(Buffer.from(await r.arrayBuffer()));
        return;
      }

      const method = m[3];
      const body = await readBody(req);
      const { params, form } = await parseCall(req, body, url);

      if (method === "getUpdates") {
        const offset = Number(params.offset) || 0;
        const timeout = Math.min(Math.max(Number(params.timeout) || 0, 0), 50) * 1000;
        const items = await o.queues.take(userId, offset, timeout);
        return send(res, 200, { ok: true, result: items });
      }
      if (method === "getMe") return send(res, 200, { ok: true, result: o.botInfo });
      if (!isAllowedMethod(method)) { o.log(`refused method ${method} from ${userId}`); return deny(res); }

      const auth = authorizeOutbound(method, params, userId, {
        ownsCallback: (id) => o.queues.ownsCallback(userId, id),
        ownsFile: (id) => o.queues.ownsFile(userId, id),
        attachments: new Set(form ? [...form].filter(([, v]) => typeof v !== "string").map(([k]) => k) : []),
      });
      if (!auth.ok) { o.log(`refused ${method} from ${userId}: ${auth.reason}`); return deny(res); }
      if (auth.noop) return send(res, 200, { ok: true, result: true });

      let outForm = null;
      if (form) {
        outForm = new FormData();
        for (const [k, v] of form) if (typeof v !== "string") outForm.append(k, v, v.name || "file");
        for (const [k, v] of Object.entries(auth.params)) outForm.append(k, typeof v === "string" ? v : JSON.stringify(v));
      }
      const j = await o.telegram.call(method, outForm ? null : auth.params, outForm);
      if (method === "getFile" && j?.ok && j.result?.file_path) o.rememberFilePath(userId, j.result.file_path);
      if (method === "sendPhoto" && j?.ok) {
        const ph = j.result?.photo;
        if (Array.isArray(ph)) for (const p of ph) o.queues.rememberFile(userId, p.file_id);
      }
      return send(res, 200, j);
    } catch (e) {
      o.log(`worker api error: ${String(e?.message || e).slice(0, 120)}`);
      return deny(res, 400);
    }
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  // workers keep one connection open between long polls (timeout 30 s): never close it first
  server.keepAliveTimeout = 65_000;
  try { fs.unlinkSync(o.socketPath); } catch {}
  return new Promise((resolve) => server.listen(o.socketPath, () => {
    fs.chmodSync(o.socketPath, 0o660);
    resolve(server);
  }));
}
