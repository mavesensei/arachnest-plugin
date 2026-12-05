# Arachnest for Claude Code

Arachnest is decision memory for teams that work with AI tools. It records what a project decided, why, and who decided it, with the conversation each decision came from, and shares that memory across Claude, ChatGPT, Cursor and Codex. This plugin connects Claude Code to it.

## Install

In Claude Code:

```
/plugin marketplace add mavesensei/arachnest-plugin
/plugin install arachnest@arachnest
```

## What the plugin adds

- **The Arachnest MCP server** (`https://app.arachnest.com/mcp`). Run `/mcp` and sign in to `arachnest` in your browser. Claude Code keeps the sign-in; the plugin contains no key or secret.
- **A skill, `decision-memory`**, on when to read and when to record decisions.
- **Session capture**: the same Stop, SessionStart and UserPromptSubmit hook that `arachnest setup` installs. It uploads a session's dialogue only in projects you enabled.

## Turning on session capture

The capture hook uploads with an API key, which it reads from your Mac's Keychain or from `~/.arachnest/credentials`. To store one, create a key in Arachnest (API keys, Create key), then run:

```bash
npx arachnest setup --plugin
```

`--plugin` stores the key and adds nothing to your Claude Code settings: the hook and the MCP connection come from this plugin. Then, in each project you want captured, run `npx arachnest enable` (or `npx arachnest disable`). Until then, nothing from that project is sent. Before you run setup, the plugin's hook does nothing at all.

If you already ran `arachnest setup` without `--plugin`, its hook keeps working and the plugin's copy steps aside, so nothing is captured twice.

## Claude Code, claude.ai chat and Cowork

- **Claude Code**: the MCP server (`/mcp` to sign in), the skill, and session capture after `npx arachnest setup --plugin`.
- **Cowork**: the skill, and the MCP server once you connect it under **Connectors** on the plugin's page. The capture hook loads but does nothing there (setup never ran in a Cowork task): no output, nothing sent.
- **claude.ai chat**: the skill, and the MCP server once you connect it under **Connectors** on the plugin's page. Chat ignores hooks; where it does load them, the hook does nothing, as in Cowork.

No separate custom connector is needed in chat or Cowork. Details: https://claude.com/docs/plugins/platform-support

## Requirements

An Arachnest account (Arachnest is in an invite-only alpha; join the waitlist at https://arachnest.com/en/waitlist) and Node 20 or newer for the capture hook.

## Privacy

What is stored, who can see it and how to delete it: https://arachnest.com/en/privacy
