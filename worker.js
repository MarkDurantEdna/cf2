const TTL_SECONDS = 86400; // 24 jam

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
    },
  });
}

function formatExpires(iso) {
  // "2026-12-01T15:55:45.000Z" -> "2026-12-01 15:55:45"
  return String(iso || "").replace("T", " ").slice(0, 19);
}

function allowedDomains(env) {
  return String(env.ALLOWED_DOMAINS || "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

function domainOf(email) {
  return String(email || "").split("@")[1]?.toLowerCase() || "";
}

function isAllowed(email, env) {
  const list = allowedDomains(env);
  if (!list.length) return true; // kalau vars belum diisi, terima semua
  return list.includes(domainOf(email));
}

export default {
  // --- Email masuk dari Cloudflare Email Routing ---
  async email(message, env, ctx) {
    const to = String(message.to || "").toLowerCase().trim();
    if (!to) return;
    if (!isAllowed(to, env)) return; // bukan 4 domain Juan -> abaikan

    const from = message.from || "";
    const subject = message.headers.get("subject") || "(tanpa subjek)";
    const date = new Date().toISOString();

    let raw = "";
    try {
      raw = await new Response(message.raw).text();
    } catch (_) {
      raw = "";
    }

    const key = `inbox:${to}`;
    let box = {
      email: to,
      created_at: date,
      expires_at: new Date(Date.now() + TTL_SECONDS * 1000).toISOString(),
      messages: [],
    };
    try {
      const old = await env.TEMP_MAIL.get(key, "json");
      if (old && Array.isArray(old.messages)) box = old;
    } catch (_) {}

    box.messages.push({
      id: `${Date.now()}-${box.messages.length}`,
      from,
      subject,
      date,
      text: raw,
      html: "",
    });
    if (box.messages.length > 50) box.messages = box.messages.slice(-50);
    box.expires_at = new Date(Date.now() + TTL_SECONDS * 1000).toISOString();

    await env.TEMP_MAIL.put(key, JSON.stringify(box), {
      expirationTtl: TTL_SECONDS,
    });
  },

  // --- API baca inbox ---
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
        },
      });
    }

    if (url.pathname === "/health") {
      return json({ success: true, service: "temp-mail-worker", ok: true });
    }

    if (url.pathname !== "/messages") {
      return json(
        { success: false, error: "Not found. Gunakan GET /messages?email=xxx" },
        404
      );
    }

    // Token hanya diketahui server / GitHub Secrets, bukan publik.
    const auth = request.headers.get("Authorization") || "";
    if (env.API_KEY && auth !== `Bearer ${env.API_KEY}`) {
      return json(
        {
          success: false,
          error: "Unauthorized. Gunakan header: Authorization: Bearer YOUR_API_KEY",
        },
        401
      );
    }

    const email = String(url.searchParams.get("email") || "")
      .toLowerCase()
      .trim();
    if (!email || !email.includes("@")) {
      return json(
        {
          success: false,
          error: "Parameter email wajib diisi. Contoh: ?email=xxx@breaksystem.web.id",
        },
        400
      );
    }
    if (!isAllowed(email, env)) {
      return json(
        {
          success: false,
          error: `Domain tidak diizinkan. Gunakan salah satu: ${allowedDomains(env).join(", ")}`,
        },
        400
      );
    }

    const box = await env.TEMP_MAIL.get(`inbox:${email}`, "json");
    if (!box) {
      const exp = new Date(Date.now() + TTL_SECONDS * 1000);
      return json({
        success: true,
        email,
        expires_date: formatExpires(exp.toISOString()),
        messages: [],
        total_messages: 0,
      });
    }

    return json({
      success: true,
      email: box.email,
      expires_date: formatExpires(box.expires_at),
      messages: box.messages || [],
      total_messages: (box.messages || []).length,
    });
  },
};
