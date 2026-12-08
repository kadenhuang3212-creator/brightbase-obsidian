# Brightbase

Sends the notes in your vault to your Brightbase G-Brain as you write, so the AI agents in your Brightbase OS know what you know.

The plugin only **reads** your vault. It never changes, moves or deletes a note.

## How to use it

1. In Brightbase, open your OS, go to **G-Brain**, and under **Obsidian** press **Connect the plugin**. Press **Make my code** and copy the code.
2. In Obsidian, open **Settings → Brightbase**, paste the code and press **Connect**.

Your notes start coming in. After that:

- Every note you save is sent within a few seconds. Renames and deletes are sent too.
- When Obsidian opens, and every 30 minutes, the plugin checks the whole vault and sends only notes that are new or changed.
- Under **Folders to keep out** you can list folders (one per line) that are never sent, like a private journal. Notes sent from them before are removed from Brightbase.
- The command **Send all notes now** runs the full check at any time.
- To stop, press **Disconnect** next to the vault in Brightbase, or turn the plugin off.

## Disclosures

- **Network use:** the plugin sends the text and path of the markdown notes in your vault (except the folders you keep out, and hidden folders such as `.obsidian`) to the Brightbase address inside your connection code. It sends nothing else and contacts no other service. Nothing is read back into your vault.
- **Account:** you need a Brightbase account. The plugin does nothing until you paste a connection code from it.
- **Payment:** the plugin is free. Brightbase itself has free and paid plans.
- **No telemetry:** the plugin collects no usage data and shows no ads.

## Privacy

Your connection code is stored in this vault's plugin settings (`data.json`). Anyone with the code can send notes to that one Brightbase OS, so keep it private. Brightbase stores only a fingerprint of the code; disconnecting the vault in Brightbase makes the code stop working at once.

## Building

```bash
npm install
npm run build
```

This writes `main.js`. A release attaches `main.js`, `manifest.json` and `styles.css`.
