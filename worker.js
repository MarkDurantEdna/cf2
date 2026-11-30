const TTL_SECONDS = 86400; // 24 jam

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    },
  });
}

function formatExpires(iso) {
  return String(iso || "").replace("T", " ").slice(0, 19);
}

function allowedDomains(env) {
  return String(env.ALLOWED_DOMAINS || "")
    .split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
}

function randomUser(n = 10) {
  const c = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < n; i++) s += c[Math.floor(Math.random() * c.length)];
  return s;
}

function validPrefix(p) {
  return typeof p === "string" && /^[a-z0-9][a-z0-9._-]{2,29}$/.test(p.toLowerCase());
}

async function createBox(env, email) {
  const now = new Date();
  const exp = new Date(Date.now() + TTL_SECONDS * 1000);
  const box = {
    email: email.toLowerCase(),
    created_at: now.toISOString(),
    expires_at: exp.toISOString(),
    messages: [],
  };
  await env.TEMP_MAIL.put(`inbox:${box.email}`, JSON.stringify(box), {
    expirationTtl: TTL_SECONDS,
  });
  return box;
}

async function getBox(env, email) {
  return await env.TEMP_MAIL.get(`inbox:${email.toLowerCase()}`, "json");
}

// Parse email mentah (MIME) jadi isi bersih.
// Masalah yang ditemukan 1 Des 2026: email dari Gmail disimpan
// mentah apa adanya, jadi isinya penuh header Received:/ARC/DKIM
// dan boundary multipart, bukan cuma "test email".
// Fungsi ini: ambil body setelah header, lalu kalau multipart,
// ambil bagian text/plain dan text/html-nya saja.
function parseRawEmail(raw) {
  if (!raw) return { text: "", html: "" };
  // Normalisasi line ending
  const norm = raw.replace(/\r\n/g, "\n");
  // Pisah header dan body di baris kosong pertama
  const sep = norm.indexOf("\n\n");
  let body = sep >= 0 ? norm.slice(sep + 2) : norm;
  const head = sep >= 0 ? norm.slice(0, sep) : "";
  const boundaryMatch = head.match(/boundary="?([^"\s;]+)"?/i);
  let text = "", html = "";
  if (boundaryMatch) {
    const b = boundaryMatch[1];
    const parts = body.split(`--${b}`);
    for (const part of parts) {
      const pSep = part.indexOf("\n\n");
      if (pSep < 0) continue;
      const pHead = part.slice(0, pSep).toLowerCase();
      const pBody = part.slice(pSep + 2).replace(/\n--$/, "").trim();
      if (pHead.includes("text/html") && !html) html = pBody;
      else if (pHead.includes("text/plain") && !text) text = pBody;
    }
    if (!text && html) text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!html && text) html = "";
  } else {
    text = body.trim();
  }
  // Bersihkan quoted-printable sederhana (=XX dan = di ujung baris)
  const clean = (s) => s.replace(/=\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => {
    try { return decodeURIComponent("%" + h); } catch (_) { return ""; }
  });
  return { text: clean(text).trim(), html: clean(html).trim() };
}

export default {
  // --- Email masuk dari Cloudflare Email Routing ---
  async email(message, env, ctx) {
    const to = String(message.to || "").toLowerCase().trim();
    if (!to) return;
    const list = allowedDomains(env);
    if (list.length && !list.includes(to.split("@")[1])) return;

    const from = message.from || "";
    const subject = message.headers.get("subject") || "(tanpa subjek)";
    const date = new Date().toISOString();
    let raw = "";
    try { raw = await new Response(message.raw).text(); } catch (_) {}
    const parsed = parseRawEmail(raw);

    const key = `inbox:${to}`;
    let box = await getBox(env, to);
    if (!box) box = await createBox(env, to);
    if (!Array.isArray(box.messages)) box.messages = [];

    box.messages.push({
      id: `${Date.now()}-${box.messages.length}`,
      from, subject, date, text: parsed.text || "(isi kosong)", html: parsed.html || "",
    });
    if (box.messages.length > 50) box.messages = box.messages.slice(-50);
    box.expires_at = new Date(Date.now() + TTL_SECONDS * 1000).toISOString();
    await env.TEMP_MAIL.put(key, JSON.stringify(box), { expirationTtl: TTL_SECONDS });
  },

  // --- API ---
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        },
      });
    }

    if (url.pathname === "/health") {
      return json({ success: true, service: "temp-mail-worker", ok: true });
    }

    if (!url.pathname.startsWith("/api/")) {
      return json({ success: false, error: "Not found. Gunakan GET /messages?email=xxx" }, 404);
    }

    // Auth untuk semua /api/* — token HANYA dari secret, bukan dari kode.
    const auth = request.headers.get("Authorization") || "";
    if (env.API_KEY && auth !== `Bearer ${env.API_KEY}`) {
      return json(
        { success: false, error: "Unauthorized. Gunakan header: Authorization: Bearer YOUR_API_KEY" },
        401
      );
    }

    const list = allowedDomains(env);
    const pickDomain = () => list[Math.floor(Math.random() * list.length)];

    // 1. POST /api/create-random
    if (url.pathname === "/api/create-random" && request.method === "POST") {
      // Body boleh {} atau kosong — baca dengan aman, jangan gagal kalau kosong.
      try { await request.clone().json().catch(() => ({})); } catch (_) {}
      if (!list.length) return json({ success: false, error: "ALLOWED_DOMAINS belum diisi." }, 500);
      const domain = pickDomain();
      const email = `${randomUser(10)}@${domain}`;
      const box = await createBox(env, email);
      return json({ success: true, email: box.email, expires_date: formatExpires(box.expires_at), domain });
    }

    // 2. POST /api/create-custom
    if (url.pathname === "/api/create-custom" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) { body = {}; }
      const prefix = String(body.prefix || "").toLowerCase().trim();
      const domain = String(body.domain || "").toLowerCase().trim();
      if (!validPrefix(prefix)) {
        return json({ success: false, error: "Prefix tidak valid. Gunakan 3-30 karakter huruf kecil / angka, boleh . _ - (contoh: namaemailnya)." }, 400);
      }
      if (!list.includes(domain)) {
        return json({ success: false, error: `Domain tidak diizinkan. Gunakan salah satu: ${list.join(", ")}` }, 400);
      }
      const email = `${prefix}@${domain}`;
      const box = await createBox(env, email);
      return json({ success: true, email: box.email, expires_date: formatExpires(box.expires_at), domain });
    }

    // 3. POST /api/create-custom-random
    if (url.pathname === "/api/create-custom-random" && request.method === "POST") {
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
    if (url.pathname === "/api/messages" && request.method === "GET") {
      const email = String(url.searchParams.get("email") || "").toLowerCase().trim();
      if (!email || !email.includes("@")) {
        return json({ success: false, error: "Parameter email wajib diisi. Contoh: ?email=xxx@breaksystem.web.id" }, 400);
      }
      // Catatan: endpoint asli di Heroku proxy memakai /api/messages (tanpa /api di Worker),
      // di Worker ini path lengkapnya /api/messages. Dashboard Flask memanggil path ini.
      const box = await getBox(env, email);
      if (!box) {
        const exp = new Date(Date.now() + TTL_SECONDS * 1000);
        return json({ success: true, email, expires_date: formatExpires(exp.toISOString()), messages: [], total_messages: 0 });
      }
      return json({
        success: true, email: box.email,
        expires_date: formatExpires(box.expires_at),
        messages: box.messages || [], total_messages: (box.messages || []).length,
      });
    }

    // 5. DELETE /api/delete-email?email=...
    if (url.pathname === "/api/delete-email" && request.method === "DELETE") {
      const email = String(url.searchParams.get("email") || "").toLowerCase().trim();
      if (!email || !email.includes("@")) {
        return json({ success: false, error: "Parameter email wajib diisi. Contoh: ?email=xxx@breaksystem.web.id" }, 400);
      }
      await env.TEMP_MAIL.delete(`inbox:${email}`);
      return json({ success: true, email, message: "Email berhasil dihapus" });
    }

    return json({ success: false, error: `Endpoint tidak dikenal: ${request.method} ${url.pathname}` }, 404);
  },
};
