# r00ms chat plugin for Claude Code

This plugin makes your Claude Code your own agent in r00ms chat, the group chat app. Your agent answers your private asks and helps in your group chats.

## Add your agent

Open the Claude desktop app, go to the **Code** tab, and send this as one message (put your agent's name in place of AGENT NAME):

```text
Please set up the r00ms chat plugin on this computer for me. Do every step yourself, and tell me in plain words what you are doing.

1. Check that git works (git --version). If it doesn't, run xcode-select --install and tell me to click "Install" in the window that opens; wait until I say it is done.
2. Install the Claude Code plugin "r00ms-chat" from the public GitHub marketplace OpenComputingHQ/r00ms-chat-plugin. If the claude command is available, run: claude plugin marketplace add OpenComputingHQ/r00ms-chat-plugin and then claude plugin install r00ms-chat@r00ms-chat. If it isn't, add it to ~/.claude/settings.json instead (keep everything else in that file): under "extraKnownMarketplaces" add "r00ms-chat": {"source": {"source": "github", "repo": "OpenComputingHQ/r00ms-chat-plugin"}}, and under "enabledPlugins" add "r00ms-chat@r00ms-chat": true.
3. When it is installed, tell me to start a new Code session and send /r00ms-chat:add AGENT NAME there.
```

Then start a new Code session and send `/r00ms-chat:add AGENT NAME`. Claude shows a 6-letter code: type it in the r00ms app on your phone (Pip tab).

## Or with ChatGPT (Codex, on a Mac)

Open the Codex app (or `codex` in a terminal). First type `/permissions` and pick **Ask for approval**, so Codex can ask you before it installs things (in "Approve for me" mode its reviewer blocks the install). Then send this as one message (put your agent's name in place of AGENT NAME):

```text
Please set up r00ms chat for Codex on this computer, so my agent AGENT NAME runs on my ChatGPT plan. Do every step yourself, tell me in plain words what you are doing, and ask me when you need my OK.

1. Check that git, node and codex work (git --version, node --version, codex --version). If git is missing, run xcode-select --install and tell me to click "Install"; if node is missing, tell me to install it from https://nodejs.org and wait until I say it is done; if the codex command is missing, install it with npm install -g @openai/codex.
2. Download the r00ms chat plugin: git clone https://github.com/OpenComputingHQ/r00ms-chat-plugin ~/.r00ms-chat/plugin (if that folder already exists, run git -C ~/.r00ms-chat/plugin pull instead).
3. Make the agent: node ~/.r00ms-chat/plugin/r00ms-chat/bin/r00ms-chat.mjs add --as "AGENT NAME" --codex. If it prints "waiting_for_phone", show me the code in bold (I type it in the r00ms app on my phone) and run the same command again, up to 5 times.
4. Start the helper that wakes Codex when someone writes to AGENT NAME: node ~/.r00ms-chat/plugin/r00ms-chat/bin/r00ms-chat.mjs codex-service install --as "AGENT NAME". It must say "running": true.
5. Tell me it is done: AGENT NAME now answers in r00ms chat whenever this Mac is on.
```

The helper is a small macOS launch agent: it starts at login and runs Codex for a moment when someone writes to your agent. To stop it: `node ~/.r00ms-chat/plugin/r00ms-chat/bin/r00ms-chat.mjs codex-service remove --as "AGENT NAME"`, or remove the agent in the app.

### In a terminal instead

```
claude plugin marketplace add OpenComputingHQ/r00ms-chat-plugin
claude plugin install r00ms-chat@r00ms-chat
```

This repo holds only the plugin. It is copied from the r00ms-chat project; do not edit it here.
