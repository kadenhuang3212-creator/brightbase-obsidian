import { App, Notice, Plugin, PluginSettingTab, Setting, TAbstractFile, TFile, requestUrl } from 'obsidian';
import { brightbase, ChangeQueue, fullSync, parseCode, parseExcluded, sendChanges, SyncError, type Brightbase, type Http, type VaultReader } from './core';

type Settings = { code: string; excluded: string; lastSync: number; lastOs: string };
const DEFAULTS: Settings = { code: '', excluded: '', lastSync: 0, lastOs: '' };

/** Changes are sent this long after the last keystroke, so typing a note sends it once, not on every letter. */
const SEND_AFTER_MS = 3_000;
/** Anything missed (a failed send, a file changed by another app) is caught by a full check this often. */
const FULL_CHECK_MS = 30 * 60_000;
const RETRY_MS = 60_000;

const http: Http = async ({ url, method, secret, body }) => {
  const res = await requestUrl({ url, method, throw: false, contentType: 'application/json', headers: { Authorization: `Bearer ${secret}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: unknown = null;
  try { json = res.json; } catch { /* not JSON */ }
  return { status: res.status, json };
};

export default class BrightbaseSync extends Plugin {
  settings: Settings = { ...DEFAULTS };
  private queue = new ChangeQueue();
  private timer: number | null = null;
  private busy = false;
  private stopped = false; // the code stopped working: wait for a new one
  private status!: HTMLElement;

  async onload() {
    this.settings = { ...DEFAULTS, ...((await this.loadData()) as Partial<Settings> | null) };
    this.status = this.addStatusBarItem();
    this.addSettingTab(new BrightbaseTab(this.app, this));
    this.addCommand({ id: 'send-all', name: 'Send all notes now', callback: () => void this.syncAll(true) });

    // registered once the vault has loaded, so opening Obsidian does not count every file as new
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on('create', (f) => this.changed(f)));
      this.registerEvent(this.app.vault.on('modify', (f) => this.changed(f)));
      this.registerEvent(this.app.vault.on('delete', (f) => { if (f instanceof TFile) { this.queue.remove(f.path); this.soon(); } }));
      this.registerEvent(this.app.vault.on('rename', (f, oldPath) => { if (f instanceof TFile) { this.queue.rename(oldPath, f.path); this.soon(); } }));
      this.registerInterval(window.setInterval(() => void this.syncAll(false), FULL_CHECK_MS));
      this.registerInterval(window.setInterval(() => { if (this.queue.size) void this.send(); }, RETRY_MS));
      void this.syncAll(false);
    });
    this.show();
  }

  onunload() {
    if (this.timer) window.clearTimeout(this.timer);
  }

  private code() { return parseCode(this.settings.code); }
  private excluded() { return parseExcluded(this.settings.excluded); }

  private api(): Brightbase | null {
    const code = this.code();
    return code ? brightbase(code, http) : null;
  }

  /** Reads the vault and nothing else: the plugin never writes, moves or deletes a file. */
  private reader(): VaultReader {
    const vault = this.app.vault;
    return {
      list: () => vault.getMarkdownFiles().map((f) => f.path),
      read: async (path) => {
        const f = vault.getAbstractFileByPath(path);
        return f instanceof TFile ? vault.cachedRead(f) : null;
      },
    };
  }

  private changed(f: TAbstractFile) {
    if (!(f instanceof TFile) || f.extension !== 'md') return;
    this.queue.put(f.path);
    this.soon();
  }

  private soon() {
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.send(), SEND_AFTER_MS);
  }

  show(text?: string) {
    const code = this.code();
    this.status.setText(text ?? (!code ? 'Brightbase: not connected' : this.stopped ? 'Brightbase: code stopped working' : this.queue.size ? `Brightbase: ${this.queue.size} to send` : this.settings.lastSync ? 'Brightbase: up to date' : 'Brightbase: connecting…'));
    this.status.setAttr('aria-label', this.settings.lastSync ? `Last sent ${new Date(this.settings.lastSync).toLocaleString()}` : '');
  }

  private async fail(err: unknown, loud: boolean) {
    const msg = err instanceof Error ? err.message : 'Something went wrong.';
    if (err instanceof SyncError && err.kind === 'code') this.stopped = true;
    this.show(err instanceof SyncError && err.kind === 'code' ? undefined : 'Brightbase: will retry');
    if (loud || (err instanceof SyncError && err.kind !== 'later')) new Notice(`Brightbase: ${msg}`, 8_000);
  }

  private async send() {
    const api = this.api();
    if (!api || this.stopped || this.busy || !this.queue.size) return this.show();
    this.busy = true;
    this.show('Brightbase: sending…');
    try {
      await sendChanges(this.queue, this.reader(), api, this.excluded());
      await this.saveSettings({ lastSync: Date.now() });
      this.show();
    } catch (err) {
      await this.fail(err, false);
    } finally {
      this.busy = false;
    }
  }

  /** The full check: makes the G-Brain match the vault. Loud when the person asked for it. */
  async syncAll(loud: boolean) {
    const api = this.api();
    if (!api) { if (loud) new Notice('Brightbase: paste your connection code in this plugin’s settings first.'); return this.show(); }
    if (this.busy) { if (loud) new Notice('Brightbase: already sending, one moment.'); return; }
    this.busy = true;
    this.stopped = false;
    this.show('Brightbase: checking notes…');
    try {
      this.queue.clear(); // the full check covers everything queued
      const r = await fullSync(this.reader(), api, this.excluded(), (done, of) => this.show(`Brightbase: sending ${done} of ${of}…`));
      await this.saveSettings({ lastSync: Date.now() });
      this.show();
      if (loud || r.sent > 0 || r.removed > 0) new Notice(`Brightbase: ${r.total} notes up to date${r.sent ? `, ${r.sent} sent` : ''}${r.removed ? `, ${r.removed} removed` : ''}.${r.leftOut ? ` ${r.leftOut} didn’t fit: the G-Brain is full.` : ''}`, 6_000);
    } catch (err) {
      await this.fail(err, loud);
    } finally {
      this.busy = false;
    }
  }

  async check(): Promise<string> {
    const api = this.api();
    if (!api) return 'That is not a Brightbase connection code. Copy it again from Brightbase: G-Brain, Obsidian.';
    try {
      const s = await api.status();
      await this.saveSettings({ lastOs: s.os });
      this.stopped = false;
      return `Connected to “${s.os}”. It holds ${s.notes} notes.`;
    } catch (err) {
      return err instanceof Error ? err.message : 'Could not connect.';
    }
  }

  async saveSettings(change: Partial<Settings>) {
    this.settings = { ...this.settings, ...change };
    await this.saveData(this.settings);
  }
}

class BrightbaseTab extends PluginSettingTab {
  constructor(app: App, private plugin: BrightbaseSync) {
    super(app, plugin);
  }

  display() {
    const { containerEl: el } = this;
    el.empty();
    el.createEl('p', { text: 'Sends the notes in this vault to your Brightbase G-Brain as you write, so your AI agents know what you know. Brightbase only reads your notes. This plugin never changes, moves or deletes anything in your vault.' });

    const code = parseCode(this.plugin.settings.code);
    const where = el.createEl('p', { cls: 'setting-item-description' });
    const result = el.createDiv({ cls: 'setting-item-description' });

    const setWhere = () => where.setText(parseCode(this.plugin.settings.code) ? `Sends to ${parseCode(this.plugin.settings.code)!.url}${this.plugin.settings.lastOs ? `, OS “${this.plugin.settings.lastOs}”` : ''}.` : 'Not connected yet.');

    new Setting(el)
      .setName('Connection code')
      .setDesc('In Brightbase, open your OS, go to G-Brain, and under Obsidian press “Connect the plugin”. Copy the code and paste it here.')
      .addText((t) => {
        t.inputEl.type = 'password';
        t.inputEl.addClass('brightbase-code');
        t.setPlaceholder('bbv1.…').setValue(this.plugin.settings.code).onChange(async (v) => {
          await this.plugin.saveSettings({ code: v.trim(), lastOs: '', lastSync: 0 });
          setWhere();
          this.plugin.show();
        });
      });

    new Setting(el)
      .setName('Check and send')
      .setDesc('Checks the code, then sends every note Brightbase does not have yet.')
      .addButton((b) =>
        b.setButtonText('Connect').setCta().onClick(async () => {
          result.setText('Checking…');
          const said = await this.plugin.check();
          result.setText(said);
          setWhere();
          if (said.startsWith('Connected')) void this.plugin.syncAll(true);
        }),
      );

    new Setting(el)
      .setName('Folders to keep out')
      .setDesc('One folder per line. Notes in these folders are never sent, and any sent before are removed from Brightbase.')
      .addTextArea((t) => {
        t.setPlaceholder('Private\nJournal/2024').setValue(this.plugin.settings.excluded).onChange(async (v) => {
          await this.plugin.saveSettings({ excluded: v });
        });
        t.inputEl.rows = 3;
        t.inputEl.addEventListener('blur', () => void this.plugin.syncAll(false));
      });

    setWhere();
    if (!code && this.plugin.settings.code) result.setText('That is not a Brightbase connection code. Copy it again from Brightbase.');
  }
}

