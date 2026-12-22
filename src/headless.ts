import type { Browser, BrowserContext, Page } from 'playwright-core';
import { Fault } from './protocol.js';

export const WORKER_COOKIE_NAME = '__desmos_worker';
export const DESMOS_API_ORIGIN = 'https://www.desmos.com';
export const DESMOS_API_PATH_PREFIX = '/api/v1.12/';

const DEFAULT_MAX_GRAPHS = 6;
const DEFAULT_LAUNCH_TIMEOUT_MS = 15_000;
const DEFAULT_OPEN_TIMEOUT_MS = 20_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;
const ASSET_PATH_RE = /^\/assets\/[\w.-]+\.(css|js)$/;
const SESSION_PATH_RE = /^\/session\/[a-f0-9-]{36}$/;

type LaunchArgs = {
  env?: Record<string, string>;
  channel?: string;
  headless: true;
  chromiumSandbox?: boolean;
  timeout: number;
};

export interface HeadlessOptions {
  maxGraphs?: number;
  sandbox?: boolean;
  workerSecret?: string;
  blockExternal?: boolean;
  launchTimeoutMs?: number;
  openTimeoutMs?: number;
  closeTimeoutMs?: number;
  launcher?: (options: LaunchArgs) => Promise<Browser>;
}

interface Slot {
  page?: Page;
  context?: BrowserContext;
  browserPromise?: Promise<Browser>;
}

async function waitBounded(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      work.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
        timer.unref();
      }),
    ]);
    return !timedOut;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Fault('SESSION_NOT_READY', message)), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function isAllowedRequestUrl(
  rawUrl: string,
  origin: string,
  resourceType: string,
  graphId?: string,
): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol === 'data:') return true;
  if (url.protocol === 'blob:') return url.origin === origin || url.origin === DESMOS_API_ORIGIN;
  if (url.origin === origin) {
    if (url.search !== '' || url.username !== '' || url.password !== '') return false;
    if (url.pathname === '/pair') return true;
    if (ASSET_PATH_RE.test(url.pathname)) return true;
    if (graphId) return url.pathname === '/session/' + graphId;
    return SESSION_PATH_RE.test(url.pathname);
  }
  if (url.origin === DESMOS_API_ORIGIN) {
    if (url.username !== '' || url.password !== '' || rawUrl.includes('\\')) return false;
    if (url.pathname.includes('..') || /%(?:2e|2f|5c)/i.test(url.pathname)) return false;
    if (resourceType === 'script' && url.pathname.startsWith(DESMOS_API_PATH_PREFIX)) return true;
    if (resourceType === 'font') return true;
    return false;
  }
  return false;
}

export function isAllowedWsUrl(rawUrl: string, origin: string, graphId?: string): boolean {
  let url: URL;
  let expected: URL;
  try {
    url = new URL(rawUrl);
    expected = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'ws:' || url.host !== expected.host) return false;
  if (url.pathname !== '/ws' || url.hash !== '' || url.username !== '' || url.password !== '')
    return false;
  const sessions = url.searchParams.getAll('session');
  const tokens = url.searchParams.getAll('token');
  if (sessions.length !== 1 || tokens.length !== 1) return false;
  for (const key of url.searchParams.keys()) if (key !== 'session' && key !== 'token') return false;
  if (graphId && sessions[0] !== graphId) return false;
  return true;
}

export class Headless {
  private browser?: Promise<Browser>;
  private draining = new Set<Promise<void>>();
  // Reserve a slot during launch so a simultaneous deletion can cancel it.
  private slots = new Map<string, Slot>();
  private maxGraphs: number;
  private sandbox: boolean;
  private workerSecret?: string;
  private blockExternal: boolean;
  private launchTimeoutMs: number;
  private openTimeoutMs: number;
  private closeTimeoutMs: number;
  private launcher?: HeadlessOptions['launcher'];

  constructor(
    private origin: string,
    options: HeadlessOptions = {},
  ) {
    this.maxGraphs = options.maxGraphs ?? DEFAULT_MAX_GRAPHS;
    this.sandbox = options.sandbox ?? false;
    this.workerSecret = options.workerSecret;
    this.blockExternal = options.blockExternal ?? false;
    this.launchTimeoutMs = options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
    this.openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
    this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.launcher = options.launcher;
  }

  private trackDrain(task: Promise<void>) {
    this.draining.add(task);
    void task.finally(() => this.draining.delete(task));
  }

  private clearSlotsFor(browserPromise: Promise<Browser>) {
    for (const [id, slot] of this.slots) {
      if (slot.browserPromise === browserPromise) this.slots.delete(id);
    }
  }

  private resetBrowser(target?: Promise<Browser>) {
    if (target && this.browser !== target) return;
    const pending = this.browser;
    this.browser = undefined;
    if (pending) this.clearSlotsFor(pending);
    else this.slots.clear();
    if (!pending) return;
    const task = (async () => {
      const browser = await pending.catch(() => undefined);
      if (browser) await waitBounded(browser.close(), this.closeTimeoutMs);
    })();
    this.trackDrain(task);
  }

  private async launchBrowser(launchFn: NonNullable<HeadlessOptions['launcher']>) {
    const channels = process.env.DESMOS_BROWSER
      ? [process.env.DESMOS_BROWSER]
      : [undefined, 'chrome', 'msedge'];
    for (const channel of channels) {
      try {
        const launchArgs: LaunchArgs = {
          channel,
          headless: true,
          timeout: this.launchTimeoutMs,
          ...(this.sandbox
            ? {
                chromiumSandbox: true,
                env: Object.fromEntries(
                  [
                    'PATH',
                    'HOME',
                    'USER',
                    'LANG',
                    'TMP',
                    'TEMP',
                    'TMPDIR',
                    'SystemRoot',
                    'USERPROFILE',
                    'LOCALAPPDATA',
                    'XDG_RUNTIME_DIR',
                  ].flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]])),
                ),
              }
            : {}),
        };
        return await launchFn(launchArgs);
      } catch {
        /* Try the next installed browser without disabling sandboxing. */
      }
    }
    throw new Fault('SESSION_NOT_READY', 'Install Chromium, Chrome or Edge, or open the session URL');
  }

  private getOrLaunchBrowser() {
    if (this.browser) return this.browser;
    const ref: { pending?: Promise<Browser> } = {};
    const pending = (async () => {
      let launchFn = this.launcher;
      if (!launchFn) {
        const { chromium } = await import('playwright-core');
        launchFn = (opts) => chromium.launch(opts);
      }
      const browser = await this.launchBrowser(launchFn);
      if (this.browser !== ref.pending) {
        await waitBounded(browser.close(), this.closeTimeoutMs);
        throw new Fault('SESSION_NOT_READY', 'Headless browser was reset during launch');
      }
      browser.on('disconnected', () => {
        if (this.browser === ref.pending && ref.pending) {
          this.browser = undefined;
          this.clearSlotsFor(ref.pending);
        }
      });
      return browser;
    })();
    ref.pending = pending;
    this.browser = pending;
    pending.catch(() => {
      if (this.browser === pending) {
        this.browser = undefined;
        this.clearSlotsFor(pending);
      }
    });
    return pending;
  }

  private async acquireBrowser(): Promise<{ browser: Browser; browserPromise: Promise<Browser> }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const browserPromise = this.getOrLaunchBrowser();
      const browser = await browserPromise;
      if (browser.isConnected()) return { browser, browserPromise };
      this.resetBrowser(browserPromise);
    }
    throw new Fault('SESSION_NOT_READY', 'Headless browser disconnected');
  }

  private async createIsolatedPage(
    browser: Browser,
    browserPromise: Promise<Browser>,
    id: string,
    slot: Slot,
    current: () => boolean,
  ): Promise<Page | undefined> {
    let context: BrowserContext;
    try {
      context = await withTimeout(
        browser.newContext({
          viewport: { width: 1366, height: 840 },
          serviceWorkers: 'block',
          acceptDownloads: false,
          bypassCSP: false,
          permissions: [],
        }),
        this.openTimeoutMs,
        'Timed out creating isolated browser context',
      );
    } catch (err) {
      if (err instanceof Fault) this.resetBrowser(browserPromise);
      throw err;
    }
    slot.context = context;
    if (!current()) {
      await waitBounded(context.close(), this.closeTimeoutMs);
      return undefined;
    }
    context.setDefaultTimeout(this.openTimeoutMs);
    context.setDefaultNavigationTimeout(this.openTimeoutMs);
    let expectingPrimaryPage = true;
    context.on('page', (extra) => {
      if (expectingPrimaryPage) {
        expectingPrimaryPage = false;
        return;
      }
      void waitBounded(extra.close(), this.closeTimeoutMs);
    });
    if (this.workerSecret) {
      await withTimeout(
        context.addCookies([
          {
            name: WORKER_COOKIE_NAME,
            value: this.workerSecret,
            url: this.origin,
            httpOnly: true,
            sameSite: 'Strict',
          },
        ]),
        this.openTimeoutMs,
        'Timed out configuring isolated browser cookie',
      );
    }
    if (this.blockExternal) {
      await withTimeout(
        Promise.all([
          context.route('**/*', (route) => {
            const req = route.request();
            if (isAllowedRequestUrl(req.url(), this.origin, req.resourceType(), id)) {
              return route.continue();
            }
            return route.abort('blockedbyclient');
          }),
          context.routeWebSocket(
            (url) => !isAllowedWsUrl(url.href, this.origin, id),
            (ws) => {
              void ws.close({ code: 1008, reason: 'Blocked' }).catch(() => {});
            },
          ),
        ]),
        this.openTimeoutMs,
        'Timed out configuring browser egress guard',
      );
    }
    if (!current()) {
      await waitBounded(context.close(), this.closeTimeoutMs);
      return undefined;
    }
    try {
      const page = await withTimeout(
        context.newPage(),
        this.openTimeoutMs,
        'Timed out opening isolated browser page',
      );
      expectingPrimaryPage = false;
      return page;
    } catch (err) {
      if (err instanceof Fault) this.resetBrowser(browserPromise);
      throw err;
    }
  }

  async open(id: string) {
    if (this.slots.has(id)) await this.release(id);
    if (this.slots.size >= this.maxGraphs)
      throw new Fault('GRAPH_BUSY', 'Headless calculator limit reached');
    const slot: Slot = {};
    this.slots.set(id, slot);
    const current = () => this.slots.get(id) === slot;
    const isolated = this.blockExternal || this.workerSecret !== undefined;
    try {
      const { browser, browserPromise } = await this.acquireBrowser();
      slot.browserPromise = browserPromise;
      if (!current()) return;
      const page = isolated
        ? await this.createIsolatedPage(browser, browserPromise, id, slot, current)
        : await browser.newPage({ viewport: { width: 1366, height: 840 } });
      if (!page) return;
      slot.page = page;
      if (!current()) {
        if (slot.context) await waitBounded(slot.context.close(), this.closeTimeoutMs);
        else await page.close().catch(() => {});
        return;
      }
      const release = () => {
        if (current()) void this.release(id);
      };
      page.once('close', release);
      page.once('crash', release);
      slot.context?.once('close', release);
      page.on('websocket', (ws) => {
        if (!this.blockExternal || isAllowedWsUrl(ws.url(), this.origin, id)) {
          ws.once('close', release);
        }
      });
      if (isolated) {
        await withTimeout(
          page.goto(this.origin + '/session/' + id + '#headless', {
            waitUntil: 'domcontentloaded',
            timeout: this.openTimeoutMs,
          }),
          this.openTimeoutMs,
          'Timed out loading headless calculator page',
        );
        await withTimeout(
          page.locator('[data-ready="true"]').waitFor({ timeout: this.openTimeoutMs }),
          this.openTimeoutMs,
          'Timed out waiting for headless calculator readiness',
        );
      } else {
        await page.goto(this.origin + '/session/' + id + '#headless', {
          waitUntil: 'domcontentloaded',
        });
        await page.locator('[data-ready="true"]').waitFor({ timeout: this.openTimeoutMs });
      }
    } catch (err) {
      if (current()) await this.release(id);
      if (err instanceof Fault) throw err;
      throw new Fault(
        'SESSION_NOT_READY',
        'Headless calculator could not attach. Check API access or open the graph URL.',
      );
    }
  }

  async release(id: string) {
    const slot = this.slots.get(id);
    if (!slot) return;
    this.slots.delete(id);
    if (!this.slots.size) return this.close();
    if (slot.context) {
      const closed = await waitBounded(slot.context.close(), this.closeTimeoutMs);
      if (!closed && slot.browserPromise) this.resetBrowser(slot.browserPromise);
      return;
    }
    await slot.page?.close().catch(() => {
      /* The page may already have closed. */
    });
  }

  async close() {
    const pending = this.browser;
    this.browser = undefined;
    this.slots.clear();
    const browserTask = pending
      ? (async () => {
          const browser = await pending.catch(() => undefined);
          if (browser) await waitBounded(browser.close(), this.closeTimeoutMs);
        })()
      : undefined;
    if (browserTask) this.trackDrain(browserTask);
    const all = [...this.draining];
    if (all.length) await waitBounded(Promise.allSettled(all), this.closeTimeoutMs);
  }
}
