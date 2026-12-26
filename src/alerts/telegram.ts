// Telegram Bot API: sending alerts, and the bot's own chat (/start <code> links an account, /stop unlinks).
// Long polling, so it needs no public URL. Only one process may poll a bot token: a second one gets 409.

import { withDeadline } from "../utils/fetch.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
export const telegramEnabled = !!TOKEN;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class TelegramError extends Error {
  constructor(public code: number, description: string) { super(`Telegram ${code}: ${description}`); }
}

// The token is part of the URL, so errors are rebuilt without it rather than passed on
async function call<T>(method: string, body: object = {}, timeoutMs = 15_000): Promise<T> {
  let status: number;
  let json: { ok?: boolean; result?: T; description?: string };
  try {
    [status, json] = await withDeadline(timeoutMs, async (signal) => {
      const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      return [res.status, await res.json().catch(() => ({}))];
    });
  } catch (e) {
    throw new Error(`Telegram ${method} failed: ${(e as Error).name}`);
  }
  if (!json.ok) throw new TelegramError(status, json.description ?? "error");
  return json.result as T;
}

let username: string | null = null;
export async function botUsername(): Promise<string> {
  return (username ??= (await call<{ username: string }>("getMe")).username);
}

export const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// "blocked": the user blocked the bot or deleted the chat, so stop sending to it
export async function sendTelegram(chatId: number, html: string): Promise<"ok" | "blocked" | "failed"> {
  try {
    await call("sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    return "ok";
  } catch (e) {
    // 400 also covers a malformed message, which must not unlink anyone: only "chat not found" means gone
    if (e instanceof TelegramError && (e.code === 403 || /chat not found/i.test(e.message))) return "blocked";
    console.warn(`[telegram] send failed: ${(e as Error).message}`);
    return "failed";
  }
}

interface Update { update_id: number; message?: { chat: { id: number }; text?: string } }

// Answers every message the bot receives; handle() returns the reply
export function startTelegramBot(handle: (text: string, chatId: number) => string): void {
  if (!telegramEnabled) return;
  let offset = 0;
  let warnedConflict = false;
  (async () => {
    for (;;) {
      try {
        const updates = await call<Update[]>("getUpdates", { offset, timeout: 50, allowed_updates: ["message"] }, 65_000);
        for (const u of updates) {
          offset = u.update_id + 1;
          if (u.message?.text) await sendTelegram(u.message.chat.id, handle(u.message.text.trim(), u.message.chat.id));
        }
      } catch (e) {
        if (e instanceof TelegramError && e.code === 409) {
          if (!warnedConflict) console.warn("[telegram] another process is polling this bot token; retrying every 30s");
          warnedConflict = true;
          await sleep(30_000);
        } else {
          console.warn(`[telegram] ${(e as Error).message}`);
          await sleep(5_000);
        }
      }
    }
  })();
}
