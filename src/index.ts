export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  BASE_URL: string;
}

const SLUG_RE = /^[a-zA-Z0-9_-]{3,64}$/;
const RESERVED = new Set(["api", "admin", "assets", "static", "health", "login", "signup"]);
const MAX_LINKS_PER_VISITOR = 100;
const MAX_DESTINATION_LENGTH = 2048;

// --- Ownership and abuse safeguards ---
// There are no accounts, so the visitor_id cookie is the only proof of
// ownership. Treat it like a password: it is HttpOnly, it is never returned
// in any API response, and every endpoint that reads or changes a link puts
// "AND visitor_id = ?" in the SQL itself rather than checking afterwards.
// A link that belongs to someone else, a link created before visitor ids
// existed (visitor_id IS NULL), and a link that does not exist all get the
// exact same 404, so the response never reveals which case it was. The
// public parts stay public on purpose: the redirect itself, and the
// /:slug+ preview page, which shows only where a link goes.
const LINK_NOT_FOUND = { error: "Link not found" };
const NOINDEX = { "x-robots-tag": "noindex, nofollow", "cache-control": "no-store" };

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function visitorIdFrom(request: Request): string | null {
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)visitor_id=([A-Za-z0-9-]{36})/);
  return m ? m[1] : null;
}


// Strips visitor_id from a link row before it leaves the Worker. The old
// lookup and stats endpoints returned the full row, which handed anyone who
// knew a slug the owner's visitor id. Since that id is the ownership
// credential, returning it would defeat every cookie check below.
function publicLink(row: any): any {
  if (!row) return row;
  const { visitor_id: _visitorId, ...rest } = row;
  return rest;
}

// --- Rate limiting ---
// Same approach as the HTTP Inspector: an in-memory sliding window per key.
// It costs no D1 rows, which matters on the free plan. Honest limit: it
// resets when the isolate restarts and each isolate keeps its own counters,
// so it is a brake on a script hammering the API, not a hard global quota.
// A hard quota would need a D1 table or Cloudflare's rate limiting product.
export function createRateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return {
    check(key: string, now = Date.now()): { allowed: boolean; retryAfterMs: number } {
      // Keep the map from growing forever on a long-lived isolate.
      if (hits.size > 5000) {
        for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
      }
      const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return { allowed: false, retryAfterMs: windowMs - (now - recent[0]) };
      }
      recent.push(now);
      hits.set(key, recent);
      return { allowed: true, retryAfterMs: 0 };
    },
    reset(): void { hits.clear(); },
  };
}

// Only cf-connecting-ip is trusted, because Cloudflare sets it and the client
// cannot forge it. x-forwarded-for is client-supplied when it is not set by
// a proxy we control, so falling back to it would let a script mint a fresh
// identity per request. Local development has no cf-connecting-ip, so every
// local caller shares the "unknown" bucket.
export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip")?.trim() || "unknown";
}

function limited(limiter: ReturnType<typeof createRateLimiter>, key: string, message: string): Response | null {
  const rl = limiter.check(key);
  if (rl.allowed) return null;
  return json({ error: message }, 429, {
    "retry-after": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
  });
}

// Creating links is the abusable action, and the 100 link cap counts a cookie
// a script can simply drop, so creation is limited per IP over two windows.
// The minute window stops a burst and the hour window is the one that really
// bounds how many links one address can mint, since 40 a minute on its own
// would still allow thousands an hour. The minute number is deliberately not
// as tight as the Inspector's 10: I counted the Playwright suite, and it
// creates 30 links in a run against the live site from one CI address, so a
// tighter minute limit would fail CI on any retry. Tighten both once the e2e
// suite runs against a local Worker, and add Turnstile before promoting the
// tool, because a per-IP brake alone does not stop a distributed script. Only
// requests that pass validation are counted, since an invalid request writes
// nothing and costs almost nothing.
export const CREATE_LIMIT_PER_MINUTE = 40;
export const CREATE_LIMIT_PER_HOUR = 250;
const createLimiter = createRateLimiter(CREATE_LIMIT_PER_MINUTE, 60_000);
const createHourLimiter = createRateLimiter(CREATE_LIMIT_PER_HOUR, 60 * 60_000);
// Everything else in the API gets a generous brake. It is there to slow down
// slug guessing against stats and lookup, not to bother a real dashboard.
const apiLimiter = createRateLimiter(240, 60_000);
export function resetRateLimits(): void { createLimiter.reset(); createHourLimiter.reset(); apiLimiter.reset(); }

// --- Destination validation ---
// The Worker never fetches the destination, the visitor's browser does, so
// this is not SSRF protection and there is no DNS lookup here. A public name
// that resolves to a private address is a problem for the clicker's own
// network, and its DNS can flip after any check we made, so checking the
// literal host is the part that is actually stable. What this does stop is
// the concealment a shortener is abused for: embedded credentials that
// disguise the real host, local and private addresses, loops back through
// this domain, and chains through other shorteners. It is not a reputation
// check. Safe Browsing or a blocklist at creation time is the next step, and
// it needs an API key, so it is not in this change.

function parseIPv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const v = Number(p);
    if (v < 0 || v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function isPrivateIPv4(n: number): boolean {
  const top = n >>> 24;
  if (top === 0 || top === 10 || top === 127) return true; // 0/8, 10/8, 127/8
  // Bitwise & yields a signed 32-bit value, so compare unsigned (>>> 0);
  // without it, 192.168.0.1 and friends never match their own masks.
  if (((n & 0xfff00000) >>> 0) === 0xac100000) return true; // 172.16/12
  if (((n & 0xffff0000) >>> 0) === 0xc0a80000) return true; // 192.168/16
  if (((n & 0xffff0000) >>> 0) === 0xa9fe0000) return true; // 169.254/16 link local
  if (((n & 0xffc00000) >>> 0) === 0x64400000) return true; // 100.64/10 carrier grade NAT
  if (((n & 0xf0000000) >>> 0) === 0xe0000000) return true; // 224/4 multicast
  if (((n & 0xf0000000) >>> 0) === 0xf0000000) return true; // 240/4 reserved, incl. 255.255.255.255
  return false;
}

// Parses an IPv6 address (no brackets) to a 128-bit bigint, handling ::
// compression and an embedded IPv4 tail. Copied from the HTTP Inspector,
// which already had this worked out and tested.
function parseIPv6(ip: string): bigint | null {
  let addr = ip.toLowerCase();
  let tail: number | null = null;
  if (addr.includes(".")) {
    const lastColon = addr.lastIndexOf(":");
    const n = parseIPv4(addr.slice(lastColon + 1));
    if (n === null) return null;
    tail = n;
    addr = addr.slice(0, lastColon);
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (s: string): number[] | null => {
    if (s === "") return [];
    const out: number[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = parseGroups(halves[0]);
  const right = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (left === null || right === null) return null;
  const want = tail === null ? 8 : 6;
  let groups: number[];
  if (halves.length === 2) {
    const missing = want - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill(0), ...right];
  } else {
    if (left.length !== want) return null;
    groups = left;
  }
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(g);
  if (tail !== null) value = (value << 32n) | BigInt(tail);
  return value;
}

// True when the IP is private, loopback, or link-local. An unparseable value
// is refused rather than guessed.
export function isPrivateIP(ip: string): boolean {
  const v = ip.trim().toLowerCase();
  if (v.includes(":")) {
    const n = parseIPv6(v);
    if (n === null) return true;
    if (n === 0n) return true; // :: (unspecified)
    if (n === 1n) return true; // ::1 loopback
    if ((n >> 121n) === 126n) return true; // fc00::/7 unique local
    if ((n >> 118n) === 1018n) return true; // fe80::/10 link local
    if ((n >> 120n) === 0xffn) return true; // ff00::/8 multicast
    if ((n >> 32n) === 0xffffn) return isPrivateIPv4(Number(n & 0xffffffffn)); // ::ffff:a.b.c.d
    return false;
  }
  const n = parseIPv4(v);
  if (n === null) return true;
  return isPrivateIPv4(n);
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".home", ".lan", ".corp"];
export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h === "localhost") return true;
  if (LOCAL_SUFFIXES.some((s) => h.endsWith(s))) return true;
  let ip = h;
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (ip.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(ip)) return isPrivateIP(ip);
  return false;
}

// Generic shorteners, matched on the host and its subdomains. Chaining one
// shortener through another hides the destination behind two hops and is a
// standard phishing trick. First-party short domains like youtu.be are left
// alone on purpose, since they only ever point at one known service. This
// list will go stale; it is a speed bump, not a blocklist product.
const SHORTENER_HOSTS = [
  "bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "buff.ly", "is.gd",
  "v.gd", "cutt.ly", "rb.gy", "rebrand.ly", "shorturl.at", "tiny.cc",
  "bl.ink", "dub.co", "t.ly", "s.id", "adf.ly", "ouo.io", "shorte.st",
  "bc.vc", "linkvertise.com", "za.gl", "gg.gg", "soo.gd", "clck.ru",
];

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith("." + domain);
}

// The hosts this shortener answers on. BASE_URL covers production even when
// a request arrives on some other hostname, and the request host covers
// local development and preview deployments.
export function ownHosts(requestUrl: URL, baseUrl: string): string[] {
  const hosts = new Set<string>();
  for (const raw of [requestUrl.hostname, (() => { try { return new URL(baseUrl).hostname; } catch { return ""; } })()]) {
    const h = raw.toLowerCase().replace(/\.$/, "");
    if (h) hosts.add(h);
  }
  return [...hosts];
}

export function validateDestination(raw: string, hosts: string[]): { url: URL } | { error: string } {
  if (typeof raw !== "string" || !raw.trim()) return { error: "Enter a valid http or https URL" };
  if (raw.length > MAX_DESTINATION_LENGTH) return { error: `That URL is too long. The limit is ${MAX_DESTINATION_LENGTH} characters.` };
  let target: URL;
  try {
    target = new URL(raw.trim());
  } catch {
    return { error: "Enter a valid http or https URL" };
  }
  if (!["http:", "https:"].includes(target.protocol)) return { error: "Only http and https links can be shortened" };
  // https://trusted.example@evil.example/ reads as trusted.example to a
  // person and goes to evil.example. There is no honest reason to shorten a
  // URL that carries credentials, so refuse it instead of stripping it.
  if (target.username || target.password) return { error: "Links with a username or password in the URL are not allowed, because they disguise the real destination" };
  // A trailing dot is the same host (go.avenash-kumar.com. is this site), so
  // normalize it away before any comparison and before storing the URL.
  const host = target.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { error: "Enter a valid http or https URL" };
  if (host !== target.hostname && !host.startsWith("[")) target.hostname = host;
  // The WHATWG URL parser already normalizes odd IPv4 spellings, so
  // http://0x7f000001/ and http://2130706433/ arrive here as 127.0.0.1.
  if (isPrivateHost(host)) return { error: "Private, local, and localhost addresses cannot be shortened" };
  if (!host.includes(".") && !host.includes(":")) return { error: "Enter a full public address, like https://example.com/page" };
  if (hosts.some((h) => hostMatches(host, h))) return { error: "Links back to this shortener are not allowed, because they create redirect loops" };
  if (SHORTENER_HOSTS.some((h) => hostMatches(host, h))) return { error: "That is already a short link. Shorten the original address instead, so people can see where they are going." };
  return { url: target };
}

function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

function randomSlug(length = 6): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let out = "";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  for (const b of bytes) out += chars[b % chars.length];
  return out;
}

function deviceFromUA(ua: string): string {
  if (/mobile|android|iphone|ipad/i.test(ua)) return "Mobile";
  if (/tablet|ipad/i.test(ua)) return "Tablet";
  return "Desktop";
}

function browserFromUA(ua: string): string {
  if (/edg/i.test(ua)) return "Edge";
  if (/chrome|crios/i.test(ua)) return "Chrome";
  if (/firefox|fxios/i.test(ua)) return "Firefox";
  if (/safari/i.test(ua)) return "Safari";
  return "Other";
}

function osFromUA(ua: string): string {
  let m = ua.match(/Windows NT ([\d.]+)/);
  if (m) return "Windows " + (m[1].startsWith("10") ? "10/11" : m[1]);
  m = ua.match(/Mac OS X ([\d_]+)/);
  if (m) return "macOS " + m[1].replace(/_/g, ".");
  m = ua.match(/Android ([\d.]+)/);
  if (m) return "Android " + m[1];
  m = ua.match(/iPhone OS ([\d_]+)/) || ua.match(/CPU OS ([\d_]+)/);
  if (m) return "iOS " + m[1].replace(/_/g, ".");
  if (/Linux/i.test(ua)) return "Linux";
  return "Other";
}

function browserVersionFromUA(ua: string): string {
  let m = ua.match(/Edg\/([\d.]+)/);
  if (m) return "Edge " + m[1].split(".")[0];
  m = ua.match(/Chrome\/([\d.]+)/) || ua.match(/CriOS\/([\d.]+)/);
  if (m) return "Chrome " + m[1].split(".")[0];
  m = ua.match(/Firefox\/([\d.]+)/) || ua.match(/FxiOS\/([\d.]+)/);
  if (m) return "Firefox " + m[1].split(".")[0];
  m = ua.match(/Version\/([\d.]+).*Safari/);
  if (m) return "Safari " + m[1].split(".")[0];
  return browserFromUA(ua);
}

function deviceModelFromUA(ua: string): string {
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  const sm = ua.match(/SM-[A-Z0-9]+/);
  if (sm) return sm[0];
  const px = ua.match(/Pixel \d+(?: Pro|a)?/);
  if (px) return px[0];
  if (/Android/i.test(ua)) return "Android device";
  return "Desktop";
}

function isBotUA(ua: string): boolean {
  return /bot|crawler|spider|slurp|facebookexternalhit|twitterbot|linkedinbot|whatsapp|telegrambot|googlebot|bingbot|yandexbot|duckduckbot|baiduspider/i.test(ua);
}

function referrerDomain(referrer: string): string {
  if (!referrer) return "Direct";
  try {
    return new URL(referrer).hostname;
  } catch {
    return "Direct";
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health") return json({ ok: true });

    if (path.startsWith("/api/")) return handleApi(request, env, url);

    if (path === "/" || path === "/index.html") {
      return env.ASSETS.fetch(request);
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(path.slice(1));
    } catch {
      return new Response("Short link not found", { status: 404, headers: NOINDEX });
    }
    // /:slug+ is the preview page. A plus sign is not allowed in a slug, so
    // this can never collide with a real link, including links that already
    // exist. Only the exact path counts: /slug+/anything is not a preview.
    if (decoded.endsWith("+") && !decoded.includes("/")) {
      const previewSlug = decoded.slice(0, -1);
      if (SLUG_RE.test(previewSlug) && !RESERVED.has(previewSlug)) {
        return handlePreview(request, env, url, previewSlug);
      }
    }
    const slug = decoded.split("/")[0];
    if (slug && SLUG_RE.test(slug) && !RESERVED.has(slug)) {
      return handleRedirect(request, env, url, slug);
    }

    return env.ASSETS.fetch(request);
  },
};

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean);
  const isCreate = parts[1] === "links" && request.method === "POST" && parts.length === 2;
  if (!isCreate) {
    const tooMany = limited(apiLimiter, clientIp(request), "Too many requests. Try again in a minute.");
    if (tooMany) return tooMany;
  }

  if (parts[1] === "links" && request.method === "POST" && parts.length === 2) {
    const body = await request.json().catch(() => null) as any;
    if (!body || typeof body.url !== "string") return json({ error: "url is required" }, 400);
    const checked = validateDestination(body.url, ownHosts(url, env.BASE_URL));
    if ("error" in checked) return json({ error: checked.error }, 400);
    const target = checked.url;
    let slug = typeof body.slug === "string" && body.slug.trim() ? body.slug.trim() : randomSlug();
    if (!SLUG_RE.test(slug)) return json({ error: "Slug must be 3 to 64 letters, numbers, hyphens, or underscores" }, 400);
    if (RESERVED.has(slug.toLowerCase())) return json({ error: "That slug is reserved" }, 400);

    const id = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : null;
    const maxClicks = body.maxClicks !== undefined && body.maxClicks !== null ? Number(body.maxClicks) : null;
    if (body.expiresAt && Number.isNaN(expiresAt)) return json({ error: "Invalid expiry date" }, 400);
    if (maxClicks !== null && (!Number.isInteger(maxClicks) || maxClicks < 1)) {
      return json({ error: "Click limit must be a whole number of 1 or more" }, 400);
    }

    // Per-IP, not per cookie, because a script can drop the cookie and get
    // a fresh visitor id on every request.
    const ip = clientIp(request);
    const tooMany = limited(createLimiter, ip, "You are creating links very quickly. Wait a minute and try again.")
      || limited(createHourLimiter, ip, "You have created a lot of links in the last hour. Try again later.");
    if (tooMany) return tooMany;

    const visitorId = visitorIdFrom(request) || crypto.randomUUID();
    const visitorCookie = `visitor_id=${visitorId}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`;
    const count = await env.DB.prepare("SELECT COUNT(*) AS c FROM links WHERE visitor_id = ?").bind(visitorId).first() as any;
    if ((count?.c || 0) >= MAX_LINKS_PER_VISITOR) {
      return json({ error: "You have reached your limit of 100 links. Delete one of your links to create a new one." }, 429, { "set-cookie": visitorCookie });
    }

    try {
      await env.DB.prepare(
        "INSERT INTO links (id, slug, url, created_at, expires_at, max_clicks, visitor_id) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).bind(id, slug, target.toString(), now, expiresAt || null, maxClicks, visitorId).run();
    } catch {
      return json({ error: "That slug is already taken. Try another one." }, 409, { "set-cookie": visitorCookie });
    }
    const base = env.BASE_URL.replace(/\/$/, "");
    return json({ id, slug, url: target.toString(), shortUrl: `${base}/${slug}`, createdAt: now, expiresAt, maxClicks, clickCount: 0, paused: false }, 201, { "set-cookie": visitorCookie });
  }

  if (parts[1] === "stats" && request.method === "GET" && parts.length === 2) {
    // Your totals, not the service's. The homepage tiles already counted
    // only your links, but this endpoint still handed out global counts to
    // anyone who asked. No cookie means no links, so it answers with zeros.
    const visitorId = visitorIdFrom(request);
    if (!visitorId) return json({ totalLinks: 0, totalClicks: 0, activeLinks: 0 });
    const total = await env.DB.prepare("SELECT COUNT(*) AS c, COALESCE(SUM(click_count), 0) AS clicks, COALESCE(SUM(CASE WHEN paused = 0 THEN 1 ELSE 0 END), 0) AS active FROM links WHERE visitor_id = ?").bind(visitorId).first() as any;
    return json({ totalLinks: total?.c || 0, totalClicks: total?.clicks || 0, activeLinks: total?.active || 0 });
  }

  if (parts[1] === "links" && parts[2] === "lookup" && request.method === "POST") {
    const body = await request.json().catch(() => null) as any;
    const slugs = Array.isArray(body?.slugs) ? body.slugs.filter((s: unknown) => typeof s === "string" && SLUG_RE.test(s)).slice(0, 100) : [];
    if (!slugs.length) return json({ links: [] });
    // Knowing a slug is not owning it. Slugs go on QR codes and into chats,
    // so lookup only ever returns links this visitor created, and it never
    // returns visitor_id. The dashboard can therefore no longer adopt a link
    // by searching for its slug, which was the same hole wearing a feature's
    // clothes.
    const visitorId = visitorIdFrom(request);
    if (!visitorId) return json({ links: [] });
    const placeholders = slugs.map(() => "?").join(",");
    const rows = await env.DB.prepare(`SELECT * FROM links WHERE slug IN (${placeholders}) AND visitor_id = ? ORDER BY created_at DESC`).bind(...slugs, visitorId).all();
    return json({ links: (rows.results || []).map(publicLink) });
  }

  if (parts[1] === "links" && parts.length === 4 && parts[3] === "stats") {
    const slug = parts[2];
    const days = Math.min(30, Math.max(1, Number(url.searchParams.get("days") || "7")));
    const since = Date.now() - days * 24 * 60 * 60 * 1000;
    const visitorId = visitorIdFrom(request);
    if (!visitorId) return json(LINK_NOT_FOUND, 404);
    const link = await env.DB.prepare("SELECT * FROM links WHERE slug = ? AND visitor_id = ?").bind(slug, visitorId).first();
    if (!link) return json(LINK_NOT_FOUND, 404);
    const byDay = await env.DB.prepare(
      "SELECT date(clicked_at / 1000, 'unixepoch') AS day, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY day ORDER BY day"
    ).bind(slug, since).all();
    const byCountry = await env.DB.prepare(
      "SELECT COALESCE(country, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC LIMIT 10"
    ).bind(slug, since).all();
    const byDevice = await env.DB.prepare(
      "SELECT COALESCE(device, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC"
    ).bind(slug, since).all();
    const byBrowser = await env.DB.prepare(
      "SELECT COALESCE(browser, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC"
    ).bind(slug, since).all();
    const byReferrer = await env.DB.prepare(
      "SELECT COALESCE(NULLIF(referrer, ''), 'Direct') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC LIMIT 10"
    ).bind(slug, since).all();
    const byOs = await env.DB.prepare(
      "SELECT COALESCE(os, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC"
    ).bind(slug, since).all();
    const byBrowserVersion = await env.DB.prepare(
      "SELECT COALESCE(browser_version, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC"
    ).bind(slug, since).all();
    const byDeviceModel = await env.DB.prepare(
      "SELECT COALESCE(device_model, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC"
    ).bind(slug, since).all();
    const byBot = await env.DB.prepare(
      "SELECT CASE WHEN is_bot = 1 THEN 'Bot' ELSE 'Human' END AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC"
    ).bind(slug, since).all();
    const byCity = await env.DB.prepare(
      "SELECT COALESCE(city, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC LIMIT 10"
    ).bind(slug, since).all();
    const byRegion = await env.DB.prepare(
      "SELECT COALESCE(region, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC LIMIT 10"
    ).bind(slug, since).all();
    const byTimezone = await env.DB.prepare(
      "SELECT COALESCE(timezone, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC"
    ).bind(slug, since).all();
    const byAsn = await env.DB.prepare(
      "SELECT COALESCE(asn, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC LIMIT 10"
    ).bind(slug, since).all();
    const byColo = await env.DB.prepare(
      "SELECT COALESCE(colo, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC"
    ).bind(slug, since).all();
    const byTls = await env.DB.prepare(
      "SELECT COALESCE(tls_version, 'Unknown') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC"
    ).bind(slug, since).all();
    const byHourRaw = await env.DB.prepare(
      "SELECT strftime('%H', clicked_at / 1000, 'unixepoch') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY k"
    ).bind(slug, since).all();
    const byHour = (byHourRaw.results || []).map((r: any) => ({ k: `${r.k}:00`, c: r.c }));
    const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const byDayOfWeekRaw = await env.DB.prepare(
      "SELECT strftime('%w', clicked_at / 1000, 'unixepoch') AS k, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY k ORDER BY c DESC"
    ).bind(slug, since).all();
    const byDayOfWeek = (byDayOfWeekRaw.results || []).map((r: any) => ({ k: dayNames[Number(r.k)] || r.k, c: r.c }));
    const allReferrers = await env.DB.prepare(
      "SELECT referrer, COUNT(*) AS c FROM clicks WHERE slug = ? AND clicked_at >= ? GROUP BY referrer"
    ).bind(slug, since).all();
    const domainCounts = new Map<string, number>();
    for (const r of (allReferrers.results || []) as any[]) {
      const d = referrerDomain(r.referrer || "");
      domainCounts.set(d, (domainCounts.get(d) || 0) + r.c);
    }
    const byReferrerDomain = [...domainCounts.entries()].map(([k, c]) => ({ k, c })).sort((a, b) => b.c - a.c).slice(0, 10);
    const range = await env.DB.prepare(
      "SELECT MIN(clicked_at) AS first, MAX(clicked_at) AS last FROM clicks WHERE slug = ? AND clicked_at >= ?"
    ).bind(slug, since).first() as any;
    return json({ link: publicLink(link), byDay: byDay.results || [], byCountry: byCountry.results || [], byDevice: byDevice.results || [], byBrowser: byBrowser.results || [], byReferrer: byReferrer.results || [], byOs: byOs.results || [], byBrowserVersion: byBrowserVersion.results || [], byDeviceModel: byDeviceModel.results || [], byBot: byBot.results || [], byCity: byCity.results || [], byRegion: byRegion.results || [], byTimezone: byTimezone.results || [], byAsn: byAsn.results || [], byColo: byColo.results || [], byTls: byTls.results || [], byHour, byDayOfWeek, byReferrerDomain, firstClickAt: range?.first || null, lastClickAt: range?.last || null });
  }

  if (parts[1] === "links" && request.method === "PATCH" && parts.length === 3) {
    const visitorId = visitorIdFrom(request);
    if (!visitorId) return json(LINK_NOT_FOUND, 404);
    const body = await request.json().catch(() => null) as any;
    // Ownership lives in the WHERE clause, so there is no window between
    // checking who owns the link and changing it. Zero changed rows covers
    // "not yours", "created before visitor ids", and "does not exist", and
    // all three answer with the same 404.
    const result = await env.DB.prepare("UPDATE links SET paused = ? WHERE slug = ? AND visitor_id = ?").bind(body?.paused ? 1 : 0, parts[2], visitorId).run();
    if (!result.meta?.changes) return json(LINK_NOT_FOUND, 404);
    return json({ ok: true });
  }

  if (parts[1] === "links" && request.method === "DELETE" && parts.length === 3) {
    const visitorId = visitorIdFrom(request);
    if (!visitorId) return json(LINK_NOT_FOUND, 404);
    // Clicks have to go first, because clicks.link_id references links.id
    // and deleting a link that still has clicks fails the foreign key. The
    // EXISTS clause is what makes that safe: the clicks are only touched when
    // a link this visitor owns is there to delete. Deleting clicks by slug
    // alone, as the old code did, let anyone wipe someone else's analytics.
    await env.DB.prepare(
      "DELETE FROM clicks WHERE slug = ? AND EXISTS (SELECT 1 FROM links WHERE slug = ? AND visitor_id = ?)"
    ).bind(parts[2], parts[2], visitorId).run();
    const result = await env.DB.prepare("DELETE FROM links WHERE slug = ? AND visitor_id = ?").bind(parts[2], visitorId).run();
    if (!result.meta?.changes) return json(LINK_NOT_FOUND, 404);
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
}

// One place decides whether a link is live, so the preview page and the
// redirect can never disagree about it.
function linkProblem(link: any, requestUrl: URL, env: Env): string | null {
  if (link.paused) return "This link is paused";
  if (link.expires_at && link.expires_at < Date.now()) return "This link has expired";
  if (link.max_clicks && link.click_count >= link.max_clicks) return "This link has reached its click limit";
  // Destinations are checked again on the way out, not only at creation.
  // Links made before these rules existed were never screened, and a rule
  // added later should apply to them too rather than grandfathering in
  // exactly the links someone would want to abuse.
  const checked = validateDestination(link.url, ownHosts(requestUrl, env.BASE_URL));
  if ("error" in checked) return "This link points somewhere this shortener no longer allows";
  return null;
}

async function handleRedirect(request: Request, env: Env, url: URL, slug: string): Promise<Response> {
  const link = await env.DB.prepare("SELECT * FROM links WHERE slug = ?").bind(slug).first() as any;
  if (!link) return new Response("Short link not found", { status: 404, headers: NOINDEX });
  const problem = linkProblem(link, url, env);
  if (problem) return new Response(problem, { status: 410, headers: NOINDEX });

  const ua = request.headers.get("user-agent") || "";
  const cf = (request as any).cf || {};
  const click = {
    id: crypto.randomUUID(),
    link_id: link.id,
    slug,
    clicked_at: Date.now(),
    country: cf.country || "Unknown",
    referrer: request.headers.get("referer") || "",
    user_agent: ua.slice(0, 500),
    device: deviceFromUA(ua),
    browser: browserFromUA(ua),
    os: osFromUA(ua),
    browser_version: browserVersionFromUA(ua),
    device_model: deviceModelFromUA(ua),
    is_bot: isBotUA(ua) ? 1 : 0,
    city: cf.city || null,
    region: cf.region || null,
    timezone: cf.timezone || null,
    asn: cf.asn ? `AS${cf.asn}` : null,
    colo: cf.colo || null,
    tls_version: cf.tlsVersion || null,
  };
  const p1 = env.DB.prepare(
    "INSERT INTO clicks (id, link_id, slug, clicked_at, country, referrer, user_agent, device, browser, os, browser_version, device_model, is_bot, city, region, timezone, asn, colo, tls_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(click.id, click.link_id, click.slug, click.clicked_at, click.country, click.referrer, click.user_agent, click.device, click.browser, click.os, click.browser_version, click.device_model, click.is_bot, click.city, click.region, click.timezone, click.asn, click.colo, click.tls_version).run();
  const p2 = env.DB.prepare("UPDATE links SET click_count = click_count + 1 WHERE slug = ?").bind(slug).run();
  await Promise.all([p1, p2]);
  // noindex keeps short links out of search results, which is most of what
  // SEO laundering wants from a public shortener. no-store means pausing or
  // deleting a link takes effect at once and clicks are not lost to a cached
  // redirect. The redirect is the one public thing here, so links created
  // before visitor ids existed still work exactly as they did.
  return new Response(null, { status: 302, headers: { location: link.url, ...NOINDEX, "referrer-policy": "strict-origin-when-cross-origin" } });
}

// /:slug+ shows where a link goes before anyone follows it. This is the
// standard answer to "where does this actually go", and it is the reason a
// recipient does not have to trust the sender. It records no click, and it
// shows no analytics at all, not even a click count: the destination is
// already public to anyone who follows the link, but how often it was
// followed is the owner's business.
async function handlePreview(request: Request, env: Env, url: URL, slug: string): Promise<Response> {
  const link = await env.DB.prepare("SELECT * FROM links WHERE slug = ?").bind(slug).first() as any;
  const headers = {
    "content-type": "text/html; charset=utf-8",
    ...NOINDEX,
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
  const page = (title: string, body: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --bg:#F8FAFC; --card:#fff; --ink:#0F172A; --muted:#64748B; --border:#E2E8F0; --primary:#4F46E5; --on-primary:#fff; --pale:#EEF2FF; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0B1526; --card:#1E293B; --ink:#F8FAFC; --muted:#CBD5E1; --border:#334155; --primary:#A5B4FC; --on-primary:#0B1526; --pale:#0F172A; }
  }
  * { box-sizing:border-box; }
  body { margin:0; font-family:Manrope,system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--ink); line-height:1.55; }
  main { max-width:640px; margin:0 auto; padding:48px 20px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:24px; padding:28px; }
  .tag { font-weight:700; font-size:13px; letter-spacing:.04em; text-transform:uppercase; color:var(--muted); margin:0 0 8px; }
  h1 { font-size:26px; margin:0 0 16px; overflow-wrap:anywhere; }
  .destination { background:var(--pale); border:1px solid var(--border); border-radius:16px; padding:16px; margin:0 0 16px; }
  .host { font-weight:800; font-size:20px; overflow-wrap:anywhere; margin:0 0 6px; }
  .full { color:var(--muted); overflow-wrap:anywhere; margin:0; font-size:15px; }
  .muted { color:var(--muted); }
  .go { display:inline-block; background:var(--primary); color:var(--on-primary); text-decoration:none; font-weight:800; padding:14px 28px; border-radius:999px; margin-top:8px; }
  a { color:var(--primary); font-weight:700; }
  footer { color:var(--muted); font-size:14px; margin-top:20px; }
</style>
</head>
<body>
<main>
  <div class="card">
${body}
  </div>
  <footer>Checked with the link preview on <a href="/">go.avenash-kumar.com</a>. Add a plus sign to any short link here to see where it goes first. Something wrong with this link? <a href="https://github.com/AvenashKumar/edge-url-shortener/issues">Report it</a>.</footer>
</main>
</body>
</html>`;

  if (!link) {
    return new Response(page("Short link not found", `    <p class="tag">Link preview</p>
    <h1>/${escapeHtml(slug)} does not exist</h1>
    <p class="muted">There is no short link with that name, so it does not lead anywhere. Check the link you were sent for a typo.</p>`), { status: 404, headers });
  }

  const problem = linkProblem(link, url, env);
  let host = "";
  try { host = new URL(link.url).hostname; } catch { host = ""; }
  const body = `    <p class="tag">Link preview</p>
    <h1>/${escapeHtml(slug)} ${problem ? "is not redirecting right now" : "goes to"}</h1>
    <div class="destination">
      <p class="host">${escapeHtml(host || "Unknown destination")}</p>
      <p class="full">${escapeHtml(link.url)}</p>
    </div>
${problem
  ? `    <p>${escapeHtml(problem)}, so following it will not take you anywhere.</p>`
  : `    <p class="muted">Only continue if you recognize that address and you were expecting a link to it. This page did not count as a click.</p>
    <p><a class="go" href="/${escapeHtml(slug)}" rel="nofollow noreferrer">Continue to ${escapeHtml(host)}</a></p>`}`;
  return new Response(page(`Where /${slug} goes`, body), { status: 200, headers });
}
