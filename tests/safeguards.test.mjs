// Safeguard tests for the Worker, run against a real SQLite database with
// the real migrations applied. D1 is SQLite underneath, so the ownership
// WHERE clauses, the changed-row counts, and the NULL visitor_id behaviour
// are exercised for real rather than against a hand-written fake that could
// agree with a bug.
//
// Run with `npm test`. That compiles src/index.ts into .test-dist first, so
// these tests always run the current Worker code. It needs Node 22.5 or
// newer for node:sqlite; the deploy workflow's Node 20 does not run them.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import worker, { createRateLimiter, resetRateLimits, validateDestination, CREATE_LIMIT_PER_MINUTE } from "../.test-dist/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://go.avenash-kumar.com";

function makeEnv() {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(join(root, "migrations")).sort()) {
    db.exec(readFileSync(join(root, "migrations", file), "utf8"));
  }
  // The smallest honest D1 wrapper: prepare, bind, first, all, run, with
  // meta.changes taken from SQLite itself.
  const DB = {
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) { params = args.map((a) => (a === undefined ? null : a)); return stmt; },
        async first() { return db.prepare(sql).get(...params) ?? null; },
        async all() { return { results: db.prepare(sql).all(...params) }; },
        async run() {
          const r = db.prepare(sql).run(...params);
          return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
        },
      };
      return stmt;
    },
  };
  return { env: { DB, BASE_URL: BASE, ASSETS: { fetch: async () => new Response("asset", { status: 200 }) } }, db };
}

async function call(env, method, path, { cookie, body, ip = "203.0.113.10", headers = {} } = {}) {
  const h = { ...headers };
  if (ip) h["cf-connecting-ip"] = ip;
  if (cookie) h.cookie = cookie;
  if (body !== undefined) h["content-type"] = "application/json";
  return worker.fetch(new Request(BASE + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  }), env, {});
}

const cookieOf = (res) => (res.headers.get("set-cookie") || "").match(/visitor_id=[A-Za-z0-9-]+/)?.[0];

async function create(env, slug, opts = {}) {
  const res = await call(env, "POST", "/api/links", { ...opts, body: { url: "https://example.com/page", slug, ...(opts.body || {}) } });
  return { res, cookie: cookieOf(res), data: await res.clone().json().catch(() => ({})) };
}

function fresh() {
  resetRateLimits();
  return makeEnv();
}

test("a second visitor cannot pause, delete, read stats for, or look up someone else's link", async () => {
  const { env, db } = fresh();
  const alice = await create(env, "alice-link");
  assert.equal(alice.res.status, 201);
  assert.ok(alice.cookie, "creation should set a visitor cookie");

  // One real click, so the delete attempt below has analytics it could wipe.
  assert.equal((await call(env, "GET", "/alice-link")).status, 302);

  // Bob is a real visitor with his own cookie and his own link, not just a
  // request with no cookie at all. Both cases are checked.
  const bob = await create(env, "bob-link", { ip: "203.0.113.11" });
  assert.equal(bob.res.status, 201);
  assert.notEqual(bob.cookie, alice.cookie);

  for (const [who, cookie] of [["bob", bob.cookie], ["no cookie", undefined]]) {
    const patch = await call(env, "PATCH", "/api/links/alice-link", { cookie, body: { paused: true } });
    assert.equal(patch.status, 404, `${who} PATCH`);
    const stats = await call(env, "GET", "/api/links/alice-link/stats?days=7", { cookie });
    assert.equal(stats.status, 404, `${who} stats`);
    const lookup = await call(env, "POST", "/api/links/lookup", { cookie, body: { slugs: ["alice-link"] } });
    assert.deepEqual((await lookup.json()).links, [], `${who} lookup`);
    const del = await call(env, "DELETE", "/api/links/alice-link", { cookie });
    assert.equal(del.status, 404, `${who} DELETE`);
  }

  // Nothing changed: the link is unpaused, it still redirects, and its click
  // survived the delete attempts.
  const row = db.prepare("SELECT * FROM links WHERE slug = ?").get("alice-link");
  assert.equal(row.paused, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM clicks WHERE slug = ?").get("alice-link").c, 1);
  assert.equal((await call(env, "GET", "/alice-link")).status, 302);

  // Not yours and does not exist must be indistinguishable.
  const notYours = await call(env, "GET", "/api/links/alice-link/stats", { cookie: bob.cookie });
  const missing = await call(env, "GET", "/api/links/no-such-link/stats", { cookie: bob.cookie });
  assert.equal(notYours.status, missing.status);
  assert.equal(await notYours.text(), await missing.text());
  const delNotYours = await call(env, "DELETE", "/api/links/alice-link", { cookie: bob.cookie });
  const delMissing = await call(env, "DELETE", "/api/links/no-such-link", { cookie: bob.cookie });
  assert.equal(await delNotYours.text(), await delMissing.text());
});

test("the owner can still pause, resume, measure, and delete their own link", async () => {
  const { env } = fresh();
  const { cookie } = await create(env, "mine");
  await call(env, "GET", "/mine");

  const stats = await call(env, "GET", "/api/links/mine/stats?days=7", { cookie });
  assert.equal(stats.status, 200);
  assert.equal((await stats.json()).link.click_count, 1);

  assert.equal((await call(env, "PATCH", "/api/links/mine", { cookie, body: { paused: true } })).status, 200);
  assert.equal((await call(env, "GET", "/mine")).status, 410);
  assert.equal((await call(env, "PATCH", "/api/links/mine", { cookie, body: { paused: false } })).status, 200);
  assert.equal((await call(env, "GET", "/mine")).status, 302);
  assert.equal((await call(env, "DELETE", "/api/links/mine", { cookie })).status, 200);
  assert.equal((await call(env, "GET", "/mine")).status, 404);
});

test("visitor_id never appears in any API response", async () => {
  const { env } = fresh();
  const { res, cookie } = await create(env, "secret-owner");
  const visitorId = cookie.split("=")[1];
  const bodies = [
    await res.clone().text(),
    await (await call(env, "POST", "/api/links/lookup", { cookie, body: { slugs: ["secret-owner"] } })).text(),
    await (await call(env, "GET", "/api/links/secret-owner/stats", { cookie })).text(),
    await (await call(env, "GET", "/api/stats", { cookie })).text(),
    await (await call(env, "GET", "/secret-owner+")).text(),
  ];
  for (const body of bodies) {
    assert.ok(!body.includes("visitor_id"), `response leaked the column name: ${body.slice(0, 200)}`);
    assert.ok(!body.includes(visitorId), "response leaked the visitor id itself");
  }
});

test("links created before visitor ids still redirect, but nobody can manage them", async () => {
  const { env, db } = fresh();
  db.prepare("INSERT INTO links (id, slug, url, created_at, visitor_id) VALUES (?, ?, ?, ?, NULL)")
    .run("old-1", "old-link", "https://example.com/old", Date.now());
  const { cookie } = await create(env, "new-link");

  const redirect = await call(env, "GET", "/old-link");
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), "https://example.com/old");
  assert.equal((await call(env, "GET", "/old-link+")).status, 200);

  assert.equal((await call(env, "PATCH", "/api/links/old-link", { cookie, body: { paused: true } })).status, 404);
  assert.equal((await call(env, "DELETE", "/api/links/old-link", { cookie })).status, 404);
  assert.equal((await call(env, "GET", "/api/links/old-link/stats", { cookie })).status, 404);
  assert.deepEqual((await (await call(env, "POST", "/api/links/lookup", { cookie, body: { slugs: ["old-link"] } })).json()).links, []);
  assert.equal((await call(env, "GET", "/old-link")).status, 302, "still live after every attempt");
});

test("/api/stats counts only your links", async () => {
  const { env } = fresh();
  const alice = await create(env, "a-one");
  await create(env, "b-one", { ip: "203.0.113.11" });
  await call(env, "GET", "/a-one");
  await call(env, "GET", "/b-one");
  await call(env, "GET", "/b-one");

  assert.deepEqual(await (await call(env, "GET", "/api/stats", { cookie: alice.cookie })).json(),
    { totalLinks: 1, totalClicks: 1, activeLinks: 1 });
  assert.deepEqual(await (await call(env, "GET", "/api/stats")).json(),
    { totalLinks: 0, totalClicks: 0, activeLinks: 0 });
});

test("creation is rate limited per IP, and dropping the cookie does not help", async () => {
  const { env } = fresh();
  // No cookie on any request, which is exactly how a script used to get a
  // fresh visitor id and a fresh 100 link allowance every time.
  for (let i = 0; i < CREATE_LIMIT_PER_MINUTE; i++) {
    const { res } = await create(env, `burst-${i}`, { ip: "198.51.100.7" });
    assert.equal(res.status, 201, `creation ${i + 1} should be allowed`);
  }
  const blocked = await create(env, "burst-over", { ip: "198.51.100.7" });
  assert.equal(blocked.res.status, 429);
  assert.ok(Number(blocked.res.headers.get("retry-after")) >= 1);
  assert.match(blocked.data.error, /very quickly/);

  // A forged x-forwarded-for is not a new identity, because only
  // cf-connecting-ip is trusted.
  const forged = await call(env, "POST", "/api/links", {
    ip: "198.51.100.7",
    headers: { "x-forwarded-for": "1.2.3.4" },
    body: { url: "https://example.com", slug: "burst-forged" },
  });
  assert.equal(forged.status, 429);

  // Someone else on another address is unaffected.
  assert.equal((await create(env, "other-ip", { ip: "198.51.100.8" })).res.status, 201);
});

test("invalid requests do not spend the creation allowance, and the window slides", async () => {
  const { env } = fresh();
  for (let i = 0; i < CREATE_LIMIT_PER_MINUTE + 10; i++) {
    const res = await call(env, "POST", "/api/links", { ip: "198.51.100.9", body: { url: "http://127.0.0.1/", slug: `bad-${i}` } });
    assert.equal(res.status, 400);
  }
  assert.equal((await create(env, "still-allowed", { ip: "198.51.100.9" })).res.status, 201);

  const limiter = createRateLimiter(2, 1000);
  assert.equal(limiter.check("ip", 0).allowed, true);
  assert.equal(limiter.check("ip", 100).allowed, true);
  assert.equal(limiter.check("ip", 200).allowed, false);
  assert.equal(limiter.check("ip", 1001).allowed, true, "the oldest hit should have aged out");
  assert.equal(limiter.check("other", 200).allowed, true, "keys are independent");
});

test("dangerous and concealing destinations are refused", async () => {
  const { env } = fresh();
  const refused = [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "ftp://example.com/file",
    "https://trusted.example@evil.example/login",
    "https://user:pass@example.com/",
    "http://localhost/admin",
    "http://app.localhost/",
    "http://127.0.0.1/",
    "http://127.1/",
    "http://0x7f000001/",
    "http://2130706433/",
    "http://0177.0.0.1/",
    "http://10.0.0.5/",
    "http://192.168.1.1/",
    "http://172.16.0.1/",
    "http://172.31.255.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://router/",
    "http://wiki.internal/",
    "http://nas.local/",
    "https://go.avenash-kumar.com/alice-link",
    "https://go.avenash-kumar.com./alice-link",
    "https://sub.go.avenash-kumar.com/x",
    "https://bit.ly/abc",
    "https://www.tinyurl.com/abc",
    "https://t.co/abc",
    "not-a-url",
    "",
    "https://example.com/" + "a".repeat(2100),
  ];
  for (const [i, url] of refused.entries()) {
    const res = await call(env, "POST", "/api/links", { body: { url, slug: `refused-${i}` } });
    assert.equal(res.status, 400, `should refuse ${url.slice(0, 70)}`);
    assert.ok((await res.json()).error, "a refusal should say why in plain language");
  }
});

test("ordinary destinations still work, including the main site", async () => {
  const { env } = fresh();
  const allowed = [
    // The homepage's own try-it example. Blocking this domain would be a
    // self-inflicted wound, so only the shortener host itself is refused.
    "https://www.avenash-kumar.com/blog/quic-birth-of-new-protocol-in-layer4-family",
    "https://avenash-kumar.com/",
    "https://github.com/AvenashKumar/edge-url-shortener",
    "https://example.com/a/very/long/page?with=tracking&utm_source=demo",
    "https://example.com:8080/dev",
    "https://youtu.be/dQw4w9WgXcQ",
    "http://8.8.8.8/",
    "https://sub.example.co.uk/path#section",
  ];
  for (const [i, url] of allowed.entries()) {
    const res = await call(env, "POST", "/api/links", { body: { url, slug: `allowed-${i}` } });
    assert.equal(res.status, 201, `should allow ${url}: ${await res.clone().text()}`);
  }
  // A trailing dot is normalized rather than stored.
  assert.equal(validateDestination("https://example.com./x", []).url.toString(), "https://example.com/x");
});

test("redirects carry noindex and no-store, and old bad links stop redirecting", async () => {
  const { env, db } = fresh();
  await create(env, "fine");
  const redirect = await call(env, "GET", "/fine");
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(redirect.headers.get("cache-control"), "no-store");
  assert.equal((await call(env, "GET", "/no-such-link")).headers.get("x-robots-tag"), "noindex, nofollow");

  // Screened at creation is not enough on its own: these rows predate the
  // rules, and the redirect checks again on the way out.
  const insert = db.prepare("INSERT INTO links (id, slug, url, created_at, visitor_id) VALUES (?, ?, ?, ?, NULL)");
  insert.run("x1", "old-chain", "https://bit.ly/abc", Date.now());
  insert.run("x2", "old-private", "http://192.168.1.1/admin", Date.now());
  insert.run("x3", "old-loop", "https://go.avenash-kumar.com/fine", Date.now());
  for (const slug of ["old-chain", "old-private", "old-loop"]) {
    const res = await call(env, "GET", "/" + slug);
    assert.equal(res.status, 410, slug);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM clicks WHERE slug = ?").get(slug).c, 0, "no click should be recorded");
    const preview = await call(env, "GET", "/" + slug + "+");
    assert.equal(preview.status, 200);
    assert.match(await preview.text(), /no longer allows/);
  }
});

test("/:slug+ previews the destination without counting a click or showing analytics", async () => {
  const { env, db } = fresh();
  const { cookie } = await create(env, "look-first", { body: { url: "https://example.com/some/long/page?x=1" } });
  await call(env, "GET", "/look-first");
  await call(env, "GET", "/look-first");

  const preview = await call(env, "GET", "/look-first+");
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.match(preview.headers.get("content-security-policy"), /default-src 'none'/);
  const html = await preview.text();
  assert.match(html, /example\.com/);
  assert.match(html, /https:\/\/example\.com\/some\/long\/page\?x=1/);
  assert.match(html, /href="\/look-first"/, "continuing should go through the redirect, so pausing still works");
  assert.match(html, /prefers-color-scheme: dark/, "the preview should follow the reader's theme");
  assert.doesNotMatch(html, /2 clicks|click_count|Analytics/, "the preview must not expose analytics");
  assert.equal(db.prepare("SELECT click_count FROM links WHERE slug = ?").get("look-first").click_count, 2,
    "previewing is not a click");

  // A plus sign cannot be in a slug, so the preview cannot collide with a link.
  const bad = await call(env, "POST", "/api/links", { cookie, body: { url: "https://example.com", slug: "look-first+" } });
  assert.equal(bad.status, 400);

  // Paused links explain themselves and offer no way through.
  await call(env, "PATCH", "/api/links/look-first", { cookie, body: { paused: true } });
  const paused = await (await call(env, "GET", "/look-first+")).text();
  assert.match(paused, /paused/);
  assert.doesNotMatch(paused, /Continue to/);

  const missing = await call(env, "GET", "/no-such-link+");
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /does not exist/);
});

test("the preview escapes a hostile destination stored before these rules", async () => {
  const { env, db } = fresh();
  db.prepare("INSERT INTO links (id, slug, url, created_at, visitor_id) VALUES (?, ?, ?, ?, NULL)")
    .run("xss", "hostile", 'https://example.com/"><script>alert(1)</script>', Date.now());
  const html = await (await call(env, "GET", "/hostile+")).text();
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
});

test("a taken slug still says so, which is the one existence leak left", async () => {
  const { env } = fresh();
  await create(env, "taken");
  const again = await create(env, "taken", { ip: "203.0.113.12" });
  assert.equal(again.res.status, 409);
  // Documented rather than hidden: a shortener has to tell you a custom slug
  // is unavailable. What it must not do is hand over the destination, the
  // owner, or the analytics, and the tests above cover those.
  assert.doesNotMatch(JSON.stringify(again.data), /example\.com/);
});
