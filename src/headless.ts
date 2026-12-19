import type { Browser, Page } from 'playwright-core';
import { Fault } from './protocol.js';

export class Headless {
  private browser?: Promise<Browser>;
  private pages = new Map<string, Page>();
  constructor(private origin: string) {}
  private async launch() {
    const { chromium } = await import('playwright-core');
    const channels = process.env.DESMOS_BROWSER
      ? [process.env.DESMOS_BROWSER]
      : [undefined, 'chrome', 'msedge'];
    for (const channel of channels) {
      try {
        const browser = await chromium.launch({ channel, headless: true });
        browser.on('disconnected', () => {
          this.browser = undefined;
        });
        return browser;
      } catch {
        /* Try the next installed browser. */
      }
    }
    this.browser = undefined;
    throw new Fault('SESSION_NOT_READY', 'Install Chromium, Chrome or Edge, or open the session URL');
  }
  async open(id: string) {
    const existing = this.pages.get(id);
    if (existing) await existing.close();
    if (this.pages.size >= 6) throw new Fault('GRAPH_BUSY', 'Headless calculator limit reached');
    const browser = await (this.browser ??= this.launch());
    const page = await browser.newPage({ viewport: { width: 1366, height: 840 } });
    this.pages.set(id, page);
    page.on('close', () => {
      if (this.pages.get(id) === page) this.pages.delete(id);
    });
    page.on('websocket', (ws) =>
      ws.on('close', () => {
        void page.close().catch(() => {});
      }),
    );
    try {
      await page.goto(this.origin + '/session/' + id + '#headless', { waitUntil: 'domcontentloaded' });
      await page.locator('[data-ready="true"]').waitFor({ timeout: 20000 });
    } catch {
      await page.close().catch(() => {});
      throw new Fault(
        'SESSION_NOT_READY',
        'Headless calculator could not attach. Check API access or open the graph URL.',
      );
    }
  }
  async close() {
    await (await this.browser)?.close();
  }
}
