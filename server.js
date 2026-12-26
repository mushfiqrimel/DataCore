const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const cookieParser = require("cookie-parser");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const os = require("os");
const bigInt = require("big-integer");
const { TelegramClient, Api } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { NewMessage } = require("telegram/events");
const { CustomFile } = require("telegram/client/uploads");

const PORT = Number(process.env.PORT || 10000);
const API_ID = Number(process.env.API_ID || 0);
const API_HASH = (process.env.API_HASH || "").trim();
const BOT_TOKEN = (process.env.BOT_TOKEN || "").trim();
const CHANNEL_ID_RAW = (process.env.CHANNEL_ID || "").trim();
const MONGODB_URI = (process.env.MONGODB_URI || "").trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const SITE_NAME = (process.env.SITE_NAME || "DataCore").trim();

const CHANNEL_NUMERIC = CHANNEL_ID_RAW.replace(/^-100/, "").replace(/^-/, "");
const UPLOAD_DIR = path.join(os.tmpdir(), "datacore_uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "2mb" }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "public")));

// ---------- Security Helpers ----------
const ADMIN_COOKIE = "mirror_admin";
const TOKEN_KEY = crypto
  .createHash("sha256")
  .update(`${ADMIN_PASSWORD}:${BOT_TOKEN}:mirror-secret`)
  .digest();
const EXPECTED_TOKEN = crypto
  .createHmac("sha256", TOKEN_KEY)
  .update("admin-authenticated")
  .digest("hex");

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isAdmin(req) {
  if (!ADMIN_PASSWORD) return false;
  const tok = req.cookies?.[ADMIN_COOKIE];
  return typeof tok === "string" && tok.length > 0 && safeEqual(tok, EXPECTED_TOKEN);
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ error: "অ্যাডমিন লগইন প্রয়োজন।" });
  next();
}

function escRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function guessMime(name, tgMime) {
  if (tgMime && tgMime !== "application/octet-stream") return tgMime;
  const ext = path.extname(name || "").toLowerCase();
  const map = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".mov": "video/quicktime",
    ".avi": "video/x-msvideo",
    ".m4v": "video/mp4",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".txt": "text/plain; charset=utf-8",
    ".zip": "application/zip",
    ".rar": "application/vnd.rar",
    ".7z": "application/x-7z-compressed",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".ppt": "application/vnd.ms-powerpoint",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".doc": "application/msword",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return map[ext] || "application/octet-stream";
}

// ---------- MongoDB Models ----------
const configSchema = new mongoose.Schema({
  key: { type: String, unique: true, required: true },
  value: { type: String, default: "" },
});
const Config = mongoose.model("Config", configSchema);

const itemSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  type: { type: String, enum: ["folder", "file"], required: true },
  parentId: { type: mongoose.Schema.Types.ObjectId, ref: "Item", default: null, index: true },
  msgId: { type: Number, default: null },
  size: { type: Number, default: 0 },
  mimeType: { type: String, default: "application/octet-stream" },
  createdAt: { type: Date, default: Date.now },
});
itemSchema.index(
  { msgId: 1 },
  { unique: true, partialFilterExpression: { type: "file", msgId: { $type: "number" } } }
);
itemSchema.index(
  { parentId: 1, name: 1 },
  { unique: true, partialFilterExpression: { type: "folder" } }
);
const Item = mongoose.model("Item", itemSchema);

async function getConfig(key) {
  const doc = await Config.findOne({ key }).lean();
  return doc ? doc.value : null;
}

async function setConfig(key, value) {
  await Config.findOneAndUpdate(
    { key },
    { value: String(value) },
    { upsert: true, new: true }
  );
}

async function ensureFolderPath(pathStr) {
  if (!pathStr || !pathStr.trim()) return null;
  const parts = pathStr
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== "..");
  let parentId = null;
  for (const part of parts) {
    let existing = await Item.findOne({ parentId, name: part, type: "folder" });
    if (!existing) {
      try {
        existing = await Item.create({ name: part, type: "folder", parentId });
      } catch (err) {
        if (err.code === 11000) {
          existing = await Item.findOne({ parentId, name: part, type: "folder" });
        } else {
          throw err;
        }
      }
    }
    parentId = existing._id;
  }
  return parentId;
}

async function buildBreadcrumbs(folderId) {
  const crumbs = [];
  const visited = new Set();
  let cur = folderId;
  while (cur && mongoose.Types.ObjectId.isValid(cur)) {
    const key = String(cur);
    if (visited.has(key)) break;
    visited.add(key);
    const doc = await Item.findById(cur).lean();
    if (!doc || doc.type !== "folder") break;
    crumbs.unshift({ _id: doc._id, name: doc.name });
    cur = doc.parentId;
  }
  return crumbs;
}

async function folderIdToPath(folderId) {
  const crumbs = await buildBreadcrumbs(folderId);
  return "/" + crumbs.map((c) => c.name).join("/");
}

// ---------- Telegram MTProto Client ----------
let tgClient = null;
let tgReady = false;
let dbReady = false;
let channelAccessHash = null;
const mediaCache = new Map();

async function getChannelEntity() {
  if (!tgReady || !tgClient) throw new Error("Telegram client এখনো কানেক্ট হয়নি।");
  if (channelAccessHash) {
    return new Api.InputPeerChannel({
      channelId: bigInt(CHANNEL_NUMERIC),
      accessHash: bigInt(channelAccessHash),
    });
  }
  try {
    const ent = await tgClient.getInputEntity(bigInt(CHANNEL_ID_RAW));
    if (ent && ent.accessHash) {
      channelAccessHash = ent.accessHash.toString();
      await setConfig("channel_access_hash", channelAccessHash);
      return ent;
    }
    return ent;
  } catch {
    throw new Error(
      "চ্যানেলটি এখনো লিংক হয়নি। আপনার Private Telegram Channel-এ যেকোনো একটি 'ping' মেসেজ বা ফাইল পাঠালেই অটোমেটিক কানেক্ট হয়ে যাবে।"
    );
  }
}

async function getCachedMedia(msgId, forceRefresh = false) {
  const now = Date.now();
  const cached = mediaCache.get(msgId);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.media;
  }
  const entity = await getChannelEntity();
  const msgs = await tgClient.getMessages(entity, { ids: [Number(msgId)] });
  const msg = msgs?.[0];
  if (!msg || !msg.media) throw new Error("Telegram চ্যানেলে ফাইলটি পাওয়া যায়নি।");
  mediaCache.set(msgId, { media: msg.media, expiresAt: now + 15 * 60 * 1000 });
  return msg.media;
}

function extractFileInfo(msg) {
  if (!msg || !msg.media) return null;
  let name = null;
  let size = 0;
  let mimeType = "application/octet-stream";

  if (msg.document) {
    const doc = msg.document;
    size = doc.size ? Number(doc.size.toString()) : 0;
    mimeType = doc.mimeType || "application/octet-stream";
    const fnAttr = (doc.attributes || []).find(
      (a) => a instanceof Api.DocumentAttributeFilename
    );
    if (fnAttr && fnAttr.fileName) name = fnAttr.fileName;
    if (!name) {
      const ext = mimeType.includes("video")
        ? ".mp4"
        : mimeType.includes("audio")
        ? ".mp3"
        : mimeType.includes("pdf")
        ? ".pdf"
        : "";
      name = `file_${msg.id}${ext}`;
    }
    return { name, size, mimeType: guessMime(name, mimeType) };
  }

  if (msg.photo) {
    name = `photo_${msg.id}.jpg`;
    size = msg.file?.size ? Number(msg.file.size) : 0;
    return { name, size, mimeType: "image/jpeg" };
  }

  return null;
}

async function initServices() {
  if (!MONGODB_URI) {
    console.error("Missing MONGODB_URI environment variable.");
    return;
  }
  try {
    await mongoose.connect(MONGODB_URI);
    dbReady = true;
    console.log("MongoDB connected.");
  } catch (err) {
    console.error("MongoDB connection failed:", err.message);
    return;
  }

  if (!API_ID || !API_HASH || !BOT_TOKEN || !CHANNEL_NUMERIC) {
    console.error("Missing Telegram env vars (API_ID, API_HASH, BOT_TOKEN, CHANNEL_ID).");
    return;
  }

  try {
    const savedSession = (await getConfig("tg_session")) || "";
    channelAccessHash = await getConfig("channel_access_hash");

    tgClient = new TelegramClient(
      new StringSession(savedSession),
      API_ID,
      API_HASH,
      { connectionRetries: 5 }
    );

    await tgClient.connect();
    const authorized = await tgClient.isUserAuthorized();
    if (!authorized) {
      await tgClient.start({ botAuthToken: BOT_TOKEN });
    }
    await setConfig("tg_session", tgClient.session.save());
    tgReady = true;
    console.log("Telegram MTProto client ready.");

    tgClient.addEventHandler(async (event) => {
      try {
        const msg = event.message;
        if (!msg || !msg.peerId || !(msg.peerId instanceof Api.PeerChannel)) return;
        if (String(msg.peerId.channelId) !== CHANNEL_NUMERIC) return;

        const chat =
          msg.chat ||
          (await msg.getChat().catch(() => null)) ||
          (await tgClient.getEntity(msg.peerId).catch(() => null));

        if (chat && chat.accessHash && chat.accessHash.toString() !== channelAccessHash) {
          channelAccessHash = chat.accessHash.toString();
          await setConfig("channel_access_hash", channelAccessHash);
          console.log("Private storage channel linked successfully.");
        }

        const info = extractFileInfo(msg);
        if (!info) return;

        let folderPath = "/";
        const caption = (msg.message || "").trim();
        if (caption) {
          const lines = caption.split(/\r?\n/).map((l) => l.trim());
          const pathLine = lines.find((l) => l.startsWith("/"));
          if (pathLine) folderPath = pathLine;
        }

        const parentId = folderPath === "/" ? null : await ensureFolderPath(folderPath);
        await Item.create({
          name: info.name,
          type: "file",
          parentId,
          msgId: Number(msg.id),
          size: info.size,
          mimeType: info.mimeType,
        });
        console.log(`Auto-indexed: ${folderPath === "/" ? "" : folderPath}/${info.name}`);
      } catch (err) {
        if (err.code !== 11000) {
          console.error("Auto-index error:", err.message);
        }
      }
    }, new NewMessage({}));

    if (!channelAccessHash) {
      getChannelEntity().catch(() => {
        console.log("Waiting for a 'ping' message in the private channel to link accessHash...");
      });
    }
  } catch (err) {
    console.error("Telegram init failed:", err.message);
  }
}

// ---------- Upload Config ----------
const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
});

// ---------- Public Routes ----------
app.get("/health", (_req, res) => {
  res.json({ ok: true, dbReady, tgReady, channelLinked: Boolean(channelAccessHash) });
});

app.get("/api/config", (req, res) => {
  res.json({
    siteName: SITE_NAME,
    dbReady,
    tgReady,
    channelLinked: Boolean(channelAccessHash),
    isAdmin: isAdmin(req),
  });
});

app.get("/api/list", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ error: "ডেটাবেস এখনো কানেক্ট হচ্ছে..." });
    const rawParent = req.query.parentId || "";
    let parentId = null;
    if (rawParent) {
      if (!mongoose.Types.ObjectId.isValid(rawParent)) {
        return res.status(400).json({ error: "Invalid folder ID" });
      }
      parentId = new mongoose.Types.ObjectId(rawParent);
    }
    const items = await Item.find({ parentId })
      .sort({ type: -1, name: 1 })
      .lean();
    const breadcrumbs = parentId ? await buildBreadcrumbs(parentId) : [];
    res.json({ breadcrumbs, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/search", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ error: "ডেটাবেস এখনো কানেক্ট হচ্ছে..." });
    const q = String(req.query.q || "").trim();
    if (!q) return res.json({ items: [] });
    const regex = new RegExp(escRegex(q), "i");
    const items = await Item.find({ name: regex })
      .sort({ type: -1, name: 1 })
      .limit(100)
      .lean();
    const enriched = await Promise.all(
      items.map(async (it) => ({
        ...it,
        folderPath: it.parentId ? await folderIdToPath(it.parentId) : "/",
      }))
    );
    res.json({ items: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function handleMediaRequest(req, res, asDownload) {
  const id = req.params.id;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).send("Invalid file ID");
  }
  let file;
  try {
    file = await Item.findById(id).lean();
    if (!file || file.type !== "file" || !file.msgId) {
      return res.status(404).send("File not found");
    }
  } catch (err) {
    return res.status(500).send(err.message);
  }

  let closed = false;
  res.on("close", () => {
    if (!res.writableEnded) closed = true;
  });

  const serve = async (forceRefresh) => {
    const media = await getCachedMedia(file.msgId, forceRefresh);
    const totalSize = Number(file.size || 0);
    const safeAscii = file.name.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "");
    const disp = asDownload ? "attachment" : "inline";
    const mime = guessMime(file.name, file.mimeType);

    res.setHeader("Content-Type", mime);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader(
      "Content-Disposition",
      `${disp}; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`
    );

    if (totalSize <= 0) {
      res.status(200);
      const iter = tgClient.iterDownload({ file: media, requestSize: 524288 });
      for await (const chunk of iter) {
        if (closed) break;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        res.write(buf);
      }
      if (!closed) res.end();
      return;
    }

    let start = 0;
    let end = totalSize - 1;
    const range = req.headers.range;

    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m) {
        res.setHeader("Content-Range", `bytes */${totalSize}`);
        return res.status(416).end();
      }
      if (!m[1] && m[2]) {
        const suffix = parseInt(m[2], 10);
        start = Math.max(0, totalSize - suffix);
        end = totalSize - 1;
      } else {
        start = m[1] ? parseInt(m[1], 10) : 0;
        end = m[2] ? Math.min(parseInt(m[2], 10), totalSize - 1) : totalSize - 1;
      }
      if (isNaN(start) || isNaN(end) || start > end || start >= totalSize) {
        res.setHeader("Content-Range", `bytes */${totalSize}`);
        return res.status(416).end();
      }
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
    } else {
      res.status(200);
    }

    const needed = end - start + 1;
    res.setHeader("Content-Length", String(needed));

    const CHUNK = 524288;
    const alignedOffset = Math.floor(start / CHUNK) * CHUNK;
    let skip = start - alignedOffset;
    let remaining = needed;

    const iter = tgClient.iterDownload({
      file: media,
      offset: bigInt(alignedOffset),
      requestSize: CHUNK,
    });

    for await (const chunk of iter) {
      if (closed || remaining <= 0) break;
      let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (skip > 0) {
        if (buf.length <= skip) {
          skip -= buf.length;
          continue;
        }
        buf = buf.subarray(skip);
        skip = 0;
      }
      if (buf.length > remaining) buf = buf.subarray(0, remaining);
      if (!res.write(buf)) {
        await new Promise((resolve) => {
          const done = () => {
            res.removeListener("drain", done);
            res.removeListener("close", done);
            resolve();
          };
          res.once("drain", done);
          res.once("close", done);
        });
      }
      remaining -= buf.length;
    }
    if (!closed) res.end();
  };

  try {
    await serve(false);
  } catch (err) {
    if (!res.headersSent && String(err.message || "").includes("FILE_REFERENCE")) {
      try {
        await serve(true);
        return;
      } catch (retryErr) {
        return res.status(502).send(retryErr.message);
      }
    }
    if (!res.headersSent) res.status(500).send(err.message || "Streaming error");
    else if (!closed) res.end();
  }
}

app.get("/stream/:id", (req, res) => handleMediaRequest(req, res, false));
app.get("/dl/:id", (req, res) => handleMediaRequest(req, res, true));

// ---------- Admin Routes ----------
app.post("/api/admin/login", (req, res) => {
  if (!ADMIN_PASSWORD) {
    return res.status(500).json({ error: "ADMIN_PASSWORD সেট করা হয়নি।" });
  }
  const { password } = req.body || {};
  if (!password || !safeEqual(password, ADMIN_PASSWORD)) {
    return res.status(401).json({ error: "পাসওয়ার্ড ভুল হয়েছে।" });
  }
  res.cookie(ADMIN_COOKIE, EXPECTED_TOKEN, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
  res.json({ ok: true });
});

app.post("/api/admin/logout", (_req, res) => {
  res.clearCookie(ADMIN_COOKIE, { path: "/" });
  res.json({ ok: true });
});

app.post("/api/admin/folder", requireAdmin, async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim().replace(/[/\\]/g, "-");
    if (!name) return res.status(400).json({ error: "ফোল্ডারের নাম দিন।" });
    const rawParent = req.body?.parentId || null;
    const parentId =
      rawParent && mongoose.Types.ObjectId.isValid(rawParent)
        ? new mongoose.Types.ObjectId(rawParent)
        : null;
    const folder = await Item.create({ name, type: "folder", parentId });
    res.json({ item: folder });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: "এই নামে একটি ফোল্ডার ইতিমধ্যে আছে।" });
    }
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/upload", requireAdmin, upload.single("file"), async (req, res) => {
  const tempPath = req.file?.path;
  try {
    if (!req.file) return res.status(400).json({ error: "কোনো ফাইল সিলেক্ট করা হয়নি।" });
    const originalName = Buffer.from(req.file.originalname, "latin1").toString("utf8");
    const rawParent = req.body?.parentId || null;
    const parentId =
      rawParent && mongoose.Types.ObjectId.isValid(rawParent)
        ? new mongoose.Types.ObjectId(rawParent)
        : null;
    const folderPath = parentId ? await folderIdToPath(parentId) : "/";
    const entity = await getChannelEntity();
    const stat = fs.statSync(tempPath);

    const customFile = new CustomFile(originalName, stat.size, tempPath);
    const sentMsg = await tgClient.sendFile(entity, {
      file: customFile,
      forceDocument: true,
      caption: folderPath,
      workers: 4,
    });

    const mimeType = guessMime(originalName, req.file.mimetype);
    let item;
    try {
      item = await Item.create({
        name: originalName,
        type: "file",
        parentId,
        msgId: Number(sentMsg.id),
        size: stat.size,
        mimeType,
      });
    } catch (err) {
      if (err.code === 11000) {
        item = await Item.findOne({ msgId: Number(sentMsg.id) });
      } else {
        throw err;
      }
    }
    res.json({ item });
  } catch (err) {
    res.status(500).json({ error: err.message || "আপলোড ব্যর্থ হয়েছে।" });
  } finally {
    if (tempPath && fs.existsSync(tempPath)) {
      fs.unlink(tempPath, () => {});
    }
  }
});

app.patch("/api/admin/item/:id", requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid ID" });
    const name = String(req.body?.name || "").trim().replace(/[/\\]/g, "-");
    if (!name) return res.status(400).json({ error: "নতুন নাম দিন।" });
    const updated = await Item.findByIdAndUpdate(id, { name }, { new: true });
    if (!updated) return res.status(404).json({ error: "পাওয়া যায়নি।" });
    res.json({ item: updated });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: "এই নামে আরেকটি ফোল্ডার আছে।" });
    }
    res.status(500).json({ error: err.message });
  }
});

async function collectDescendants(folderId) {
  const folderIds = [folderId];
  const fileDocs = [];
  const queue = [folderId];
  while (queue.length) {
    const cur = queue.shift();
    const children = await Item.find({ parentId: cur }).lean();
    for (const ch of children) {
      if (ch.type === "folder") {
        folderIds.push(ch._id);
        queue.push(ch._id);
      } else {
        fileDocs.push(ch);
      }
    }
  }
  return { folderIds, fileDocs };
}

app.delete("/api/admin/item/:id", requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid ID" });
    const target = await Item.findById(id).lean();
    if (!target) return res.status(404).json({ error: "পাওয়া যায়নি।" });

    let msgIds = [];
    if (target.type === "file") {
      if (target.msgId) msgIds.push(target.msgId);
      await Item.deleteOne({ _id: target._id });
    } else {
      const { folderIds, fileDocs } = await collectDescendants(target._id);
      msgIds = fileDocs.map((f) => f.msgId).filter(Boolean);
      await Item.deleteMany({ _id: { $in: [...folderIds, ...fileDocs.map((f) => f._id)] } });
    }

    if (msgIds.length) {
      try {
        const entity = await getChannelEntity();
        for (let i = 0; i < msgIds.length; i += 100) {
          await tgClient.deleteMessages(entity, msgIds.slice(i, i + 100), { revoke: true });
        }
      } catch (tgErr) {
        console.warn("Could not delete Telegram message(s):", tgErr.message);
      }
      for (const m of msgIds) mediaCache.delete(m);
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fallback to SPA frontend
app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server listening on port ${PORT}`);
  initServices();
});
