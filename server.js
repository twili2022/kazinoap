const express = require("express");
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || "9041663163:AAHbNVhF8CgKZNHy2AoyTZrC75dhQvILRCY";

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "www")));

const usersByTgId = new Map();
const tgIdByPhone = new Map();
const pendingCodes = new Map();

async function tgApi(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return res.json();
}

function generateUniquePhone() {
  let phone;
  do {
    const num = String(Math.floor(1000000 + Math.random() * 9000000));
    phone = `+999 ${num.slice(0, 3)} ${num.slice(3, 5)} ${num.slice(5)}`;
  } while (tgIdByPhone.has(phone));
  return phone;
}

let lastUpdateId = 0;
async function pollBot() {
  try {
    const data = await tgApi("getUpdates", { offset: lastUpdateId + 1, timeout: 25 });
    if (data.ok && Array.isArray(data.result)) {
      for (const upd of data.result) {
        lastUpdateId = upd.update_id;
        const msg = upd.message;
        if (!msg?.chat?.id) continue;

        const chatId = msg.chat.id;
        const text = (msg.text || "").trim();
        const firstName = msg.from?.first_name || "User";

        if (text === "/start") {
          let user = usersByTgId.get(chatId);
          if (!user) {
            const phone = generateUniquePhone();
            user = { phone, name: firstName };
            usersByTgId.set(chatId, user);
            tgIdByPhone.set(phone, chatId);
          }
          await tgApi("sendMessage", {
            chat_id: chatId,
            text: `Привет, ${user.name}!\n\nТвой индивидуальный номер для входа в мессенджер:\n${user.phone}\n\nВведи его в приложении — код подтверждения придёт сюда.`
          });
        }
      }
    }
  } catch (e) {
    console.error("Ошибка polling бота:", e.message);
  }
  setTimeout(pollBot, 500);
}
pollBot();

app.post("/api/request-code", async (req, res) => {
  const phone = (req.body?.phone || "").trim();
  const tgId = tgIdByPhone.get(phone);

  if (!tgId) {
    return res.status(404).json({ ok: false, error: "Номер не найден. Напиши /start боту." });
  }

  const code = String(Math.floor(10000 + Math.random() * 90000));
  pendingCodes.set(phone, { code, expiresAt: Date.now() + 5 * 60 * 1000 });

  await tgApi("sendMessage", {
    chat_id: tgId,
    text: `Код для входа в мессенджер: ${code}\nНикому не сообщай его.`
  });

  res.json({ ok: true });
});

app.post("/api/verify-code", (req, res) => {
  const phone = (req.body?.phone || "").trim();
  const code = (req.body?.code || "").trim();
  const entry = pendingCodes.get(phone);

  if (!entry || Date.now() > entry.expiresAt || entry.code !== code) {
    return res.status(401).json({ ok: false, error: "Неверный или просроченный код." });
  }

  pendingCodes.delete(phone);
  const tgId = tgIdByPhone.get(phone);
  const user = usersByTgId.get(tgId);
  res.json({ ok: true, user });
});

io.on("connection", (socket) => {
  socket.on("chat:message", (payload) => {
    if (!payload?.text?.trim() && !payload?.file) return;
    io.emit("chat:message", {
      id: Date.now(),
      sender: payload.sender || "Аноним",
      phone: payload.phone || "",
      text: (payload.text || "").trim(),
      file: payload.file || null,
      time: new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })
    });
  });
});

server.listen(PORT, () => {
  console.log(`Сервер запущен на порту ${PORT}`);
});

