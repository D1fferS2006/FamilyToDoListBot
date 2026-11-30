# FamilyToDoListBot

A shared to-do list for Telegram group chats. Add the bot to a group, make it an admin, and it keeps one pinned list that everyone in the group can edit.

All the code was written by Claude Code; I directed the design, made the decisions and reviewed the work.

## How it works

- **Type any message** in the group and it becomes an item on the list.
- **Tap an item** to remove it. The bot posts a silent note, like "🗑 Alex removed: milk".
- **The list is always the last message.** On every change the bot deletes the old list, sends a fresh one and pins it.
- **Message the bot privately** and it replies with these instructions.

## Design

- **No database.** The pinned list message is the bot's only memory. On each update it reads the pinned message back with `getChat`, recognises its own list by author and header, and reads the items from the message's buttons.
- **No Telegram library.** It calls the [Telegram Bot API](https://core.telegram.org/bots/api) directly with `fetch`.
- **Serverless.** It runs as a Cloudflare Worker on the free tier. Telegram sends each update to the Worker by webhook, so nothing runs between messages.
- **One bot, many groups.** Each group has its own list, kept apart by the group's chat ID.
- **Private by design.** List items are never stored anywhere except the pinned message in your own group. Logs record only the event, the group name, who did it and how many items there are, never the item text.
- **Activates itself.** As soon as the bot is made an admin with *Pin Messages* and *Delete Messages*, it creates an empty list. Without those rights it asks for them.

## Licence

MIT, see [LICENSE](LICENSE).
