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

app.listen(PORT, "0.0.0.0", () => {
  console.log(`NOVA NEWS WhatsApp service listening on port ${PORT}`);
  startWhatsApp().catch((error) => console.error("WhatsApp startup failed:", error?.message || error));
});
