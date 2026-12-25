import { config } from "./qr-config.js";

const platformHosts = { tiktok: ["tiktok.com", "www.tiktok.com"], whatnot: ["whatnot.com", "www.whatnot.com"] };
export function destination(value, kind) {
  if (typeof value !== "string") return null;
  if (kind === "shop" && value === "/") return value;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    if (kind === "shop") return url.href;
    return platformHosts[kind]?.includes(url.hostname) ? url.href : null;
  } catch { return null; }
}

export function upcomingLives(items, now = Date.now()) {
  return items.filter(item => item && typeof item.title === "string" && item.title.trim() &&
    ["TikTok", "Whatnot"].includes(item.platform) &&
    typeof item.startsAt === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(item.startsAt) &&
    Number.isFinite(Date.parse(item.startsAt)) && Date.parse(item.startsAt) >= now)
    .sort((a,b) => Date.parse(a.startsAt)-Date.parse(b.startsAt));
}

function measure(event) {
  if (!config.ready || !config.analytics || location.origin !== config.canonicalOrigin ||
    navigator.globalPrivacyControl === true || navigator.doNotTrack === "1" || window.doNotTrack === "1") return;
  // No cookies, referrer, identifier, or user attributes in the event.
  void fetch("/api/qr-analytics", {
    method: "POST", credentials: "omit", cache: "no-store", keepalive: true,
    referrerPolicy: "no-referrer", headers: { "Content-Type": "text/plain" }, body: event
  }).catch(() => {});
}

function init() {
  for (const kind of ["shop","tiktok","whatnot"]) {
    const link = document.getElementById(kind);
    const href = destination(config[kind], kind);
    if (href) {
      link.href = href;
      link.removeAttribute("aria-disabled");
      link.rel = "noreferrer";
      link.addEventListener("click", () => measure("click_" + kind));
    } else {
      link.removeAttribute("href");
      link.setAttribute("aria-disabled", "true");
      link.querySelector("small").textContent = "Lien bientôt disponible";
    }
  }
  const lives = upcomingLives(config.upcoming);
  const list = document.getElementById("schedule-list");
  const formatter = new Intl.DateTimeFormat("fr-FR", { dateStyle:"full", timeStyle:"short", timeZone:"Europe/Paris" });
  for (const live of lives) {
    const li = document.createElement("li"), title = document.createElement("strong"), time = document.createElement("time");
    title.textContent = live.title + " · " + live.platform;
    time.dateTime = live.startsAt;
    time.textContent = formatter.format(new Date(live.startsAt)) + " (heure de Paris)";
    li.append(title,time); list.append(li);
  }
  if (lives.length) {
    document.getElementById("schedule-empty").hidden = true;
    list.hidden = false;
  }
  measure("view");
}
if (typeof document !== "undefined") init();
