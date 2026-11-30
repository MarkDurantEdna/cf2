const TTL_SECONDS = 86400; // 24 jam
const MAX_MESSAGES = 50;
const MAX_RAW_EMAIL_BYTES = 1024 * 1024; // Batas baca stream raw email (1 MB) agar lampiran besar tidak membebani CPU/RAM
const MAX_TEXT_CHARS = 65536; // 64 KB per pesan
const MAX_HTML_CHARS = 131072; // 128 KB per pesan
const USERNAME_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, If-None-Match",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  ...CORS_HEADERS,
};

const textEncoder = new TextEncoder();
const latin1Decoder = new TextDecoder("latin1");
const utf8Decoder = new TextDecoder("utf-8");

// Memoisasi ALLOWED_DOMAINS per isolate agar tidak split/trim di setiap request
let cachedDomainsRaw = null;
let cachedDomainsList = [];
let cachedDomainsSet = new Set();

function getDomains(env) {
  const raw = String(env.ALLOWED_DOMAINS || "");
  if (raw !== cachedDomainsRaw) {
    const list = raw
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    cachedDomainsRaw = raw;
    cachedDomainsList = list;
    cachedDomainsSet = new Set(list);
  }
  return { list: cachedDomainsList, set: cachedDomainsSet };
}

function json(data, status = 200, extraHeaders = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: extraHeaders ? { ...JSON_HEADERS, ...extraHeaders } : JSON_HEADERS,
  });
}

function formatExpires(iso) {
  return String(iso || "").replace("T", " ").slice(0, 19);
}

function randomUser(n = 10) {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  let s = "";
  const len = USERNAME_ALPHABET.length;
  for (let i = 0; i < n; i++) s += USERNAME_ALPHABET[bytes[i] % len];
  return s;
}

function validPrefix(p) {
  return typeof p === "string" && /^[a-z0-9][a-z0-9._-]{2,29}$/.test(p);
}

function buildBox(email, nowMs = Date.now()) {
  return {
    email: email.toLowerCase(),
    created_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + TTL_SECONDS * 1000).toISOString(),
    updated_at: nowMs,
    messages: [],
  };
}

async function saveBox(env, box) {
  await env.TEMP_MAIL.put(`inbox:${box.email}`, JSON.stringify(box), {
    expirationTtl: TTL_SECONDS,
  });
}

async function createBox(env, email) {
  const box = buildBox(email);
  await saveBox(env, box);
  return box;
}

async function getBox(env, email) {
  return await env.TEMP_MAIL.get(`inbox:${email.toLowerCase()}`, "json");
}

function computeEtag(box) {
  const count = box.messages ? box.messages.length : 0;
  const lastId = count > 0 ? box.messages[count - 1].id : "";
  return `"${box.updated_at || box.expires_at || ""}-${count}-${lastId}"`;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeWithCharset(bytes, charset = "utf-8") {
  const cs = (charset || "utf-8").toLowerCase().trim();
  if (cs === "utf-8" || cs === "utf8") return utf8Decoder.decode(bytes);
  try {
    return new TextDecoder(cs).decode(bytes);
  } catch (_) {
    return utf8Decoder.decode(bytes);
  }
}

function stringToBytes(str) {
  const len = str.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code > 255) return textEncoder.encode(str);
    bytes[i] = code;
  }
  return bytes;
}

function decodeQuotedPrintable(str, charset = "utf-8") {
  const unfolded = str.replace(/=\r?\n/g, "");
  const out = new Uint8Array(unfolded.length);
  let j = 0;
  for (let i = 0; i < unfolded.length; i++) {
    const ch = unfolded.charCodeAt(i);
    if (ch === 61 && i + 2 < unfolded.length) {
      const h1 = unfolded[i + 1];
      const h2 = unfolded[i + 2];
      const v1 = parseInt(h1, 16);
      const v2 = parseInt(h2, 16);
      if (!Number.isNaN(v1) && !Number.isNaN(v2) && /[0-9A-Fa-f]/.test(h1) && /[0-9A-Fa-f]/.test(h2)) {
        out[j++] = (v1 << 4) | v2;
        i += 2;
        continue;
      }
    }
    if (ch > 255) {
      const encoded = textEncoder.encode(unfolded.slice(i));
      const combined = new Uint8Array(j + encoded.length);
      combined.set(out.subarray(0, j));
      combined.set(encoded, j);
      return decodeWithCharset(combined, charset);
    }
    out[j++] = ch;
  }
  return decodeWithCharset(out.subarray(0, j), charset);
}

function decodeBase64(str, charset = "utf-8") {
  try {
    const cleaned = str.replace(/\s+/g, "");
    const bin = atob(cleaned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return decodeWithCharset(bytes, charset);
  } catch (_) {
    return str;
  }
}

function decodeTransferEncoding(body, encoding, charset) {
  const enc = (encoding || "").toLowerCase().trim();
  if (enc === "base64") return decodeBase64(body, charset);
  if (enc === "quoted-printable") return decodeQuotedPrintable(body, charset);
  return decodeWithCharset(stringToBytes(body), charset);
}

function decodeRfc2047(value) {
  if (!value || !value.includes("=?")) return value || "";
  return value.replace(/=\?([^?]+)\?([BQbq])\?([^?]*)\?=/g, (_, charset, enc, text) => {
    try {
      if (enc.toUpperCase() === "B") return decodeBase64(text, charset);
      return decodeQuotedPrintable(text.replace(/_/g, " "), charset);
    } catch (_) {
      return text;
    }
  });
}

function parseHeaders(rawHead) {
  const unfolded = rawHead.replace(/\r?\n[ \t]+/g, " ");
  const headers = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!headers[key]) headers[key] = val;
  }
  return headers;
}

function htmlToPlainText(html) {
  if (!html) return "";
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function compactHtml(html) {
  if (!html) return "";
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .trim();
}

function splitHeaderBody(chunk) {
  const crlf = chunk.indexOf("\r\n\r\n");
  const lf = chunk.indexOf("\n\n");
  if (crlf >= 0 && (lf < 0 || crlf < lf)) {
    return { head: chunk.slice(0, crlf), body: chunk.slice(crlf + 4) };
  }
  if (lf >= 0) {
    return { head: chunk.slice(0, lf), body: chunk.slice(lf + 2) };
  }
  return { head: "", body: chunk };
}

function extractMimeParts(rawPart, state, depth = 0) {
  if (depth > 5 || (state.text && state.html)) return;
  const { head, body } = splitHeaderBody(rawPart);
  const headers = head ? parseHeaders(head) : {};
  const contentType = (headers["content-type"] || "text/plain").toLowerCase();
  const disposition = (headers["content-disposition"] || "").toLowerCase();
  const encoding = headers["content-transfer-encoding"] || "";

  // Lewati lampiran biner / file agar hemat CPU dan memori
  if (disposition.startsWith("attachment")) return;

  const boundaryMatch = (headers["content-type"] || "").match(/boundary=(?:"([^"]+)"|([^\s;]+))/i);
  if (contentType.includes("multipart/") && boundaryMatch) {
    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const sepRegex = new RegExp(`\\r?\\n--${escapeRegex(boundary)}(?:--)?[ \\t]*(?:\\r?\\n|$)`);
    const parts = ("\n" + body).split(sepRegex);
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      if (!part || part === "--") continue;
      extractMimeParts(part, state, depth + 1);
      if (state.text && state.html) break;
    }
    return;
  }

  const charsetMatch = (headers["content-type"] || "").match(/charset=(?:"([^"]+)"|([^\s;]+))/i);
  const charset = charsetMatch ? (charsetMatch[1] || charsetMatch[2]) : "utf-8";

  if (contentType.includes("text/html")) {
    if (!state.html) {
      state.html = decodeTransferEncoding(body, encoding, charset).trim();
    }
  } else if (contentType.includes("text/plain") || !contentType.includes("/")) {
    if (!state.text) {
      state.text = decodeTransferEncoding(body, encoding, charset).trim();
    }
  }
}

// Parse email mentah (MIME) jadi isi bersih — mendukung nested multipart,
// base64, quoted-printable UTF-8, dan skip lampiran agar cepat.
function parseRawEmail(raw) {
  if (!raw) return { text: "", html: "" };
  const state = { text: "", html: "" };
  extractMimeParts(raw, state, 0);

  let text = state.text;
  let html = compactHtml(state.html);
  if (!text && html) text = htmlToPlainText(html);

  if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS) + "...";
  if (html.length > MAX_HTML_CHARS) html = html.slice(0, MAX_HTML_CHARS);

  return { text: text.trim(), html: html.trim() };
}

async function readRawEmailStream(stream, maxBytes = MAX_RAW_EMAIL_BYTES) {
  if (!stream) return "";
  if (typeof stream === "string") return stream.slice(0, maxBytes);
  if (typeof stream.getReader !== "function") {
    const buf = await new Response(stream).arrayBuffer();
    const view = buf.byteLength > maxBytes ? new Uint8Array(buf, 0, maxBytes) : new Uint8Array(buf);
    return latin1Decoder.decode(view);
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remain = maxBytes - total;
      const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return latin1Decoder.decode(merged);
}

export default {
  // --- Email masuk dari Cloudflare Email Routing ---
  async email(message, env, ctx) {
    const to = String(message.to || "").toLowerCase().trim();
    if (!to) return;

    const { set: domainSet } = getDomains(env);
    const toDomain = to.split("@")[1];
    if (domainSet.size && !domainSet.has(toDomain)) return;

    const from = message.from || "";
    const subject = decodeRfc2047(message.headers?.get("subject") || "") || "(tanpa subjek)";
    const nowMs = Date.now();
    const date = new Date(nowMs).toISOString();

    // Baca KV box dan stream email secara paralel untuk menghemat waktu
    const [existingBox, raw] = await Promise.all([
      getBox(env, to),
      readRawEmailStream(message.raw).catch(() => ""),
    ]);

    const parsed = parseRawEmail(raw);
    const box = existingBox || buildBox(to, nowMs);
    if (!Array.isArray(box.messages)) box.messages = [];

    const uid = typeof crypto?.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);

    box.messages.push({
      id: `${nowMs}-${uid}`,
      from,
      subject,
      date,
      text: parsed.text || "(isi kosong)",
      html: parsed.html || "",
    });
    if (box.messages.length > MAX_MESSAGES) {
      box.messages = box.messages.slice(-MAX_MESSAGES);
    }
    box.updated_at = nowMs;
    box.expires_at = new Date(nowMs + TTL_SECONDS * 1000).toISOString();

    // Hanya 1 kali KV put (sebelumnya 2 kali saat inbox baru dibuat)
    await saveBox(env, box);
  },

  // --- API ---
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health") {
      return json({ success: true, service: "temp-mail-worker", ok: true });
    }

    if (!path.startsWith("/api/")) {
      return json({ success: false, error: "Not found. Gunakan GET /api/messages?email=xxx" }, 404);
    }

    // Auth untuk semua /api/* — token HANYA dari secret, bukan dari kode.
    const auth = request.headers.get("Authorization") || "";
    if (env.API_KEY && auth !== `Bearer ${env.API_KEY}`) {
      return json(
        { success: false, error: "Unauthorized. Gunakan header: Authorization: Bearer YOUR_API_KEY" },
        401
      );
    }

    const { list, set: domainSet } = getDomains(env);
    const pickDomain = () => list[Math.floor(Math.random() * list.length)];

    // 0. GET /api/domains
    if (path === "/api/domains" && request.method === "GET") {
      return json({ success: true, domains: list });
    }

    // 1. POST /api/create-random
    if (path === "/api/create-random" && request.method === "POST") {
      if (!list.length) return json({ success: false, error: "ALLOWED_DOMAINS belum diisi." }, 500);
      const domain = pickDomain();
      const email = `${randomUser(10)}@${domain}`;
      const box = await createBox(env, email);
      return json({ success: true, email: box.email, expires_date: formatExpires(box.expires_at), domain });
    }

    // 1b. POST /api/create-batch (produktif: buat banyak email sekaligus dalam 1 request)
    if (path === "/api/create-batch" && request.method === "POST") {
      if (!list.length) return json({ success: false, error: "ALLOWED_DOMAINS belum diisi." }, 500);
      let body = {};
      try { body = await request.json(); } catch (_) { body = {}; }
      const rawCount = Number(body.count ?? url.searchParams.get("count") ?? 5);
      const count = Math.min(Math.max(Number.isFinite(rawCount) ? Math.floor(rawCount) : 5, 1), 25);
      const preferredDomain = String(body.domain || "").toLowerCase().trim();
      if (preferredDomain && !domainSet.has(preferredDomain)) {
        return json({ success: false, error: `Domain tidak diizinkan. Gunakan salah satu: ${list.join(", ")}` }, 400);
      }
      const boxes = await Promise.all(
        Array.from({ length: count }, () => {
          const domain = preferredDomain || pickDomain();
          return createBox(env, `${randomUser(10)}@${domain}`).then((box) => ({
            email: box.email,
            expires_date: formatExpires(box.expires_at),
            domain,
          }));
        })
      );
      return json({ success: true, count: boxes.length, emails: boxes });
    }

    // 2. POST /api/create-custom
    if (path === "/api/create-custom" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) { body = {}; }
      const prefix = String(body.prefix || "").toLowerCase().trim();
      const domain = String(body.domain || "").toLowerCase().trim();
      if (!validPrefix(prefix)) {
        return json({ success: false, error: "Prefix tidak valid. Gunakan 3-30 karakter huruf kecil / angka, boleh . _ - (contoh: namaemailnya)." }, 400);
      }
      if (!domainSet.has(domain)) {
        return json({ success: false, error: `Domain tidak diizinkan. Gunakan salah satu: ${list.join(", ")}` }, 400);
      }
      const email = `${prefix}@${domain}`;
      const box = await createBox(env, email);
      return json({ success: true, email: box.email, expires_date: formatExpires(box.expires_at), domain });
    }

    // 3. POST /api/create-custom-random
    if (path === "/api/create-custom-random" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) { body = {}; }
      const prefix = String(body.prefix || "").toLowerCase().trim();
      if (!validPrefix(prefix)) {
        return json({ success: false, error: "Prefix tidak valid. Gunakan 3-30 karakter huruf kecil / angka, boleh . _ - (contoh: emailmu)." }, 400);
      }
      if (!list.length) return json({ success: false, error: "ALLOWED_DOMAINS belum diisi." }, 500);
      const domain = pickDomain();
      const email = `${prefix}@${domain}`;
      const box = await createBox(env, email);
      return json({ success: true, email: box.email, expires_date: formatExpires(box.expires_at), domain });
    }

    // 4. GET /api/messages?email=...
    if (path === "/api/messages" && request.method === "GET") {
      const email = String(url.searchParams.get("email") || "").toLowerCase().trim();
      if (!email || !email.includes("@")) {
        return json({ success: false, error: "Parameter email wajib diisi. Contoh: ?email=xxx@breaksystem.web.id" }, 400);
      }
      const box = await getBox(env, email);
      if (!box) {
        const exp = new Date(Date.now() + TTL_SECONDS * 1000);
        return json({ success: true, email, expires_date: formatExpires(exp.toISOString()), messages: [], total_messages: 0 });
      }

      // ETag / 304 Not Modified agar polling berulang super cepat & hemat bandwidth
      const etag = computeEtag(box);
      const ifNoneMatch = request.headers.get("If-None-Match");
      if (ifNoneMatch && ifNoneMatch === etag) {
        return new Response(null, {
          status: 304,
          headers: { ...CORS_HEADERS, ETag: etag },
        });
      }

      let messages = Array.isArray(box.messages) ? box.messages : [];
      const since = url.searchParams.get("since");
      if (since) {
        const sinceMs = /^\d+$/.test(since) ? Number(since) : Date.parse(since);
        if (Number.isFinite(sinceMs)) {
          messages = messages.filter((m) => Date.parse(m.date) > sinceMs);
        }
      }
      const limitParam = Number(url.searchParams.get("limit"));
      if (Number.isFinite(limitParam) && limitParam > 0) {
        messages = messages.slice(-Math.floor(limitParam));
      }
      if (url.searchParams.get("no_html") === "1") {
        messages = messages.map(({ html: _html, ...rest }) => rest);
      }

      return json(
        {
          success: true,
          email: box.email,
          expires_date: formatExpires(box.expires_at),
          messages,
          total_messages: messages.length,
        },
        200,
        { ETag: etag, "Cache-Control": "no-cache" }
      );
    }

    // 5. DELETE /api/delete-email?email=...
    if (path === "/api/delete-email" && request.method === "DELETE") {
      const email = String(url.searchParams.get("email") || "").toLowerCase().trim();
      if (!email || !email.includes("@")) {
        return json({ success: false, error: "Parameter email wajib diisi. Contoh: ?email=xxx@breaksystem.web.id" }, 400);
      }
      await env.TEMP_MAIL.delete(`inbox:${email}`);
      return json({ success: true, email, message: "Email berhasil dihapus" });
    }

    // 6. DELETE /api/delete-message?email=...&id=...
    if (path === "/api/delete-message" && request.method === "DELETE") {
      const email = String(url.searchParams.get("email") || "").toLowerCase().trim();
      const id = String(url.searchParams.get("id") || "").trim();
      if (!email || !email.includes("@") || !id) {
        return json({ success: false, error: "Parameter email dan id wajib diisi." }, 400);
      }
      const box = await getBox(env, email);
      if (!box || !Array.isArray(box.messages)) {
        return json({ success: false, error: "Inbox atau pesan tidak ditemukan" }, 404);
      }
      const before = box.messages.length;
      box.messages = box.messages.filter((m) => m.id !== id);
      if (box.messages.length === before) {
        return json({ success: false, error: "Pesan tidak ditemukan" }, 404);
      }
      box.updated_at = Date.now();
      await saveBox(env, box);
      return json({ success: true, email: box.email, deleted_id: id, total_messages: box.messages.length });
    }

    return json({ success: false, error: `Endpoint tidak dikenal: ${request.method} ${path}` }, 404);
  },
};

