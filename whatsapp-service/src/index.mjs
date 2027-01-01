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
let pairingReadyPromise = null;
let resolvePairingReady = null;
let reconnectTimer = null;
let lastPairingRequestAt = 0;
let starting = false;

const logger = pino({ level: "warn" });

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
  if (Date.now() - lastPairingRequestAt < 5 * 60 * 1000) {
    throw new Error("Pairing is temporarily rate-limited. Wait at least 5 minutes before trying again.");
  }
  lastPairingRequestAt = Date.now();
  if (!pairingReadyPromise) {
    throw new Error("WhatsApp pairing socket is not ready. Wait for the connection attempt and try later.");
  }
  let readyTimeout;
  try {
    await Promise.race([
      pairingReadyPromise,
      new Promise((_, reject) => {
        readyTimeout = setTimeout(() => reject(new Error("WhatsApp did not provide a pairing challenge within 25 seconds.")), 25000);
      }),
    ]);
  } finally {
    if (readyTimeout) clearTimeout(readyTimeout);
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
    pairingReadyPromise = new Promise((resolve) => { resolvePairingReady = resolve; });
    socket.ev.on("creds.update", saveCreds);

    socket.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr, loginFailure } = update;

      // Baileys requires the first QR challenge before requestPairingCode().
      if (qr && resolvePairingReady) {
        resolvePairingReady();
        resolvePairingReady = null;
      }
      if (loginFailure) {
        console.error("WhatsApp login failure:", JSON.stringify({
          kind: loginFailure.kind, reason: loginFailure.reason,
          code: loginFailure.code, message: loginFailure.message,
          expiresAt: loginFailure.expiresAt,
        }));
      }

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
        connected = false;
        pairingCode = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        console.log("WhatsApp connection closed. Status:", statusCode || "unknown");
        const closeError = lastDisconnect?.error;
        if (closeError) console.error("WhatsApp disconnect details:", closeError.message || String(closeError));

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

    // Pairing is intentionally manual to prevent repeated requests and rate limits.
  } finally {
    starting = false;
  }
}


let NEWS_GROUP_ID = (process.env.NOVA_NEWS_GROUP_ID || "").trim();
let NEWS_INTERVAL_MINUTES = 15;
const NEWS_STATE_FILE = process.env.NEWS_STATE_FILE || "/data/nova-news-state.json";
const NEWS_CONFIG_FILE = process.env.NEWS_CONFIG_FILE || "/data/nova-news-config.json";
const NEWS_IMAGE_FILE = process.env.NEWS_IMAGE_FILE || "/data/nova-news-image.jpg";
const NEWS_FEEDS = [
  ["العالم", "WORLD"], ["الاقتصاد", "BUSINESS"], ["التكنولوجيا", "TECHNOLOGY"],
  ["العلوم", "SCIENCE"], ["الرياضة", "SPORTS"], ["الصحة", "HEALTH"], ["الترفيه", "ENTERTAINMENT"],
].map(([label, topic]) => ({
  label,
  url: "https://news.google.com/rss/headlines/section/topic/" + topic + "?hl=ar&gl=EG&ceid=EG:ar",
}));

let newsTimer = null;
let newsBusy = false;
let newsPaused = false;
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
  const match = block.match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i"));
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
      const mediaMatch = item.match(/<(?:media:content|media:thumbnail|enclosure)\b[^>]*\burl=["']([^"']+)["'][^>]*>/i);
      const image = mediaMatch ? xmlText(mediaMatch[1]) : "";
      items.push({ title, link, source, category, image, timestamp: Number.isFinite(parsedDate) ? parsedDate : Date.now() });
    }
  }
  return items;
}

function loadNewsState() {
  try {
    const config = JSON.parse(fs.readFileSync(NEWS_CONFIG_FILE, "utf8"));
    if (!NEWS_GROUP_ID && typeof config.groupId === "string" && config.groupId.endsWith("@g.us")) NEWS_GROUP_ID = config.groupId;
    if (Number.isInteger(config.intervalMinutes) && config.intervalMinutes >= 1 && config.intervalMinutes <= 1440) {
      NEWS_INTERVAL_MINUTES = config.intervalMinutes;
    }
  } catch {}
  try {
    const parsed = JSON.parse(fs.readFileSync(NEWS_STATE_FILE, "utf8"));
    if (Array.isArray(parsed.sent)) sentNews = new Set(parsed.sent.slice(-1500));
  } catch { sentNews = new Set(); }
}

function saveNewsConfig() {
  fs.mkdirSync(path.dirname(NEWS_CONFIG_FILE), { recursive: true });
  const config = { groupId: NEWS_GROUP_ID, intervalMinutes: NEWS_INTERVAL_MINUTES, updatedAt: new Date().toISOString() };
  const temp = NEWS_CONFIG_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(config));
  fs.renameSync(temp, NEWS_CONFIG_FILE);
}

function applyNewsInterval(minutes) {
  NEWS_INTERVAL_MINUTES = minutes;
  saveNewsConfig();
  if (newsTimer) clearInterval(newsTimer);
  newsTimer = setInterval(() => runNewsCycle(), NEWS_INTERVAL_MINUTES * 60 * 1000);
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

async function getArticleImage(article) {
  if (article.image && /^https?:\/\//i.test(article.image)) return article.image;
  try {
    const response = await fetch(article.link, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; NOVA-NEWS/1.0)" },
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return "";
    const html = (await response.text()).slice(0, 700000);
    const match = html.match(/<meta[^>]+(?:property|name)=["']og:image["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:image["']/i)
      || html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i);
    if (!match) return "";
    const imageUrl = new URL(match[1], response.url).toString();
    return /^https?:\/\//i.test(imageUrl) ? imageUrl : "";
  } catch { return ""; }
}

async function shortenNewsLink(link) {
  try {
    const response = await fetch("https://is.gd/create.php?format=simple&url=" + encodeURIComponent(link), {
      signal: AbortSignal.timeout(8000),
    });
    const shortUrl = (await response.text()).trim();
    if (response.ok && /^https?:\/\/is.gd\//i.test(shortUrl)) return shortUrl;
  } catch {}
  return link;
}

function formatNewsCaption(item, shortLink) {
  return "🌍 *NOVA NEWS*\n\n📰 *" + item.title + "*\n\n🏷️ " + item.category +
    "\n🗞️ المصدر: " + item.source + "\n🔗 " + shortLink +
    "\n\n🌐 أخبار العالم بين يديك";
}

async function runNewsCycle() {
  if (newsPaused) return { success: false, reason: "paused" };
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
      .sort((a, b) => b.timestamp - a.timestamp);
    if (!fresh.length) {
      lastNewsRun = new Date().toISOString();
      lastNewsError = results.every((r) => r.status === "rejected") ? "All news feeds failed" : null;
      return { success: true, sent: 0, message: "No new articles" };
    }
    let sentCount = 0;
    for (const article of fresh) {
      if (!fs.existsSync(NEWS_IMAGE_FILE)) {
        lastNewsError = "NOVA NEWS fixed image has not been uploaded through Telegram yet.";
        console.warn(lastNewsError);
        return { success: false, reason: "لم يتم تعيين الصورة الثابتة بعد. أرسل صورة إلى بوت التحكم أولاً." };
      }
      const shortLink = await shortenNewsLink(article.link);
      const caption = formatNewsCaption(article, shortLink);
      try {
        await sock.sendMessage(NEWS_GROUP_ID, { image: fs.readFileSync(NEWS_IMAGE_FILE), caption });
      } catch (imageError) {
        console.warn("NOVA NEWS skipped article because its image could not be sent:", imageError?.message || imageError);
        continue;
      }
      sentNews.add(article.link.split("?")[0]);
      sentCount++;
      break;
    }
    saveNewsState();
    lastNewsRun = new Date().toISOString();
    lastNewsError = null;
    console.log("NOVA NEWS published " + sentCount + " articles with image lookup.");
    return { success: true, sent: sentCount };
  } catch (error) {
    lastNewsError = error?.message || String(error);
    console.error("NOVA NEWS cycle failed:", lastNewsError);
    return { success: false, reason: "News cycle failed" };
  } finally { newsBusy = false; }
}

app.get("/news/status", (_req, res) => {
  res.json({ enabled: Boolean(NEWS_GROUP_ID) && !newsPaused, paused: newsPaused, groupConfigured: Boolean(NEWS_GROUP_ID),
    intervalMinutes: NEWS_INTERVAL_MINUTES, lastRun: lastNewsRun, lastError: lastNewsError,
    connected, sentHistoryCount: sentNews.size });
});

app.post("/news/run", async (_req, res) => {
  const result = await runNewsCycle();
  res.status(result.success ? 200 : 503).json(result);
});


// Telegram control bot. Only explicitly listed Telegram user IDs can issue commands.
const TELEGRAM_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TELEGRAM_ADMIN_IDS = new Set((process.env.TELEGRAM_ADMIN_IDS || "").split(",").map((v) => v.trim()).filter(Boolean));
let telegramOffset = 0;
let telegramBackoff = 3000;
let telegramLoopStarted = false;

async function telegramCall(method, payload = {}) {
  if (!TELEGRAM_TOKEN) throw new Error("Telegram bot token is not configured.");
  const response = await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(35000),
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error("Telegram API request failed (" + method + ").");
  return data.result;
}

async function telegramSend(chatId, message) {
  return telegramCall("sendMessage", { chat_id: chatId, text: message, disable_web_page_preview: true });
}

async function handleTelegramUpdate(update) {
  const msg = update.message;
  if (!msg || msg.chat?.type !== "private") return;
  const userId = String(msg.from?.id || "");
  const chatId = msg.chat.id;
  if (!TELEGRAM_ADMIN_IDS.has(userId)) {
    await telegramSend(chatId, "⛔ غير مصرح لك باستخدام لوحة تحكم NOVA NEWS.");
    return;
  }

  if (Array.isArray(msg.photo) && msg.photo.length) {
    try {
      const photo = msg.photo[msg.photo.length - 1];
      const file = await telegramCall("getFile", { file_id: photo.file_id });
      if (!file.file_path) throw new Error("Telegram لم يُرجع مسار الصورة.");
      const response = await fetch("https://api.telegram.org/file/bot" + TELEGRAM_TOKEN + "/" + file.file_path, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error("تعذر تنزيل الصورة من تيليجرام.");
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new Error("الصورة فارغة أو أكبر من 10 ميجابايت.");
      fs.mkdirSync(path.dirname(NEWS_IMAGE_FILE), { recursive: true });
      fs.writeFileSync(NEWS_IMAGE_FILE, bytes);
      await telegramSend(chatId, "✅ تم حفظ الصورة الثابتة لـ NOVA NEWS. ستُرفق تلقائياً بكل خبر قادم.");
    } catch (error) {
      await telegramSend(chatId, "❌ تعذر حفظ الصورة: " + (error?.message || "خطأ غير معروف"));
    }
    return;
  }
  if (typeof msg.text !== "string") return;

  const [command, ...args] = msg.text.trim().split(/\s+/);
  let reply;
  switch ((command || "").split("@")[0].toLowerCase()) {
    case "/start":
      reply = "مرحباً بك في NOVA NEWS CONTROL 👋\n\n/status — حالة الخدمة\n/sendnow — إرسال الأخبار الآن\n/pause — إيقاف النشر الدوري\n/resume — استئناف النشر\n/groups — عرض مجموعات واتساب\n/setgroup <معرّف المجموعة> — تحديد مجموعة الأخبار\n/setinterval <دقائق> — تغيير مدة النشر (1 إلى 1440 دقيقة)\n/pair — طلب رمز ربط واتساب (عند الحاجة)\nأرسل صورة في الخاص لتعيين صورة الأخبار الثابتة.";
      break;
    case "/status":
      reply = "📊 NOVA NEWS STATUS\nواتساب: " + (connected ? "متصل ✅" : "غير متصل ❌") +
        "\nالحساب مسجل: " + (registered ? "نعم" : "لا") +
        "\nمجموعة الأخبار: " + (NEWS_GROUP_ID || "غير محددة") +
        "\nالنشر الدوري: " + (newsPaused ? "متوقف مؤقتاً" : "مفعّل") +
        "\nالفاصل: " + NEWS_INTERVAL_MINUTES + " دقيقة" +
        "\nآخر تشغيل: " + (lastNewsRun || "لم يعمل بعد") +
        "\nآخر خطأ: " + (lastNewsError || "لا يوجد");
      break;
    case "/sendnow": {
      const result = await runNewsCycle();
      reply = result.success ? "✅ اكتملت دورة الأخبار. عدد الأخبار المرسلة: " + (result.sent ?? 0) : "⚠️ تعذر الإرسال: " + result.reason;
      break;
    }
    case "/setinterval": {
      const minutes = Number(args[0]);
      if (!/^\\d+$/.test(args[0] || "") || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
        reply = "⚠️ أرسل مدة صحيحة من 1 إلى 1440 دقيقة. مثال:\\n/setinterval 15";
        break;
      }
      try {
        applyNewsInterval(minutes);
        reply = "✅ تم تغيير مدة النشر وحفظها: خبر واحد كل " + minutes + " دقيقة.";
        console.log("NOVA NEWS interval updated to " + minutes + " minutes.");
      } catch (error) {
        reply = "❌ تعذر حفظ مدة النشر: " + (error?.message || String(error));
      }
      break;
    }
    case "/pause":
      newsPaused = true;
      reply = "⏸️ تم إيقاف النشر الدوري مؤقتاً. يمكنك استخدام /resume لاستئنافه.";
      break;
    case "/resume":
      newsPaused = false;
      reply = "▶️ تم استئناف النشر الدوري.";
      break;
    case "/groups": {
      if (!sock || !connected) { reply = "⚠️ واتساب غير متصل حالياً."; break; }
      const groups = await sock.groupFetchAllParticipating();
      const list = Object.values(groups).sort((a, b) => (a.subject || "").localeCompare(b.subject || ""));
      reply = list.length ? "👥 مجموعات واتساب:\n" + list.map((g) => (g.subject || "مجموعة دون اسم") + "\n" + g.id).join("\n\n") : "لم يتم العثور على مجموعات.";
      if (reply.length > 3900) reply = reply.slice(0, 3900) + "\n…";
      break;
    }
    case "/setgroup": {
      const groupId = (args[0] || "").trim();
      if (!/^\d+(?:-\d+)?@g\.us$/.test(groupId)) {
        reply = "أرسل معرّف المجموعة كاملاً بعد الأمر، ويجب أن ينتهي بـ @g.us. مثال:\n/setgroup 123456789-123456@g.us";
        break;
      }
      try {
        fs.mkdirSync(path.dirname(NEWS_CONFIG_FILE), { recursive: true });
        NEWS_GROUP_ID = groupId;
        saveNewsConfig();
        process.env.NOVA_NEWS_GROUP_ID = groupId;
        reply = "✅ تم تعيين مجموعة الأخبار وحفظها بشكل دائم على مساحة بيانات الخدمة.";
        console.log("NOVA NEWS group configuration saved.");
      } catch (error) {
        reply = "❌ تعذر حفظ مجموعة الأخبار: " + (error?.message || String(error));
        console.error("NOVA NEWS group configuration save failed:", error);
      }
      break;
    }
    case "/pair": {
      if (registered || connected) { reply = "ℹ️ حساب واتساب مسجل أو متصل بالفعل؛ لا حاجة لرمز اقتران."; break; }
      try {
        const code = await requestPairingCode();
        reply = "🔐 رمز ربط واتساب الخاص بك:\n" + code + "\n\nأدخله في واتساب من الأجهزة المرتبطة. لا تشاركه مع أي شخص.";
      } catch (error) {
        reply = "⚠️ تعذر طلب رمز الربط: " + (error?.message || "خطأ غير معروف");
      }
      break;
    }
    default:
      reply = "أمر غير معروف. أرسل /start لعرض الأوامر.";
  }
  await telegramSend(chatId, reply);
}

async function startTelegramBot() {
  if (!TELEGRAM_TOKEN || telegramLoopStarted) return;
  if (!TELEGRAM_ADMIN_IDS.size) {
    console.error("Telegram bot is disabled: TELEGRAM_ADMIN_IDS is empty.");
    return;
  }
  telegramLoopStarted = true;
  console.log("NOVA NEWS Telegram control bot is starting.");
  while (true) {
    try {
      const updates = await telegramCall("getUpdates", { offset: telegramOffset, timeout: 25, allowed_updates: ["message"] });
      telegramBackoff = 3000;
      for (const update of updates) {
        telegramOffset = update.update_id + 1;
        try { await handleTelegramUpdate(update); }
        catch (error) { console.error("Telegram update handling failed:", error?.message || error); }
      }
    } catch (error) {
      console.error("Telegram polling temporarily failed:", error?.message || error);
      await new Promise((resolve) => setTimeout(resolve, telegramBackoff));
      telegramBackoff = Math.min(30000, telegramBackoff * 2);
    }
  }
}

function startNewsScheduler() {
  loadNewsState();
  if (newsTimer) clearInterval(newsTimer);
  if (NEWS_GROUP_ID) setTimeout(() => runNewsCycle(), 20000);
  else console.log("NOVA NEWS scheduler is waiting for NOVA_NEWS_GROUP_ID.");
  newsTimer = setInterval(() => runNewsCycle(), NEWS_INTERVAL_MINUTES * 60 * 1000);
  if (NEWS_GROUP_ID) console.log("NOVA NEWS scheduler enabled: every " + NEWS_INTERVAL_MINUTES + " minutes.");
}
app.listen(PORT, "0.0.0.0", () => {
  console.log(`NOVA NEWS WhatsApp service listening on port ${PORT}`);
  startWhatsApp().catch((error) => console.error("WhatsApp startup failed:", error?.message || error));
  startNewsScheduler();
  startTelegramBot().catch(() => console.error("Telegram bot stopped unexpectedly."));
});
