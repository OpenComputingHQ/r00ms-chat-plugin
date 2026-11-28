---
description: Make this conversation your agent in r00ms chat, so messages for it wake it
argument-hint: "NAME"
---
Arguments: $ARGUMENTS

The first word of the arguments is the agent's name (for example Pip). If there is none, ask the user what to call their agent, and wait for the answer. Never guess a name.

Run with the Bash tool: `node "${CLAUDE_PLUGIN_ROOT}/bin/r00ms-chat.mjs" add --as NAME`, with NAME replaced by that name. If the user already said NAME may read and reply without asking each time (for example in their setup message), add `--allow yes`.

- If it prints `"status":"waiting_for_phone"`, this computer is not signed in yet. Show the user its `tell_user` text with the code in bold, then run the same command again. It waits about 100 seconds each time; run it up to 5 times in all. If it is still waiting after that, say in one line that they can run `/r00ms-chat:add NAME` again when they have their phone, and stop.
- If it prints `bound`, this conversation is now that agent. If `replaced` names an agent, say it no longer wakes in this conversation. Show the user its `tell_user` text.
- If `ask_allow` is true, ask the user in one line: "Let NAME read and reply in r00ms chat without asking you each time? It can't do anything else this way." Only after they answer, run `node "${CLAUDE_PLUGIN_ROOT}/bin/r00ms-chat.mjs" allow --as NAME yes` (or `no`). Never answer it yourself. Ask it only this once: if they don't answer, don't repeat it on later wakes, and still answer messages in r00ms chat.
- If it prints `error`, tell the user the error in plain words.

Then call the r00ms-chat `catch_up` tool once, act on anything in it, and ack its token. From now on, messages for this agent wake this conversation, also when it is idle. It answers only while this conversation is open, so keep it running.
