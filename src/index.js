// FamilyToDoListBot — Cloudflare Worker. Stateless group to-do-list bot.
//
// The bot serves group chats, and the *pinned list message is the only memory* —
// read back with getChat, recognised by author (the bot's own id) + format.
// Telegram POSTs each update to this Worker's fetch handler (a webhook).

const LIST_HEADER = "📝 ToDo List:";
const ITEM_PREFIX = "✅ "; // button-label prefix; items live in the inline keyboard, not the text
const EMPTY_HINT = "(empty — type an item to add it)";

// Shown on each message while the bot lacks Pin+Delete admin (and on initial add).
const ADMIN_NUDGE =
  "👋 To start the to-do list, please make me an admin with two rights: Pin Messages and Delete Messages.";

// Reply to any private-chat message — the bot only works in groups.
const DM_HELP = `👋 I'm a shared to-do list for group chats. Here's how to use me:

1. Create a group with the people you want to share the list with — e.g. "My Family Shopping List".
2. Add me to it and make me an admin of this group. I only need 2 rights — Pin Messages and Delete Messages; the rest can be disabled.
3. Send a message with a to-do item (one item per message) — the list is created automatically. Tap an item to remove it.

🔒 Your to-do items aren't stored anywhere — they live only in the pinned list in your group.`;

// --- Telegram API ---------------------------------------------------------

async function tg(token, method, params) {
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  return resp.json();
}

async function sendMessage(token, chatId, text, replyMarkup = null, silent = false) {
  const params = { chat_id: chatId, text };
  if (replyMarkup) params.reply_markup = replyMarkup;
  if (silent) params.disable_notification = true;
  const r = await tg(token, "sendMessage", params);
  return r.result; // the sent Message (we need its message_id)
}

async function deleteMessage(token, chatId, messageId) {
  // Best-effort — a gone/too-old message just fails quietly.
  await tg(token, "deleteMessage", { chat_id: chatId, message_id: messageId });
}

async function pinMessage(token, chatId, messageId) {
  await tg(token, "pinChatMessage", { chat_id: chatId, message_id: messageId, disable_notification: true });
}

async function getChat(token, chatId) {
  const r = await tg(token, "getChat", { chat_id: chatId });
  return r.result;
}

async function getMyMember(token, chatId, botId) {
  // The bot's own ChatMember in this chat — used to check Pin+Delete admin rights.
  const r = await tg(token, "getChatMember", { chat_id: chatId, user_id: botId });
  return r.result;
}

async function answerCallback(token, callbackId, text = "") {
  const params = { callback_query_id: callbackId };
  if (text) params.text = text;
  await tg(token, "answerCallbackQuery", params);
}

// --- List encoding (the stateless round-trip) ------------------------------

function renderList(items) {
  // Buttons-only layout: the message TEXT is just the header (plus a hint when
  // empty). The items themselves live as one tap-to-remove button per row, and
  // the button labels are the bot's source of truth — read back via parseList.
  const text = items.length ? LIST_HEADER : `${LIST_HEADER}\n${EMPTY_HINT}`;
  const rows = items.map((item, i) => [{ text: ITEM_PREFIX + item, callback_data: `rm:${i}` }]);
  return { text, reply_markup: { inline_keyboard: rows } };
}

function parseList(message) {
  // Items are the inline-keyboard button labels (one item per row), minus the prefix.
  const rows = (message && message.reply_markup && message.reply_markup.inline_keyboard) || [];
  return rows
    .map((row) => row[0])
    .filter((btn) => btn && typeof btn.text === "string" && btn.text.startsWith(ITEM_PREFIX))
    .map((btn) => btn.text.slice(ITEM_PREFIX.length));
}

function isOurList(message, botId) {
  return !!(
    message &&
    message.from &&
    message.from.id === botId &&
    (message.text || "").startsWith(LIST_HEADER)
  );
}

async function readActiveList(token, chatId, botId) {
  const chat = await getChat(token, chatId);
  const pinned = chat && chat.pinned_message;
  if (isOurList(pinned, botId)) {
    return { items: parseList(pinned), messageId: pinned.message_id };
  }
  return { items: null, messageId: null }; // group not activated
}

async function rebuildList(token, chatId, items, oldMessageId) {
  // Delete the old list, send a fresh one at the bottom, pin it. The "pinned a
  // message" service line is cleaned up when its own update arrives (see handleUpdate).
  if (oldMessageId != null) await deleteMessage(token, chatId, oldMessageId);
  const { text, reply_markup } = renderList(items);
  const msg = await sendMessage(token, chatId, text, reply_markup, true);
  if (msg) await pinMessage(token, chatId, msg.message_id);
}

// --- Logging (metadata only — no item text, no list contents) --------------

// One compact line per meaningful event: event type + chat name + caller +
// optional list count. Live in `wrangler tail`; searchable for a few days when
// [observability] is enabled in wrangler.toml. Deliberately omits item text and
// list contents so the log never becomes a transcript of the family's list.
function logEvent(event, chat, name, extra = "") {
  const title = (chat && (chat.title || chat.id)) || "?";
  console.log(`[${event}] chat="${title}" by=${name || "?"}${extra}`);
}

// --- Handlers --------------------------------------------------------------

async function handleActivate(env, message, botId) {
  const token = env.BOT_TOKEN;
  const chatId = message.chat.id;
  const name = (message.from && message.from.first_name) || "Someone";

  // The group auto-activates when the bot is made a Pin+Delete admin (see
  // handleMyChatMember), so /activate is just a manual "rebuild the list".

  const { items, messageId } = await readActiveList(token, chatId, botId);
  await rebuildList(token, chatId, items || [], messageId);
  logEvent("activate ok", message.chat, name);
}

// Telegram tells us (via my_chat_member) whenever the bot's own membership/rights
// in a chat change. We use it to auto-create the list once the bot is a usable
// admin — no command needed — and to nudge for rights when it isn't one yet.
function isUsableAdmin(member) {
  return !!(
    member &&
    member.status === "administrator" &&
    member.can_pin_messages === true &&
    member.can_delete_messages === true
  );
}

async function handleMyChatMember(env, mcm, botId) {
  const token = env.BOT_TOKEN;
  const chat = mcm.chat;
  if (!chat || (chat.type !== "group" && chat.type !== "supergroup")) return;

  if (isUsableAdmin(mcm.new_chat_member)) {
    // The bot can pin & delete now → create the list if the group has none yet.
    const { items } = await readActiveList(token, chat.id, botId);
    if (items === null) {
      await rebuildList(token, chat.id, [], null);
      logEvent("auto-activate");
    }
    return;
  }

  // Not (yet) a Pin+Delete admin. Nudge ONLY on the initial add (was not in the
  // chat → now is). Promotion steps are member/admin transitions, which we skip
  // here so a single promotion can't trigger a second nudge (the typed-message
  // path in handleAdd still reminds afterwards).
  const oldStatus = mcm.old_chat_member && mcm.old_chat_member.status;
  if (oldStatus === "left" || oldStatus === "kicked") {
    await sendMessage(token, chat.id, ADMIN_NUDGE);
    logEvent("nudge (need admin)", chat, "bot");
  }
}

async function handleAdd(env, message, botId) {
  const token = env.BOT_TOKEN;
  const chatId = message.chat.id;
  const item = (message.text || "").trim().replace(/\s+/g, " "); // collapse whitespace
  if (!item) return;
  const name = (message.from && message.from.first_name) || "Someone";

  let { items, messageId } = await readActiveList(token, chatId, botId);
  if (items === null) {
    // No list yet — wake up on this message. But we can only pin/delete (and so
    // run at all) as a Pin+Delete admin; if we're not one, remind and stop.
    if (!isUsableAdmin(await getMyMember(token, chatId, botId))) {
      await sendMessage(token, chatId, ADMIN_NUDGE);
      logEvent("nudge (need admin)", message.chat, name);
      return;
    }
    items = [];      // start a fresh list...
    messageId = null; // ...nothing to delete yet
  }

  items.push(item); // the message itself becomes the first/next item (no "added" note)
  await rebuildList(token, chatId, items, messageId);
  logEvent("add", message.chat, name, ` list=${items.length} items`);
}

async function handleRemove(env, callback) {
  const token = env.BOT_TOKEN;
  const callbackId = callback.id;
  const message = callback.message || {};
  const chatId = message.chat && message.chat.id;
  const data = callback.data || "";
  if (chatId == null || !data.startsWith("rm:")) {
    await answerCallback(token, callbackId);
    return;
  }
  // The tapped message is the current list — read items straight from its buttons.
  const items = parseList(message);
  const raw = data.slice(3);
  const index = /^\d+$/.test(raw) ? parseInt(raw, 10) : -1;
  let removed = null;
  if (index >= 0 && index < items.length) removed = items.splice(index, 1)[0];
  const name = (callback.from && callback.from.first_name) || "Someone";
  if (removed !== null) await sendMessage(token, chatId, `🗑 ${name} removed: ${removed}`, null, true);
  await rebuildList(token, chatId, items, message.message_id);
  await answerCallback(token, callbackId, removed !== null ? `Removed ${removed}` : "");
  if (removed !== null) logEvent("remove", message.chat, name, ` list=${items.length} items`);
}

async function handleUpdate(env, update, botId) {
  const token = env.BOT_TOKEN;

  // The bot was added/promoted/demoted somewhere → maybe auto-activate or nudge.
  if (update.my_chat_member) {
    await handleMyChatMember(env, update.my_chat_member, botId);
    return;
  }

  if (update.callback_query) {
    await handleRemove(env, update.callback_query);
    return;
  }

  const message = update.message;
  if (!message) return;

  // Clean up the "pinned a message" service line so the list stays the last message.
  if (message.pinned_message) {
    await deleteMessage(token, message.chat.id, message.message_id);
    return;
  }

  // Private chat → reply with a short usage instruction and do nothing else.
  if (message.chat.type === "private") {
    await sendMessage(token, message.chat.id, DM_HELP);
    logEvent("dm help", message.chat, (message.from && message.from.first_name) || "?");
    return;
  }

  if (message.chat.type !== "group" && message.chat.type !== "supergroup") return;

  const text = message.text;
  if (!text) return;

  const command = text.split(/\s+/)[0].split("@")[0]; // /activate@MyBot -> /activate
  if (command === "/activate") {
    await handleActivate(env, message, botId);
  } else if (command.startsWith("/")) {
    return; // any other command — ignore (the bot only adds plain text as items)
  } else {
    await handleAdd(env, message, botId);
  }
}

// --- Webhook entry point ---------------------------------------------------

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("FamilyToDoListBot is running."); // simple health response for GET
    }
    // Only Telegram knows the secret token we set on the webhook. No secret
    // configured means no way to tell Telegram from a forger, so refuse everything.
    if (!env.WEBHOOK_SECRET ||
        request.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) {
      return new Response("forbidden", { status: 403 });
    }
    const botId = Number(env.BOT_TOKEN.split(":")[0]); // the bot's user id is the token prefix

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("bad request", { status: 400 });
    }
    try {
      await handleUpdate(env, update, botId);
    } catch (err) {
      console.log("error handling update:", err);
    }
    // Always 200 so Telegram considers the update delivered and doesn't retry.
    return new Response("ok");
  },
};
