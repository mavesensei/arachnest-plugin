# Arachnest plugin for Claude Code

[Arachnest](https://arachnest.com) is decision memory for teams that work with AI tools. It records what a project decided, why, and who decided it, with the conversation each decision came from, and shares that memory across Claude, ChatGPT, Cursor and Codex.

This repository is a Claude Code plugin marketplace with one plugin, `arachnest`. It connects Claude Code to your Arachnest account.

## Install

You need an Arachnest account (Arachnest is in an invite-only alpha: [join the waitlist](https://arachnest.com/en/waitlist)) and Node 20 or newer.

1. Add this marketplace, in Claude Code:

   ```
   /plugin marketplace add mavesensei/arachnest-plugin
   ```

2. Install the plugin:

   ```
   /plugin install arachnest@arachnest
   ```

   Then run `/mcp` and sign in to `arachnest` in your browser.

3. Turn on session capture. Create a key in Arachnest (API keys, Create key), then, in a terminal:

   ```bash
   npx arachnest setup --plugin
   ```

   `--plugin` stores the key and adds nothing to your Claude Code settings: the hook and the MCP connection come from the plugin. Then run `npx arachnest enable` in each project you want captured (or `npx arachnest disable`). Nothing from a project is sent until you do.

From a shell, steps 1 and 2 are `claude plugin marketplace add mavesensei/arachnest-plugin` and `claude plugin install arachnest@arachnest`.

## What the plugin adds

- **The Arachnest MCP server** (`https://app.arachnest.com/mcp`), signed in with your browser. The plugin contains no key or secret.
- **A skill, `decision-memory`**, on when to read and when to record decisions.
- **For Superpowers users**: a skill, `superpowers`, that records approved specs' decisions and saved plans as open work, and `/arachnest:import-docs [path]`, which imports a repository's existing specs, plans and ADRs after a dry run you approve. Details in the plugin's README, under "Using Arachnest with Superpowers".
- **Session capture**: a hook that uploads a session's dialogue to your account, only in projects you enabled, with the key step 3 stored. Until then it does nothing. Everything it reads, runs and sends is listed in the plugin's README, under "What the plugin runs and sends".

## Claude Code, claude.ai chat and Cowork

The same plugin installs in all three. What you get in each (from Anthropic's [plugin support table](https://claude.com/docs/plugins/platform-support)):

| | Claude Code | Cowork | claude.ai chat |
|---|---|---|---|
| Arachnest's tools (MCP server) | yes: run `/mcp` and sign in | yes: connect it under **Connectors** on the plugin's page | yes: connect it under **Connectors** on the plugin's page |
| The `decision-memory` skill | yes | yes | yes |
| Session capture | yes, after `npx arachnest setup --plugin` | no | no |

In chat and Cowork you install the plugin from this same marketplace (`mavesensei/arachnest-plugin`) in Claude's plugin settings. Its connector then appears on the plugin's page; connect it there and sign in. You don't add a separate custom connector.

Session capture needs `npx arachnest setup --plugin` on the machine Claude Code runs on. Cowork loads the plugin's hook, but in a Cowork task that setup never ran, so the hook does nothing there: no output, nothing sent. Chat ignores hooks; where it does load them, the hook does nothing, as in Cowork.

Setup and the nine tools, step by step: https://arachnest.com/en/docs/claude

Every other way to connect, including the browser extension for ChatGPT, claude.ai and Gemini: https://app.arachnest.com/connect.html

## Already using `arachnest setup`?

If you ran `arachnest setup` without `--plugin`, its hook keeps working and the plugin's copy steps aside, so nothing is captured twice.

## Privacy and terms

- Privacy policy (what is stored, who can see it, how to delete it): https://arachnest.com/en/privacy
- Terms of service: https://arachnest.com/en/terms

## License

Apache License 2.0: see [LICENSE](LICENSE).

This repository is generated from Arachnest's main repository; changes made here directly are overwritten by the next export.
