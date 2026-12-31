import express from "express";
import pino from "pino";
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
} from "@whiskeysockets/baileys";

const app = express();
app.use(express.json({ limit: "32kb" }));

const PORT = Number(process.env.PORT || 3001);
const API_SECRET = process.env.API_SECRET || "";
const PHONE = (process.env.WHATSAPP_PHONE || "").replace(/\D/g, "");
const AUTH_DIR = process.env.AUTH_DIR || "/data/whatsapp-auth";

if (API_SECRET.length < 32) {
  throw new Error("API_SECRET must be set to a random secret of at least 32 characters.");
}

if (!/^\d{8,15}$/.test(PHONE)) {
  throw new Error("WHATSAPP_PHONE must contain 8–15 international digits, without + or spaces.");
}

fs.mkdirSync(AUTH_DIR, { recursive: true });

let sock = null;
let connected = false;
let registered = false;
let pairingCode = null;
let pairingError = null;
let reconnectTimer = null;
let pairingTimer = null;
let starting = false;

const logger = pino({ level: "silent" });

function requireAuth(req, res, next) {
  const expected = Buffer.from(`Bearer ${API_SECRET}`);
  const actual = Buffer.from(req.get("authorization") || "");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    whatsapp: connected ? "connected" : "disconnected",
    uptime: Math.floor(process.uptime()),
  });
});

app.use("/admin", requireAuth);
app.use("/messages", requireAuth);
app.use("/news", requireAuth);

app.get("/admin/status", (_req, res) => {
  res.json({
    connected,
    registered,
    pairingCode,
    pairingError,
  });
});

async function requestPairingCode() {
  if (!sock || connected || registered) {
    throw new Error("Pairing is not available in the current connection state.");
  }
  pairingError = null;
  pairingCode = null;
  const code = await sock.requestPairingCode(PHONE);
  pairingCode = code;
  console.log("A WhatsApp pairing code is ready. Retrieve it through the protected status endpoint.");
  return code;
}

app.post("/admin/pair", async (_req, res) => {
  try {
    const code = await requestPairingCode();
    res.json({ pairingCode: code });
  } catch (error) {
    pairingError = error?.message || String(error);
    res.status(503).json({ error: "Could not create a pairing code. Check /admin/status and service logs." });
  }
});

app.get("/messages/groups", async (_req, res) => {
  try {
    if (!sock || !connected) {
      return res.status(503).json({ error: "WhatsApp is not connected." });
    }
    const groups = await sock.groupFetchAllParticipating();
    const list = Object.values(groups)
      .map((group) => ({
        id: group.id,
        subject: group.subject,
        participantCount: group.participants?.length || 0,
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject));
    res.json({ groups: list });
  } catch (error) {
    console.error("Group listing failed:", error?.message || error);
    res.status(500).json({ error: "Could not fetch groups." });
  }
});

app.post("/messages/send-group", async (req, res) => {
  try {
    const { groupId, message } = req.body || {};
    if (typeof groupId !== "string" || !groupId.endsWith("@g.us")) {
      return res.status(400).json({ error: "A valid groupId ending in @g.us is required." });
    }
    if (typeof message !== "string" || !message.trim() || message.length > 4000) {
      return res.status(400).json({ error: "Message must contain 1–4000 characters." });
    }
    if (!sock || !connected) {
      return res.status(503).json({ error: "WhatsApp is not connected." });
    }
    await sock.sendMessage(groupId, { text: message.trim() });
    res.json({ success: true });
  } catch (error) {
    console.error("Group send failed:", error?.message || error);
    res.status(500).json({ error: "Could not send the group message." });
  }
});

async function startWhatsApp() {
  if (starting) return;
  starting = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    registered = Boolean(state.creds.registered);

    const socket = makeWASocket({
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: ["NOVA NEWS", "Chrome", "1.0.0"],
    });

    sock = socket;
    socket.ev.on("creds.update", saveCreds);

    socket.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === "connecting") {
        console.log("WhatsApp connection: connecting");
      }

      if (connection === "open") {
        connected = true;
        registered = true;
        pairingCode = null;
        pairingError = null;
        console.log("WhatsApp connection: open");
      }

      if (connection === "close") {
        if (pairingTimer) {
          clearTimeout(pairingTimer);
          pairingTimer = null;
        }
        connected = false;
        pairingCode = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        console.log("WhatsApp connection closed. Status:", statusCode || "unknown");

        if (statusCode === DisconnectReason.loggedOut) {
          console.error("WhatsApp session logged out. Manual relinking is required; saved auth was not deleted.");
          return;
        }

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            starting = false;
            startWhatsApp().catch((error) => console.error("Reconnect failed:", error?.message || error));
          }, 10000);
        }
      }
    });

    if (!registered) {
      pairingTimer = setTimeout(async () => {
        try {
          await requestPairingCode();
        } catch (error) {
          pairingError = error?.message || String(error);
          console.error("Pairing code request failed:", pairingError);
        }
      }, 5000);
    }
  } finally {
    starting = false;
  }
}


const NEWS_GROUP_ID = (process.env.NOVA_NEWS_GROUP_ID || "").trim();
const NEWS_INTERVAL_MINUTES = Math.max(15, Math.min(180, Number(process.env.NEWS_INTERVAL_MINUTES || 30)));
const NEWS_STATE_FILE = process.env.NEWS_STATE_FILE || "/data/nova-news-state.json";
const NEWS_FEEDS = [
  ["العالم", "WORLD"], ["الاقتصاد", "BUSINESS"], ["التكنولوجيا", "TECHNOLOGY"],
  ["العلوم", "SCIENCE"], ["الرياضة", "SPORTS"], ["الصحة", "HEALTH"], ["الترفيه", "ENTERTAINMENT"],
].map(([label, topic]) => ({
  label,
  url: "https://news.google.com/rss/headlines/section/topic/" + topic + "?hl=ar&gl=EG&ceid=EG:ar",
}));

let newsTimer = null;
let newsBusy = false;
let lastNewsRun = null;
let lastNewsError = null;
let sentNews = new Set();

function xmlText(value = "") {
  return value.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16))).trim();
}

function xmlTag(block, tag) {
  const match = block.match(new RegExp("<" + tag + "(?:\s[^>]*)?>([\s\S]*?)</" + tag + ">", "i"));
  return match ? xmlText(match[1]) : "";
}

function parseRss(xml, category) {
  const items = [];
  const blocks = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || [];
  for (const item of blocks) {
    const title = xmlTag(item, "title");
    const link = xmlTag(item, "link") || xmlTag(item, "guid");
    const source = xmlTag(item, "source") || "مصدر إخباري";
    const parsedDate = Date.parse(xmlTag(item, "pubDate"));
    if (title && link && /^https?:\/\//i.test(link)) {
      items.push({ title, link, source, category, timestamp: Number.isFinite(parsedDate) ? parsedDate : Date.now() });
    }
  }
  return items;
}

function loadNewsState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(NEWS_STATE_FILE, "utf8"));
    if (Array.isArray(parsed.sent)) sentNews = new Set(parsed.sent.slice(-1500));
  } catch { sentNews = new Set(); }
}

function saveNewsState() {
  const temp = NEWS_STATE_FILE + ".tmp";
  fs.mkdirSync(path.dirname(NEWS_STATE_FILE), { recursive: true });
  fs.writeFileSync(temp, JSON.stringify({ sent: [...sentNews].slice(-1500), updatedAt: new Date().toISOString() }));
  fs.renameSync(temp, NEWS_STATE_FILE);
}

async function fetchNewsFeed(feed) {
  const response = await fetch(feed.url, {
    headers: { "user-agent": "NOVA-NEWS/1.0 (Arabic news digest)" },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error("News feed HTTP " + response.status);
  return parseRss(await response.text(), feed.label);
}

function formatNewsDigest(items) {
  const lines = ["🌍 *NOVA NEWS | موجز الأخبار العالمية*",
    "🕒 " + new Date().toLocaleString("ar-EG", { timeZone: "Africa/Cairo" }), ""];
  items.forEach((item, index) => {
    lines.push((index + 1) + ") *" + item.title + "*");
    lines.push("🏷️ " + item.category + " | " + item.source);
    lines.push("🔗 " + item.link, "");
  });
  lines.push("المصادر: أخبار Google والمؤسسات الإخبارية | افتح الرابط للاطلاع على الخبر الأصلي.");
  return lines.join("\n").slice(0, 3900);
}

async function runNewsCycle() {
  if (newsBusy) return { success: false, reason: "busy" };
  if (!NEWS_GROUP_ID || !NEWS_GROUP_ID.endsWith("@g.us")) return { success: false, reason: "NOVA_NEWS_GROUP_ID is not configured" };
  if (!sock || !connected) return { success: false, reason: "WhatsApp is not connected" };
  newsBusy = true;
  try {
    const results = await Promise.allSettled(NEWS_FEEDS.map(fetchNewsFeed));
    const articles = results.flatMap((r) => r.status === "fulfilled" ? r.value : []);
    const unique = new Map();
    for (const article of articles) {
      const key = article.link.split("?")[0];
      if (!sentNews.has(key) && !unique.has(key)) unique.set(key, article);
    }
    const fresh = [...unique.values()]
      .filter((a) => a.timestamp > Date.now() - 24 * 60 * 60 * 1000)
      .sort((a, b) => b.timestamp - a.timestamp).slice(0, 3);
    if (!fresh.length) {
      lastNewsRun = new Date().toISOString();
      lastNewsError = results.every((r) => r.status === "rejected") ? "All news feeds failed" : null;
      return { success: true, sent: 0, message: "No new articles" };
    }
    await sock.sendMessage(NEWS_GROUP_ID, { text: formatNewsDigest(fresh) });
    for (const article of fresh) sentNews.add(article.link.split("?")[0]);
    saveNewsState();
    lastNewsRun = new Date().toISOString();
    lastNewsError = null;
    console.log("NOVA NEWS published " + fresh.length + " new articles.");
    return { success: true, sent: fresh.length };
  } catch (error) {
    lastNewsError = error?.message || String(error);
    console.error("NOVA NEWS cycle failed:", lastNewsError);
    return { success: false, reason: "News cycle failed" };
  } finally { newsBusy = false; }
}

app.get("/news/status", (_req, res) => {
  res.json({ enabled: Boolean(NEWS_GROUP_ID), groupConfigured: Boolean(NEWS_GROUP_ID),
    intervalMinutes: NEWS_INTERVAL_MINUTES, lastRun: lastNewsRun, lastError: lastNewsError,
    connected, sentHistoryCount: sentNews.size });
});

app.post("/news/run", async (_req, res) => {
  const result = await runNewsCycle();
  res.status(result.success ? 200 : 503).json(result);
});

function startNewsScheduler() {
  loadNewsState();
  if (!NEWS_GROUP_ID) {
    console.log("NOVA NEWS scheduler is waiting for NOVA_NEWS_GROUP_ID.");
    return;
  }
  if (newsTimer) clearInterval(newsTimer);
  setTimeout(() => runNewsCycle(), 20000);
  newsTimer = setInterval(() => runNewsCycle(), NEWS_INTERVAL_MINUTES * 60 * 1000);
  console.log("NOVA NEWS scheduler enabled: every " + NEWS_INTERVAL_MINUTES + " minutes.");
}
\napp.listen(PORT, "0.0.0.0", () => {
  console.log(`NOVA NEWS WhatsApp service listening on port ${PORT}`);
  startWhatsApp().catch((error) => console.error("WhatsApp startup failed:", error?.message || error));
  startNewsScheduler();
});
