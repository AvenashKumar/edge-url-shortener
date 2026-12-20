const $ = (id) => document.getElementById(id);
let currentSlug = null;
let currentDays = 7;
let currentSection = 0;
let lastStats = null;
const MY_LINKS_KEY = "go-shortener-links";

// Destinations come back from the API and go into innerHTML, so escape them
// even though the Worker only accepts http and https URLs. Belt and braces
// costs nothing here.
const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// The API answers 404 for a link that is not yours, a link made before this
// browser had a visitor cookie, and a link that does not exist. It will not
// say which, on purpose, so the message here explains the likely reasons
// instead of pretending to know.
function linkProblemMessage(status, data) {
  if (status === 429) return (data && data.error) || "Too many requests. Try again in a minute.";
  if (status === 404) return "This browser cannot manage that link. Links belong to the browser that created them, so a link made in another browser, or before you cleared cookies, will still redirect but cannot be paused, deleted, or measured here.";
  return (data && data.error) || "Something went wrong. Try again.";
}
function showLinksError(message) {
  const box = $("links-error");
  if (box) box.textContent = message || "";
}

function readMySlugs() {
  try { return JSON.parse(localStorage.getItem(MY_LINKS_KEY) || "[]"); } catch (e) { return []; }
}
function saveMyLink(entry) {
  try {
    const list = readMySlugs().filter((x) => x.slug !== entry.slug);
    list.unshift(entry);
    localStorage.setItem(MY_LINKS_KEY, JSON.stringify(list.slice(0, 100)));
  } catch (e) {}
}
function removeMyLink(slug) {
  try { localStorage.setItem(MY_LINKS_KEY, JSON.stringify(readMySlugs().filter((x) => x.slug !== slug))); } catch (e) {}
}

async function loadLinks() {
  const search = $("search").value.trim();
  const filter = $("filter").value;
  const mySlugs = readMySlugs().map((x) => x.slug);
  let links = [];
  if (mySlugs.length) {
    const res = await fetch("/api/links/lookup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slugs: mySlugs }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { showLinksError(linkProblemMessage(res.status, data)); return; }
    links = data.links || [];
  }
  // Searching used to look up any slug you typed and adopt it into this
  // dashboard. That is gone: slugs are public, so knowing one cannot be
  // enough to manage it. Search now filters your own links and nothing else.
  // To see where someone else's link goes, add a plus sign to it.
  const now = Date.now();
  const isActive = (l) => !l.paused && (!l.expires_at || l.expires_at > now) && (!l.max_clicks || l.click_count < l.max_clicks);
  $("total-links").textContent = links.length;
  $("total-clicks").textContent = links.reduce((n, l) => n + (l.click_count || 0), 0);
  $("active-links").textContent = links.filter(isActive).length;
  const q = search.toLowerCase();
  if (q) links = links.filter((l) => l.slug.toLowerCase().includes(q) || l.url.toLowerCase().includes(q));
  if (filter === "paused") links = links.filter((l) => l.paused);
  if (filter === "expired") links = links.filter((l) => l.expires_at && l.expires_at < Date.now());
  const list = $("links-list");
  if (!links.length) {
    list.innerHTML = mySlugs.length && !search && filter === "all"
      ? '<p class="muted">This browser remembers some slugs, but it cannot manage any of them. That usually means the links were created in another browser or before cookies were cleared. They still redirect for everyone. Create a new link above to manage it here.</p>'
      : '<p class="muted">No links yet in this browser. Create your first one above. Only links you create here are shown, no login needed.</p>';
    return;
  }
  list.innerHTML = links.map((l) => `
    <div class="link-row">
      <div><a class="short-link" href="${location.origin}/${esc(l.slug)}" target="_blank" rel="noreferrer">/${esc(l.slug)}</a> <span class="muted">${l.click_count} clicks</span><br>
      <a href="${esc(l.url)}" target="_blank" rel="noreferrer">${esc(l.url)}</a></div>
      <div class="link-actions">
        <button class="btn" data-copy="${location.origin}/${esc(l.slug)}">Copy</button>
        <button class="btn" data-preview="${location.origin}/${esc(l.slug)}+" title="Copy a link that shows the destination before anyone follows it">Copy preview</button>
        <button class="btn" data-stats="${l.slug}">Analytics</button>
        <button class="btn" data-pause="${l.slug}" data-paused="${l.paused ? 0 : 1}">${l.paused ? "Resume" : "Pause"}</button>
        <button class="btn" data-del="${l.slug}">Delete</button>
      </div>
    </div>`).join("");
}

document.addEventListener("click", async (e) => {
  const t = e.target.closest("button");
  if (!t) return;
  if (t.dataset.copy) { await navigator.clipboard.writeText(t.dataset.copy); t.textContent = "Copied"; setTimeout(() => t.textContent = "Copy", 1500); }
  if (t.dataset.preview) { await navigator.clipboard.writeText(t.dataset.preview); t.textContent = "Copied"; setTimeout(() => t.textContent = "Copy preview", 1500); }
  if (t.dataset.stats) { currentSlug = t.dataset.stats; loadStats(); }
  if (t.dataset.pause) {
    const res = await fetch(`/api/links/${t.dataset.pause}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ paused: t.dataset.paused === "1" }) });
    if (!res.ok) { showLinksError(linkProblemMessage(res.status, await res.json().catch(() => ({})))); return; }
    showLinksError("");
    loadLinks();
  }
  if (t.dataset.del && confirm("Delete this link?")) {
    const res = await fetch(`/api/links/${t.dataset.del}`, { method: "DELETE" });
    // Only forget the slug locally when the server really deleted it.
    // Removing it on a 404 would hide a link that is still live.
    if (!res.ok) { showLinksError(linkProblemMessage(res.status, await res.json().catch(() => ({})))); return; }
    showLinksError("");
    removeMyLink(t.dataset.del);
    loadLinks();
  }
  if (t.dataset.days) { currentDays = Number(t.dataset.days); document.querySelectorAll(".chip").forEach((c) => c.classList.remove("active")); t.classList.add("active"); loadStats(); }
});

async function loadStats() {
  if (!currentSlug) return;
  const res = await fetch(`/api/links/${currentSlug}/stats?days=${currentDays}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.link) { showLinksError(linkProblemMessage(res.status, data)); $("analytics").classList.add("hidden"); return; }
  showLinksError("");
  $("analytics").classList.remove("hidden");
  $("analytics-title").textContent = `Analytics for /${currentSlug} - ${data.link.click_count} clicks`;
  const fmtDate = (ms) => ms ? new Date(ms).toLocaleString() : "no clicks yet";
  $("analytics-summary").textContent = `First click: ${fmtDate(data.firstClickAt)} - Last click: ${fmtDate(data.lastClickAt)}`;
  drawChart(data.byDay || []);
  lastStats = data;
  renderBreakdown();
  $("analytics").scrollIntoView({ behavior: "smooth" });
}

function renderBreakdown() {
  const data = lastStats;
  if (!data) return;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const groupHtml = ([title, rows]) => `<div><h3>${title}</h3>${(rows || []).map((r) => `<p>${esc(r.k)}: <strong>${r.c}</strong></p>`).join("") || '<p class="muted">No clicks yet in this range.</p>'}</div>`;
  const sections = [
    ["Where clicks came from", [["Country", data.byCountry], ["City", data.byCity], ["Region", data.byRegion], ["Timezone", data.byTimezone]]],
    ["Devices and software", [["Device", data.byDevice], ["Device model", data.byDeviceModel], ["Operating system", data.byOs], ["Browser", data.byBrowser], ["Browser version", data.byBrowserVersion], ["Bot or human", data.byBot]]],
    ["Traffic and timing", [["Referrer domain", data.byReferrerDomain], ["Referrer", data.byReferrer], ["Hour of day (UTC)", data.byHour], ["Day of week", data.byDayOfWeek]]],
    ["Network and edge", [["Network", data.byAsn], ["Edge location", data.byColo], ["TLS version", data.byTls]]],
  ];
  const sectionTotal = (groups) => groups.reduce((n, [, rows]) => n + (rows || []).reduce((m, r) => m + r.c, 0), 0);
  if (currentSection >= sections.length) currentSection = 0;
  $("breakdown").innerHTML = `<div class="analytics-layout"><nav id="analytics-nav" class="analytics-nav" aria-label="Analytics categories">${sections.map(([title, groups], i) => `<button type="button" data-section="${i}" class="${i === currentSection ? "active" : ""}">${title}<span>${sectionTotal(groups)}</span></button>`).join("")}</nav><div class="analytics-pane" id="analytics-pane">${sections[currentSection][1].map(groupHtml).join("")}</div></div>`;
  document.querySelectorAll("#analytics-nav button").forEach((b) => b.addEventListener("click", () => {
    currentSection = Number(b.dataset.section);
    renderBreakdown();
  }));
}

function drawChart(byDay) {
  const c = $("chart"); const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  const max = Math.max(1, ...byDay.map((d) => d.c));
  ctx.fillStyle = "#4F46E5";
  byDay.forEach((d, i) => {
    const w = c.width / Math.max(1, byDay.length);
    const h = (d.c / max) * 160;
    ctx.fillRect(i * w + 8, 200 - h, w - 16, h);
    ctx.fillStyle = "#64748B"; ctx.font = "12px Manrope"; ctx.fillText(d.day.slice(5), i * w + 8, 216); ctx.fillStyle = "#4F46E5";
  });
  if (!byDay.length) { ctx.fillStyle = "#64748B"; ctx.font = "16px Manrope"; ctx.fillText("No clicks in this range yet.", 20, 100); }
}

$("create-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("form-error").textContent = "";
  const payload = { url: $("long-url").value.trim(), slug: $("slug").value.trim() || undefined, expiresAt: $("expires").value || undefined, maxClicks: $("max-clicks").value ? Number($("max-clicks").value) : undefined };
  const res = await fetch("/api/links", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const data = await res.json();
  if (!res.ok) { $("form-error").textContent = data.error || (res.status === 429 ? "You are creating links very quickly. Wait a minute and try again." : "Could not create the link."); return; }
  $("result").classList.remove("hidden");
  $("short-url").textContent = data.shortUrl;
  $("result-meta").textContent = data.url;
  if (window.QRCode) QRCode.toCanvas($("qr"), data.shortUrl, { width: 160, color: { dark: "#0F172A", light: "#ffffff" } });
  saveMyLink({ slug: data.slug, url: data.url, createdAt: data.createdAt });
  $("copy-btn").onclick = async () => { await navigator.clipboard.writeText(data.shortUrl); $("copy-btn").textContent = "Copied"; setTimeout(() => $("copy-btn").textContent = "Copy link", 1500); };
  $("open-btn").onclick = () => window.open(data.shortUrl, "_blank");
  currentSlug = data.slug;
  loadLinks();
});

$("search").addEventListener("input", loadLinks);
$("filter").addEventListener("change", loadLinks);
$("refresh").addEventListener("click", loadLinks);
document.querySelectorAll(".try-examples button").forEach((b) => b.addEventListener("click", () => {
  $("long-url").value = b.dataset.url;
  $("long-url").focus();
}));
loadLinks();
