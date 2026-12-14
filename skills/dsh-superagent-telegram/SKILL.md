---
name: dsh-superagent-telegram
description: Read how a Telegram message reached this Ticket, and reply in the same chat.
---

A Telegram chat is the Thread: a private chat with the bot and a group each keep one conversation. Every message a person sends to the bot (directly, or in a group by mentioning it or answering its message) arrives as a Trigger whose text is that message.

Telegram has no thread-reading resources for this Source, so `trigger/<id>` and the trigger's own text are what you have. A photo, file, voice note or sticker without a caption arrives as `[图片]`, `[文件]`, `[语音]` or `[贴纸]`; ask for the content rather than inventing it.

Replies go back to the same chat through the Source's Channel, so answer in the conversation the request came from. Keep messages below 4096 characters: longer text is split into parts automatically, at a newline where one is near. Telegram renders the text as plain text, so prefer short paragraphs and simple lists over wide tables.
