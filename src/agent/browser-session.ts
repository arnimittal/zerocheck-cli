import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright';
import type { TargetPolicy } from '../policy/target-policy.js';
import type { CredentialSession } from './credential-session.js';
import { ConsoleRecorder } from './console-recorder.js';
import { initializeFrameInspection } from './frame-policy.js';
import { installNavigationGuard } from './navigation-guard.js';
import { redactConsoleLogs, redactText } from '../security/redaction.js';
import { ExecutionError } from '../engine/execution-error.js';
import { MaskedRecording, mirrorPageHtml, recorderScript, type GapReason, type MaskedEvent } from './masked-recording.js';
import { setScreenshotMaskSelectors } from './page-state.js';

/** What the machine running the browser supplies itself; none of it crosses the operator boundary. */
export interface SessionEnvironment {
  browser: Browser; policy: TargetPolicy; secrets: readonly string[]; credentials?: CredentialSession;
  /** The hosted private-network guard; absent where the customer's own machine runs the browser. */
  allowRequest?: (url: string) => Promise<void>;
  videoDir: string; signal?: AbortSignal;
  /** CSS selectors whose text recordings and screenshots mask (docs/masked-recordings.md). */
  maskSelectors?: readonly string[];
  /** A request or popup was refused: the step fails as policy. Messages are already redacted. */
  onDenied: (message: string) => void;
  /** A guard could not do its job: the step fails as infrastructure. */
  onFailure: (message: string) => void;
}

/** Setup runs in this order and only once, each step finishing before the next starts; the page is driven only when
 * every guard is in place. A failed step leaves the session unusable: only cleanup runs. */
type Stage = 'new' | 'opening' | 'context' | 'preparing' | 'prepared' | 'paging' | 'page' | 'guarding' | 'guarded' | 'ready' | 'failed' | 'closed';

export const RECORDING_FRAME_INTERVAL_MS = 1_000;
/** How often masked events are fed to the live mirror: one string per batch keeps the driving process's cost low. */
export const MIRROR_BATCH_MS = 100;
/** How long the mirror is given to draw the last changes before its video is closed. */
export const MIRROR_SETTLE_MS = 300;
/** How long the mirror may take to take its last events, within the 2-second cleanup bound, before it counts as stopped. */
export const MIRROR_FLUSH_MS = 1_000;
/** Why a masked recording has no video: fixed text, which the run shows as an artifact error. */
const RECORDING_NOT_STARTED = 'The masked recording could not start.';
const RECORDING_STOPPED = 'The masked recording stopped early, so its video would end before the check did.';
/** The only requests the mirror makes: what draws the page. */
const MIRROR_RESOURCES = new Set(['image', 'font', 'stylesheet', 'media']);

/** The live masked mirror of a check's page (docs/masked-recordings.md): a page in its own browser context, on the
 * app's address and with the test's cookies, fed masked events and filmed as the check's video. */
interface Mirror { context: BrowserContext; page: Page; queue: string[]; timer?: ReturnType<typeof setTimeout>; feeding: Promise<void>; syncCookies: boolean; stopFrames: () => void; failed: boolean; fed: number }
/** Whether `work` finished within `ms`; it is not stopped if it didn't. */
function settles(work: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    void work.then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(true); });
  });
}

/**
 * Chromium sends the recorder a frame only when the screen changes, and Playwright fills each gap with copies of the
 * last frame when the next frame arrives, or when the recording stops inside context close. A step watching an
 * unchanged screen (a failing Verify waits its whole window) would leave that whole gap to be encoded within the
 * context-cleanup bound, which a 30-second gap on a busy page exceeds, and the recording would be lost. A screen
 * capture makes Chromium send a frame, so gaps are encoded while the test runs (a clipped capture does not). It is
 * taken at the lowest quality through DevTools, reads no DOM, changes nothing on the page, and its image is discarded;
 * while one is pending (a busy or stuck renderer) the next is skipped. Never add `captureBeyondViewport`: it resizes
 * the page for the capture, firing resize events that can change layout and a step's verdict.
 */
export function keepRecordingCurrent(page: Page, intervalMs = RECORDING_FRAME_INTERVAL_MS): () => void {
  let client: CDPSession | undefined, pending = false, stopped = false;
  const capture = async () => {
    if (!client) {
      const created = await page.context().newCDPSession(page);
      if (stopped) { await created.detach().catch(() => {}); return; }
      client = created;
    }
    await client.send('Page.captureScreenshot', { format: 'jpeg', quality: 1 });
  };
  const timer = setInterval(() => {
    if (pending || stopped) return;
    pending = true;
    void capture().catch(() => {}).finally(() => { pending = false; });
  }, intervalMs);
  timer.unref?.();
  const stop = () => { if (stopped) return; stopped = true; clearInterval(timer); page.off('close', stop); void client?.detach().catch(() => {}); };
  page.once('close', stop);
  return stop;
}

/**
 * The browser side of a check's session: the context, the hosted request guard, the page, the navigation guard,
 * popup blocking, console capture and video. The runner drives each step of setup and cleanup as one operation, with
 * its own time bounds, so the order and the failure messages are the runner's as before.
 */
export class BrowserSession {
  private context?: BrowserContext;
  page?: Page;
  private releaseGuard?: () => Promise<void>;
  private readonly console = new ConsoleRecorder();
  private stage: Stage = 'new';
  private recording = false;
  private masked?: MaskedRecording;
  private mirror?: Mirror;
  /** Set once the masked recording can't show the whole check: its video is then not kept, and this is reported. */
  private recordingProblem?: string;
  private gapped = false;
  private stopRecordingFrames?: () => void;
  /** The latest refusal and guard failure, kept so a lost message cannot hide them. */
  denied?: string; failure?: string;
  private readonly env: SessionEnvironment;
  constructor(env: SessionEnvironment) {
    this.env = { ...env,
      onDenied: message => { this.denied = message; env.onDenied(message); },
      onFailure: message => { this.failure = message; env.onFailure(message); } };
  }

  /** Whether a new check may start: this session is unused, or finished (closed, or failed in setup). */
  get settled(): 'unused' | 'finished' | 'open' { return this.stage === 'new' ? 'unused' : this.stage === 'closed' || this.stage === 'failed' ? 'finished' : 'open'; }

  /** Every page operation needs the request guard, the navigation guard and popup blocking in place. */
  requireReady(): void {
    if (this.stage !== 'ready') throw new ExecutionError('infrastructure', `The browser page cannot be used: its session is ${this.stage === 'closed' ? 'closed' : 'not fully guarded yet'}.`);
  }
  /** The session reaches `to` only once the work succeeded; until then, and after a failure, nothing can build on it. */
  private async setup<T>(from: Stage, during: Stage, to: Stage, work: () => Promise<T>): Promise<T> {
    if (this.stage !== from) throw new ExecutionError('infrastructure', `Browser session setup out of order: cannot start ${to} from ${this.stage}.`);
    this.stage = during;
    try { const result = await work(); if (this.stage === during) this.stage = to; return result; }
    catch (error) { if (this.stage === during) this.stage = 'failed'; throw error; }
  }

  initialize(): Promise<void> { return initializeFrameInspection(); }

  /** With `record`, this side chooses how: video of the check's page when it holds no secrets, and otherwise video of a
   * live masked mirror, since a page that may show a secret can't be filmed. The decision side can't make a side that
   * holds secrets film the check's page. */
  async newContext(options: { viewport: { width: number; height: number }; record: boolean }): Promise<void> {
    const { viewport } = options, env = this.env;
    const video = options.record && !env.secrets.length, masked = options.record && env.secrets.length > 0;
    await this.setup('new', 'opening', 'context', async () => {
      const context = this.context = await env.browser.newContext({ viewport, ...(video ? { recordVideo: { dir: env.videoDir, size: viewport } } : {}), ...(env.allowRequest ? { serviceWorkers: 'block' as const } : {}) });
      this.recording = video;
      if (masked) {
        const recording = this.masked = new MaskedRecording(env.secrets, reason => this.recordingGap(reason));
        // A recording problem never fails the check: it is reported with the check's artifacts instead.
        try {
          await this.openMirror(viewport);
          const binding = `__zc_${randomUUID().replace(/-/g, '')}`;
          // Only the check's own page, and only its top document: no child frame or popup writes into the recording.
          await context.exposeBinding(binding, (source, payload: unknown) => {
            if (source.page !== this.page || source.frame !== source.page.mainFrame()) return;
            const event = recording.accept(payload);
            if (event) this.feedMirror(event);
          });
          await context.addInitScript({ content: recorderScript(binding, env.maskSelectors ?? []) });
        } catch { this.recordingProblem ??= RECORDING_NOT_STARTED; }
      }
    });
  }

  async prepareContext(defaultTimeoutMs: number): Promise<void> {
    const context = this.requireContext(), env = this.env, allowRequest = env.allowRequest;
    await this.setup('context', 'preparing', 'prepared', async () => {
      if (allowRequest) await context.route('**/*', async route => {
        try { await allowRequest(route.request().url()); }
        catch (error) {
          env.onDenied(redactText(`Hosted private-network guard blocked request: ${String(error)}`, env.secrets));
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }
        // A closing browser can reject continue(); it is not a target-policy denial.
        await route.continue().catch(() => {});
      });
      if (allowRequest) await context.routeWebSocket('**/*', async route => {
        try { await allowRequest(route.url()); }
        catch (error) {
          env.onDenied(redactText(`Hosted private-network guard blocked WebSocket: ${String(error)}`, env.secrets));
          route.close({code:1008,reason:'Hosted destination is not permitted.'});
          return;
        }
        if (env.signal?.aborted) { route.close(); return; }
        try { route.connectToServer(); }
        catch { env.onFailure('Browser WebSocket routing failed before a connection could be confirmed.'); }
      });
      context.setDefaultTimeout(defaultTimeoutMs);
    });
  }

  async newPage(): Promise<Page> {
    const context = this.requireContext();
    const selectors = this.env.maskSelectors ?? [];
    return this.setup('prepared', 'paging', 'page', async () => {
      const page = this.page = await context.newPage();
      // A selector that doesn't parse would break masking later, so it stops the check now, as configuration.
      const invalid = selectors.length ? await page.evaluate(`${JSON.stringify(selectors)}.filter(selector => { try { document.createDocumentFragment().querySelector(selector); return false; } catch { return true; } })`) as string[] : [];
      if (invalid.length) throw new ExecutionError('configuration', `mask_selectors: ${invalid.map(selector => JSON.stringify(selector)).join(', ')} ${invalid.length === 1 ? 'is not a valid CSS selector' : 'are not valid CSS selectors'}.`);
      setScreenshotMaskSelectors(page, selectors);
      return page;
    });
  }

  async installNavigationGuard(): Promise<void> {
    const env = this.env, page = this.requirePage();
    await this.setup('page', 'guarding', 'guarded', async () => {
      this.releaseGuard = await installNavigationGuard(page, { policy: env.policy, secrets: env.secrets, credentials: env.credentials, allowRequest: env.allowRequest,
        onDenied: error => { env.onDenied(redactText(String(error), env.secrets)); },
        onInfrastructure: error => { env.onFailure(redactText(String(error), env.secrets)); },
      });
    });
  }

  /** Same-tab flows only: any other page is refused and closed. Console errors and warnings are kept per step. */
  watch(): void {
    const page = this.requirePage();
    if (this.stage !== 'guarded') throw new ExecutionError('infrastructure', `Browser session setup out of order: cannot start ready from ${this.stage}.`);
    this.stage = 'ready';
    this.requireContext().on('page', popup => {
      if (popup === page) return;
      this.env.onDenied('TargetPolicy blocked an unsupported popup or new tab. This test runner supports same-tab flows only.');
      void popup.close().catch(() => {});
    });
    this.console.attach(page);
    if (this.recording) this.stopRecordingFrames = keepRecordingCurrent(page);
  }

  drainConsole(): ReturnType<ConsoleRecorder['drain']> { return redactConsoleLogs(this.console.drain(), this.env.secrets); }

  async closeContext(): Promise<void> {
    this.stage = 'closed'; this.stopRecordingFrames?.(); this.console.dispose();
    await this.context?.close();
  }

  /** Closes whatever is still open, the mirror included: for a check the decision side moved on from. */
  async dispose(): Promise<void> {
    if (this.stage !== 'closed') await this.closeContext().catch(() => {});
    await this.closeMirror();
  }

  /** Finalizes the recording after the context closed: the check's page on video, or the live masked mirror's video.
   * The path is on this machine. */
  async saveVideo(): Promise<string | undefined> {
    if (this.masked) return this.saveMirror();
    const video = this.page?.video();
    if (!video) return undefined;
    const path = join(this.env.videoDir, 'recording.webm');
    await video.saveAs(path);
    return path;
  }

  /** Opens the mirror: its own context, filmed, on the app's address so the test's cookies apply to what it loads. */
  private async openMirror(viewport: { width: number; height: number }): Promise<void> {
    const env = this.env, address = `${env.policy.appOrigin}/__zerocheck_mirror__`;
    const context = await env.browser.newContext({ viewport, recordVideo: { dir: env.videoDir, size: viewport }, serviceWorkers: 'block' });
    try {
      // Request routing doesn't see WebSockets, so they are refused here.
      await context.routeWebSocket(/.*/, socket => { void socket.close().catch(() => {}); });
      const page = await context.newPage();
      await page.route('**/*', async route => {
        const request = route.request(), url = request.url();
        if (url === address) return route.fulfill({ contentType: 'text/html', body: mirrorPageHtml() }).catch(() => {});
        // Only GET requests for what draws the page, through the hosted private-network guard; nothing else leaves.
        if (request.method() === 'GET' && /^https?:/i.test(url) && MIRROR_RESOURCES.has(request.resourceType())) {
          try { await env.allowRequest?.(url); } catch { return route.abort('blockedbyclient').catch(() => {}); }
          return route.continue().catch(() => {});
        }
        return route.abort('blockedbyclient').catch(() => {});
      });
      await page.goto(address);
      this.mirror = { context, page, queue: [], feeding: Promise.resolve(), syncCookies: true, stopFrames: keepRecordingCurrent(page), failed: false, fed: 0 };
    } catch (error) { await context.close().catch(() => {}); throw error; }
  }

  /** Queues a masked event for the mirror; a full snapshot (a page load) also brings the test's cookies across. */
  private feedMirror(event: MaskedEvent): void {
    const mirror = this.mirror;
    if (!mirror || mirror.failed) return;
    mirror.queue.push(event.json);
    if (event.snapshot) mirror.syncCookies = true;
    mirror.timer ??= setTimeout(() => { mirror.timer = undefined; mirror.feeding = mirror.feeding.then(() => this.flushMirror(mirror)); }, MIRROR_BATCH_MS);
  }

  private async flushMirror(mirror: Mirror): Promise<void> {
    if (mirror.failed || !mirror.queue.length) return;
    const batch = mirror.queue;
    mirror.queue = [];
    if (mirror.syncCookies && this.context && this.stage !== 'closed') {
      mirror.syncCookies = false;
      try { const cookies = await this.context.cookies(); await mirror.context.clearCookies(); if (cookies.length) await mirror.context.addCookies(cookies); } catch { /* the next page load tries again */ }
    }
    try {
      // One string per batch: the events are already masked JSON, so nothing walks them again on the way.
      await mirror.page.evaluate(json => (globalThis as unknown as { __zcFeed(json: string): void }).__zcFeed(json), `[${batch.join(',')}]`);
      mirror.fed += batch.length;
    } catch { mirror.failed = true; this.recordingProblem ??= RECORDING_STOPPED; }
  }

  /** A dropped event shows in the mirror, and so in its video, as a banner; the next page load draws the page whole again. */
  private recordingGap(reason: GapReason): void {
    this.gapped = true;
    const mirror = this.mirror;
    if (reason === 'recorder-failed' || !mirror || mirror.failed) return;
    mirror.feeding = mirror.feeding.then(() => mirror.page.evaluate('window.__zcGap()')).then(() => {}, () => {});
  }

  /** Feeds what is left, lets the mirror draw it, then closes the mirror and keeps its video. A recording that could
   * not start or stopped early keeps no video and throws, so the run reports it rather than a video that just freezes. */
  private async saveMirror(): Promise<string | undefined> {
    const mirror = this.mirror;
    try {
      if (mirror) {
        if (mirror.timer) { clearTimeout(mirror.timer); mirror.timer = undefined; mirror.feeding = mirror.feeding.then(() => this.flushMirror(mirror)); }
        if (!await settles(mirror.feeding, MIRROR_FLUSH_MS)) { mirror.failed = true; this.recordingProblem ??= RECORDING_STOPPED; }
      }
      if (this.recordingProblem) throw new Error(this.recordingProblem);
      // Nothing was recorded: a page that loaded nothing has nothing to show, but one whose events were all dropped does.
      if (!mirror?.fed) { if (this.gapped) throw new Error(RECORDING_NOT_STARTED); return undefined; }
      await new Promise(resolve => setTimeout(resolve, MIRROR_SETTLE_MS));
      const video = mirror.page.video();
      await this.closeMirror();
      if (!video) return undefined;
      const path = join(this.env.videoDir, 'recording.webm');
      await video.saveAs(path);
      return path;
    } finally { await this.closeMirror(); }
  }

  private async closeMirror(): Promise<void> {
    const mirror = this.mirror;
    if (!mirror) return;
    this.mirror = undefined;
    if (mirror.timer) clearTimeout(mirror.timer);
    mirror.stopFrames();
    await mirror.context.close().catch(() => {});
  }

  async releaseNavigationGuard(): Promise<void> { await this.releaseGuard?.(); }

  private requireContext(): BrowserContext { if (!this.context) throw new ExecutionError('infrastructure', 'No browser context is open.'); return this.context; }
  private requirePage(): Page { if (!this.page) throw new ExecutionError('infrastructure', 'No browser page is open.'); return this.page; }
}
