import { Fault } from './protocol.js';
export class Headless {
    origin;
    browser;
    // Reserve a slot during launch so a simultaneous deletion can cancel it.
    slots = new Map();
    constructor(origin) {
        this.origin = origin;
    }
    async launch() {
        const { chromium } = await import('playwright-core');
        const channels = process.env.DESMOS_BROWSER
            ? [process.env.DESMOS_BROWSER]
            : [undefined, 'chrome', 'msedge'];
        for (const channel of channels) {
            try {
                const browser = await chromium.launch({ channel, headless: true });
                return browser;
            }
            catch {
                /* Try the next installed browser. */
            }
        }
        throw new Fault('SESSION_NOT_READY', 'Install Chromium, Chrome or Edge, or open the session URL');
    }
    async open(id) {
        if (this.slots.has(id))
            await this.release(id);
        if (this.slots.size >= 6)
            throw new Fault('GRAPH_BUSY', 'Headless calculator limit reached');
        const slot = {};
        this.slots.set(id, slot);
        const current = () => this.slots.get(id) === slot;
        try {
            const browser = await (this.browser ??= this.launch());
            if (!current())
                return;
            const page = (slot.page = await browser.newPage({ viewport: { width: 1366, height: 840 } }));
            if (!current())
                return page.close();
            const release = () => {
                if (current())
                    void this.release(id);
            };
            page.once('close', release);
            page.on('websocket', (ws) => ws.once('close', release));
            await page.goto(this.origin + '/session/' + id + '#headless', { waitUntil: 'domcontentloaded' });
            await page.locator('[data-ready="true"]').waitFor({ timeout: 20000 });
        }
        catch (err) {
            if (current())
                await this.release(id);
            if (err instanceof Fault)
                throw err;
            throw new Fault('SESSION_NOT_READY', 'Headless calculator could not attach. Check API access or open the graph URL.');
        }
    }
    async release(id) {
        const slot = this.slots.get(id);
        if (!slot)
            return;
        this.slots.delete(id);
        if (!this.slots.size)
            return this.close();
        await slot.page?.close().catch(() => {
            /* The page may already have closed. */
        });
    }
    async close() {
        const pending = this.browser;
        this.browser = undefined;
        this.slots.clear();
        const browser = await pending?.catch(() => undefined);
        await browser?.close().catch(() => {
            /* The browser may already be disconnected. */
        });
    }
}
//# sourceMappingURL=headless.js.map