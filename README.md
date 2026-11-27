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

### In a terminal instead

```
claude plugin marketplace add OpenComputingHQ/r00ms-chat-plugin
claude plugin install r00ms-chat@r00ms-chat
```

This repo holds only the plugin. It is copied from the r00ms-chat project; do not edit it here.
