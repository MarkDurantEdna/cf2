const TTL_SECONDS = 86400;
const MAX_MESSAGES = 50;
const MAX_RAW_EMAIL_BYTES = 256 * 1024;
const MAX_TEXT_CHARS = 24576;
const MAX_HTML_CHARS = 65536;
const REV_TS_BASE = 9999999999999;
const USERNAME_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, If-None-Match",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Max-Age": "86400",
};
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS };
const PREFIX_RE = /^[a-z0-9][a-z0-9._-]{2,29}$/;
const BOUNDARY_RE = /boundary=(?:"([^"]+)"|([^;\s]+))/i;
const CHARSET_RE = /charset=(?:"([^"]+)"|([^;\s]+))/i;
const EMAIL_ADDR_RE = /<([^>\s]+@[^>\s]+)>/;
const HEADER_LINE_RE = /^[A-Za-z0-9][A-Za-z0-9-]*:/;
const HEX = new Uint8Array(128);
for (let i = 0; i < 10; i++) HEX[48 + i] = i + 1;
for (let i = 0; i < 6; i++) { HEX[65 + i] = 11 + i; HEX[97 + i] = 11 + i; }
const textEncoder = new TextEncoder();
const latin1 = new TextDecoder("latin1");
const utf8 = new TextDecoder("utf-8");
const decoderCache = new Map([["utf-8", utf8], ["utf8", utf8], ["latin1", latin1], ["iso-8859-1", latin1]]);
let domainsRaw = null, domains = [], domainSet = new Set();

function getDomains(env) {
  const raw = String(env.ALLOWED_DOMAINS || "");
  if (raw !== domainsRaw) {
    domains = raw.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
    domainsRaw = raw; domainSet = new Set(domains);
  }
  return { list: domains, set: domainSet };
}
function json(data, status = 200, extra = null) {
  return new Response(JSON.stringify(data), { status, headers: extra ? { ...JSON_HEADERS, ...extra } : JSON_HEADERS });
}
function formatExpires(iso) { return String(iso || "").replace("T", " ").slice(0, 19); }
function randomUser(n = 10) {
  const b = new Uint8Array(n); crypto.getRandomValues(b); let s = "";
  for (let i = 0; i < n; i++) s += USERNAME_ALPHABET[b[i] % 36];
  return s;
}
function validPrefix(p) { return typeof p === "string" && PREFIX_RE.test(p); }
function extractAddr(raw) {
  const s = String(raw || "").trim(), m = s.match(EMAIL_ADDR_RE);
  return (m ? m[1] : s).toLowerCase().trim();
}
function buildBox(email, now = Date.now()) {
  return { email: email.toLowerCase(), created_at: new Date(now).toISOString(), expires_at: new Date(now + TTL_SECONDS * 1000).toISOString() };
}
function saveBox(env, box) { return env.TEMP_MAIL.put(`box:${box.email}`, JSON.stringify(box), { expirationTtl: TTL_SECONDS }); }
async function createBox(env, email) { const box = buildBox(email); await saveBox(env, box); return box; }
function decoderFor(charset) {
  const cs = (charset || "utf-8").replace(/^["']|["']$/g, "").toLowerCase(); let d = decoderCache.get(cs);
  if (!d) { try { d = new TextDecoder(cs); } catch (_) { d = utf8; } decoderCache.set(cs, d); }
  return d;
}
function decodeBytes(bytes, charset) { return decoderFor(charset).decode(bytes); }
function stringToBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c > 255) return textEncoder.encode(s); out[i] = c; }
  return out;
}
function decodeQP(s, charset = "utf-8") {
  const u = s.replace(/=\r?\n/g, ""), out = new Uint8Array(u.length); let j = 0;
  for (let i = 0; i < u.length; i++) {
    const c = u.charCodeAt(i);
    if (c === 61 && i + 2 < u.length) {
      const a = u.charCodeAt(i + 1), b = u.charCodeAt(i + 2), ha = a < 128 ? HEX[a] : 0, hb = b < 128 ? HEX[b] : 0;
      if (ha && hb) { out[j++] = ((ha - 1) << 4) | (hb - 1); i += 2; continue; }
    }
    if (c > 255) return decodeBytes(textEncoder.encode(u), charset);
    out[j++] = c;
  }
  return decodeBytes(out.subarray(0, j), charset);
}
function decodeB64(s, charset = "utf-8") {
  try { const bin = atob(s.replace(/\s+/g, "")), out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return decodeBytes(out, charset); }
  catch (_) { return s; }
}
function decodeBody(body, encoding, charset) {
  const e = (encoding || "").toLowerCase();
  if (e === "base64") return decodeB64(body, charset);
  if (e === "quoted-printable") return decodeQP(body, charset);
  return decodeBytes(stringToBytes(body), charset);
}
function decodeRfc2047(v) {
  if (!v) return "";
  if (v.indexOf("=?") < 0) return String(v).trim();
  return String(v).replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?]+)\?([BQbq])\?([^?]*)\?=/g, (_, cs, enc, t) => {
    try { return enc === "B" || enc === "b" ? decodeB64(t, cs) : decodeQP(t.replace(/_/g, " "), cs); } catch (_) { return t; }
  }).trim();
}
function parseHeaders(raw) {
  const h = {}, lines = raw.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (!HEADER_LINE_RE.test(line)) break;
    const p = line.indexOf(":"), k = line.slice(0, p).toLowerCase();
    if (!h[k]) h[k] = line.slice(p + 1).trim();
  }
  return h;
}
function stripBlocks(html, tags) {
  const re = new RegExp(`<(${tags.join("|")})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, "gi");
  let out = "", last = 0, m;
  while ((m = re.exec(html))) { out += html.slice(last, m.index) + " "; last = m.index + m[0].length; }
  return out + html.slice(last);
}
function htmlToText(html) {
  return stripBlocks(html, ["style", "script", "head"]).replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>|<\/?(?:p|div|li|tr|h[1-6])\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
}
function isHeaderBlock(head) {
  if (!head) return false;
  const trimmed = head.trimStart();
  if (!trimmed || trimmed[0] === "<" || trimmed.startsWith("--")) return false;
  const lines = head.split(/\r?\n/);
  let hasField = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (HEADER_LINE_RE.test(line)) { hasField = true; continue; }
    if (hasField && (line[0] === " " || line[0] === "\t")) continue;
    return false;
  }
  return hasField;
}
function splitHeadBody(s) {
  const crlf = s.indexOf("\r\n\r\n"), lf = s.indexOf("\n\n");
  let idx = -1, sepLen = 0;
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) { idx = crlf; sepLen = 4; }
  else if (lf >= 0) { idx = lf; sepLen = 2; }
  if (idx >= 0) {
    const head = s.slice(0, idx);
    if (isHeaderBlock(head)) return [head, s.slice(idx + sepLen)];
  }
  return ["", s];
}
function extract(part, state, depth = 0) {
  if (depth > 6 || (state.text && state.html)) return;
  const [head, body] = splitHeadBody(part), h = head ? parseHeaders(head) : {};
  const typeRaw = h["content-type"] || "text/plain", type = typeRaw.toLowerCase();
  if ((h["content-disposition"] || "").toLowerCase().startsWith("attachment")) return;
  const bm = typeRaw.match(BOUNDARY_RE);
  if (type.includes("multipart/") && bm) {
    const needle = "\n--" + (bm[1] || bm[2]), src = "\n" + body; let from = 0;
    while (from < src.length && !(state.text && state.html)) {
      const at = src.indexOf(needle, from); if (at < 0) break;
      let start = at + needle.length;
      if (src.startsWith("--", start)) break;
      while (src[start] === " " || src[start] === "\t") start++;
      if (src.startsWith("\r\n", start)) start += 2; else if (src[start] === "\n") start++;
      const next = src.indexOf(needle, start);
      const slice = src.slice(start, next < 0 ? src.length : next);
      if (slice) extract(slice, state, depth + 1);
      from = next < 0 ? src.length : next;
    }
    return;
  }
  const cm = typeRaw.match(CHARSET_RE), cs = cm ? cm[1] || cm[2] : "utf-8";
  const decoded = decodeBody(body, h["content-transfer-encoding"], cs).trim();
  if (!decoded) return;
  const isHtml = type.includes("text/html") || (!type.includes("text/plain") && /^\s*(?:<!doctype\s+html|<html\b|<body\b|<table\b|<div\b)/i.test(decoded));
  if (!state.html && isHtml) state.html = decoded;
  else if (!state.text && (type.includes("text/plain") || !type.includes("/") || !isHtml)) state.text = decoded;
}
function parseRawEmail(raw) {
  if (!raw) return { text: "", html: "" };
  const state = { text: "", html: "" }; extract(raw, state);
  let html = state.html ? state.html.replace(/<!--[\s\S]*?-->/g, "").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "").trim() : "";
  let text = state.text || (html ? htmlToText(html) : "");
  if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS);
  if (html.length > MAX_HTML_CHARS) html = html.slice(0, MAX_HTML_CHARS);
  return { text, html };
}
async function readRaw(stream, max = MAX_RAW_EMAIL_BYTES) {
  if (!stream) return "";
  if (typeof stream === "string") return stream.length > max ? stream.slice(0, max) : stream;
  if (typeof stream.getReader !== "function") stream = new Response(stream).body;
  const reader = stream.getReader(), chunks = []; let total = 0;
  try {
    while (total < max) {
      const { done, value } = await reader.read(); if (done || !value) break;
      const n = Math.min(value.byteLength, max - total);
      chunks.push(n === value.byteLength ? value : value.subarray(0, n)); total += n;
      if (total >= max) { reader.cancel().catch(() => {}); break; }
    }
  } finally { try { reader.releaseLock(); } catch (_) {} }
  if (chunks.length === 1) return latin1.decode(chunks[0]);
  const out = new Uint8Array(total); let o = 0; for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return latin1.decode(out);
}
function projectMessages(messages, url) {
  let out = messages, since = url.searchParams.get("since");
  if (since) { const ms = /^\d+$/.test(since) ? +since : Date.parse(since); if (Number.isFinite(ms)) out = out.filter((m) => Date.parse(m.date) > ms); }
  const limit = +url.searchParams.get("limit"); if (limit > 0) out = out.slice(-Math.floor(limit));
  if (url.searchParams.get("no_html") === "1") out = out.map(({ html, ...rest }) => rest);
  return out;
}
async function routeRest(request, env, url, path, list, set, pick) {
  if (path === "/api/create-custom" && request.method === "POST") {
    let body = {}; try { body = await request.json(); } catch (_) {}
    const prefix = String(body.prefix || "").toLowerCase().trim(), domain = String(body.domain || "").toLowerCase().trim();
    if (!validPrefix(prefix)) return json({ success: false, error: "Prefix tidak valid. Gunakan 3-30 karakter huruf kecil / angka, boleh . _ - (contoh: namaemailnya)." }, 400);
    if (!set.has(domain)) return json({ success: false, error: `Domain tidak diizinkan. Gunakan salah satu: ${list.join(", ")}` }, 400);
    const box = await createBox(env, `${prefix}@${domain}`);
    return json({ success: true, email: box.email, expires_date: formatExpires(box.expires_at), domain });
  }
  if (path === "/api/create-custom-random" && request.method === "POST") {
    let body = {}; try { body = await request.json(); } catch (_) {}
    const prefix = String(body.prefix || "").toLowerCase().trim();
    if (!validPrefix(prefix)) return json({ success: false, error: "Prefix tidak valid. Gunakan 3-30 karakter huruf kecil / angka, boleh . _ - (contoh: emailmu)." }, 400);
    if (!list.length) return json({ success: false, error: "ALLOWED_DOMAINS belum diisi." }, 500);
    const domain = pick(), box = await createBox(env, `${prefix}@${domain}`);
    return json({ success: true, email: box.email, expires_date: formatExpires(box.expires_at), domain });
  }
  if (path === "/api/messages" && request.method === "GET") {
    const email = String(url.searchParams.get("email") || "").toLowerCase().trim();
    if (!email.includes("@")) return json({ success: false, error: "Parameter email wajib diisi. Contoh: ?email=xxx@breaksystem.web.id" }, 400);
    const box = await getBox(env, email);
    if (!box) return json({ success: true, email, expires_date: formatExpires(new Date(Date.now() + TTL_SECONDS * 1000).toISOString()), messages: [], total_messages: 0 });
    const etag = etagOf(box);
    if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers: { ...CORS_HEADERS, ETag: etag } });
    const messages = projectMessages(Array.isArray(box.messages) ? box.messages : [], url);
    return json({ success: true, email: box.email, expires_date: formatExpires(box.expires_at), messages, total_messages: messages.length }, 200, { ETag: etag, "Cache-Control": "no-cache" });
  }
  if (path === "/api/delete-email" && request.method === "DELETE") {
    const email = String(url.searchParams.get("email") || "").toLowerCase().trim();
    if (!email.includes("@")) return json({ success: false, error: "Parameter email wajib diisi. Contoh: ?email=xxx@breaksystem.web.id" }, 400);
    await env.TEMP_MAIL.delete(`inbox:${email}`);
    return json({ success: true, email, message: "Email berhasil dihapus" });
  }
  if (path === "/api/delete-message" && request.method === "DELETE") {
    const email = String(url.searchParams.get("email") || "").toLowerCase().trim(), id = String(url.searchParams.get("id") || "").trim();
    if (!email.includes("@") || !id) return json({ success: false, error: "Parameter email dan id wajib diisi." }, 400);
    const box = await getBox(env, email);
    if (!box || !Array.isArray(box.messages)) return json({ success: false, error: "Inbox atau pesan tidak ditemukan" }, 404);
    const i = box.messages.findIndex((m) => m.id === id);
    if (i < 0) return json({ success: false, error: "Pesan tidak ditemukan" }, 404);
    box.messages.splice(i, 1); box.updated_at = Date.now(); await saveBox(env, box);
    return json({ success: true, email: box.email, deleted_id: id, total_messages: box.messages.length });
  }
  return json({ success: false, error: `Endpoint tidak dikenal: ${request.method} ${path}` }, 404);
}
export default {
  async email(message, env) {
    const to = String(message.to || "").toLowerCase().trim(); if (!to) return;
    const { set } = getDomains(env), domain = to.slice(to.lastIndexOf("@") + 1);
    if (set.size && !set.has(domain)) return;
    const now = Date.now();
    const [box0, raw] = await Promise.all([getBox(env, to), readRaw(message.raw).catch(() => "")]);
    const parsed = parseRawEmail(raw), box = box0 || buildBox(to, now);
    if (!Array.isArray(box.messages)) box.messages = [];
    box.messages.push({
      id: `${now}-${crypto.randomUUID().slice(0, 8)}`, from: message.from || "",
      subject: decodeRfc2047(message.headers?.get("subject") || "") || "(tanpa subjek)",
      date: new Date(now).toISOString(), text: parsed.text || "(isi kosong)", html: parsed.html || "",
    });
    if (box.messages.length > MAX_MESSAGES) box.messages.splice(0, box.messages.length - MAX_MESSAGES);
    box.updated_at = now; box.expires_at = new Date(now + TTL_SECONDS * 1000).toISOString();
    await saveBox(env, box);
  },
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    const url = new URL(request.url), path = url.pathname;
    if (path === "/health") return json({ success: true, service: "temp-mail-worker", ok: true });
    if (!path.startsWith("/api/")) return json({ success: false, error: "Not found. Gunakan GET /api/messages?email=xxx" }, 404);
    if (env.API_KEY && (request.headers.get("Authorization") || "") !== `Bearer ${env.API_KEY}`) {
      return json({ success: false, error: "Unauthorized. Gunakan header: Authorization: Bearer YOUR_API_KEY" }, 401);
    }
    const { list, set } = getDomains(env), pick = () => list[(Math.random() * list.length) | 0];
    if (path === "/api/domains" && request.method === "GET") return json({ success: true, domains: list });
    if (path === "/api/create-random" && request.method === "POST") {
      if (!list.length) return json({ success: false, error: "ALLOWED_DOMAINS belum diisi." }, 500);
      const domain = pick(), box = await createBox(env, `${randomUser()}@${domain}`);
      return json({ success: true, email: box.email, expires_date: formatExpires(box.expires_at), domain });
    }
    if (path === "/api/create-batch" && request.method === "POST") {
      if (!list.length) return json({ success: false, error: "ALLOWED_DOMAINS belum diisi." }, 500);
      let body = {}; try { body = await request.json(); } catch (_) {}
      const count = Math.min(25, Math.max(1, (Number(body.count ?? url.searchParams.get("count")) || 5) | 0));
      const preferred = String(body.domain || "").toLowerCase().trim();
      if (preferred && !set.has(preferred)) return json({ success: false, error: `Domain tidak diizinkan. Gunakan salah satu: ${list.join(", ")}` }, 400);
      const emails = await Promise.all(Array.from({ length: count }, async () => {
        const domain = preferred || pick(), box = await createBox(env, `${randomUser()}@${domain}`);
        return { email: box.email, expires_date: formatExpires(box.expires_at), domain };
      }));
      return json({ success: true, count: emails.length, emails });
    }
    return routeRest(request, env, url, path, list, set, pick);
  },
};
