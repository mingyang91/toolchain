import {classify, CONTENT_LIMIT, hash, hostPattern, httpOrigin, isHitAction, isStream, parseSource,
  type HitAction, type Media, type NetworkKind, type Settings, type SiteAction} from "./media.js";
import {HOST, isVerdict, VERSION, type LookupShallow, type VerdictStatus} from "./protocol.generated.js";
import {shallow} from "./probe.js";
import {type PopupState, type ResultCode, type Row} from "./view.js";

const SCRIPT_ID = "observe-media";
const STATE = "pages";
const CONFIG = "settings";
const MAX_TABS = 32;
const MAX_FRAMES = 8;
const MAX_OBSERVATIONS = 16;
const OBSERVATION_MS = 45_000;
const EARLY_RESPONSE_MS = 3000;
const PER_PAGE = 12;
const PER_MINUTE = 24;
const MAX_JOBS = 8;
const CONCURRENCY = 2;
const instance = crypto.randomUUID();

interface Context {
  tab: number;
  top: string;
  topOrigin: string;
  frame: number;
  document: string;
  origin: string;
}

interface Item {
  proof?: string;
  slot: number;
  key: string;
  media: Media;
  code?: ResultCode;
  site?: string;
}

interface Observation {
  id: string;
  proof?: string;
  key: string;
  kind: NetworkKind;
  site: string;
  at: number;
}

interface SavedResult extends Row { owner?: string }

interface Frame {
  document: string;
  origin: string;
  items: Item[];
  results: Record<string, SavedResult>;
  observed: Observation[];
  overflowUntil: number;
}

interface Page {
  document: string;
  origin: string;
  frames: Record<number, Frame>;
  started: number;
  seen: number;
}

interface State { tabs: Record<number, Page>; starts: number[] }

interface Job {
  context: Context;
  source: URL;
  key: string;
  slot: number;
  media: Media;
  controller: AbortController;
  running?: boolean;
}

const jobs = new Set<Job>();
const earlyResponses = new Map<string, {until: number; items: Observation[]; overflow: boolean}>();
let networkPatterns = "startup";
let lock = Promise.resolve();

async function serial<T>(work: () => Promise<T>): Promise<T> {
  const previous = lock;
  let release!: () => void;
  lock = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

async function readSettings(): Promise<Settings> {
  const persisted = (await chrome.storage.local.get(CONFIG))[CONFIG] as Settings | undefined;
  return persisted ?? {defaultAction: "prompt", sites: {}};
}

async function readState(): Promise<State> {
  return (await chrome.storage.session.get(STATE))[STATE] as State | undefined ?? {tabs: {}, starts: []};
}

async function save(state: State): Promise<void> {
  await chrome.storage.session.set({[STATE]: state});
}

async function hasSite(config: Settings, origin: string): Promise<boolean> {
  return Object.hasOwn(config.sites, origin) && await chrome.permissions.contains({origins: [hostPattern(origin)]});
}

async function currentDocument(tabId: number, frameId: number): Promise<string | undefined> {
  try {
    const [target] = await chrome.scripting.executeScript({target: {tabId, frameIds: [frameId]}, func: () => null});
    return target?.documentId;
  } catch {
    return;
  }
}

async function context(tab: number, frame: number, document: string, origin: string, config: Settings): Promise<Context | undefined> {
  const originOk = await hasSite(config, origin);
  if (!originOk) return;
  const info = await chrome.tabs.get(tab);
  const topOrigin = httpOrigin(info.url);
  if (!topOrigin || info.incognito || info.pendingUrl || !await hasSite(config, topOrigin)) return;
  if (frame === 0 && origin !== topOrigin) return;
  const top = await currentDocument(tab, 0);
  if (!top || (frame === 0 ? top !== document : await currentDocument(tab, frame) !== document)) return;
  return {tab, top, topOrigin, frame, document, origin};
}

function stopJobs(filter: (job: Job) => boolean): void {
  for (const job of jobs) if (filter(job)) job.controller.abort();
}

function openFrame(state: State, ctx: Context): {page: Page; frame: Frame} | undefined {
  let page = state.tabs[ctx.tab];
  if (!page || page.document !== ctx.top) {
    stopJobs(job => job.context.tab === ctx.tab && job.context.top !== ctx.top);
    if (!page && Object.keys(state.tabs).length >= MAX_TABS) {
      const [oldest] = Object.entries(state.tabs).sort((left, right) => left[1].seen - right[1].seen);
      stopJobs(job => job.context.tab === Number(oldest[0]));
      delete state.tabs[Number(oldest[0])];
      detached(clearBadge(Number(oldest[0])));
    }
    page = {document: ctx.top, origin: ctx.topOrigin, frames: {}, started: 0, seen: Date.now()};
    state.tabs[ctx.tab] = page;
  }
  page.seen = Date.now();
  let frame = page.frames[ctx.frame];
  if (!frame || frame.document !== ctx.document) {
    if (!frame && Object.keys(page.frames).length >= MAX_FRAMES) return;
    stopJobs(job => job.context.tab === ctx.tab && job.context.frame === ctx.frame && job.context.document !== ctx.document);
    frame = {document: ctx.document, origin: ctx.origin, items: [], results: {}, observed: [], overflowUntil: 0};
    page.frames[ctx.frame] = frame;
  }
  const stagingKey = responseKey(ctx.tab, ctx.frame, ctx.document, ctx.origin);
  const early = earlyResponses.get(stagingKey);
  earlyResponses.delete(stagingKey);
  if (early && early.until >= Date.now()) {
    for (const item of early.items) remember(frame, item);
    if (early.overflow) frame.overflowUntil = Date.now() + OBSERVATION_MS;
  }
  return {page, frame};
}

function recent(frame: Frame): Observation[] {
  const threshold = Date.now() - OBSERVATION_MS;
  return frame.observed.filter(item => item.at >= threshold);
}

function remember(frame: Frame, item: Observation): void {
  frame.observed = recent(frame).filter(entry => entry.key !== item.key);
  if (frame.observed.length >= MAX_OBSERVATIONS) {
    frame.observed.shift();
    frame.overflowUntil = Date.now() + OBSERVATION_MS;
  }
  frame.observed.push(item);
}

function responseKey(tab: number, frame: number, document: string, origin: string): string {
  return `${tab}/${frame}/${document}/${origin}`;
}

function rememberEarly(key: string, item: Observation): void {
  const now = Date.now();
  for (const [pending, state] of earlyResponses) if (state.until < now) earlyResponses.delete(pending);
  let record = earlyResponses.get(key);
  if (!record) {
    if (earlyResponses.size >= MAX_TABS) return;
    record = {until: now + EARLY_RESPONSE_MS, items: [], overflow: false};
    earlyResponses.set(key, record);
  }
  record.items = record.items.filter(entry => entry.key !== item.key);
  if (record.items.length >= MAX_OBSERVATIONS) {
    record.items.shift();
    record.overflow = true;
  }
  record.items.push(item);
}

function rows(page: Page): Row[] {
  const output: Row[] = [];
  for (const frame of Object.values(page.frames)) {
    const sightings = recent(frame);
    const bound = new Set(frame.items.filter(item => !item.code).map(item => item.key));
    const blobCandidates = sightings.filter(item => !bound.has(item.key) &&
      (item.kind === "hls" || item.kind === "dash" || item.kind === "video"));
    const blobs = frame.items.filter(item => item.code === "blob_unknown");
    const locked = frame.items.some(item => item.code === "protected");
    const locations = new Map<string, Item>();
    for (const item of frame.items) {
      if (!locations.has(item.key) || item.code === "protected") locations.set(item.key, item);
    }
    for (const item of locations.values()) {
      if (item.code === "blob_unknown") {
        const eligible = locked ? [] : blobCandidates;
        const matches = item.proof ? eligible.filter(candidate => candidate.proof === item.proof) : [];
        const ids = (matches.length ? matches : eligible).map(candidate => candidate.id).filter(Boolean);
        if (matches.length === 1 && frame.overflowUntil <= Date.now() && ids.length === 1) {
          output.push({media: "video", code: "blob_verified", resourceIds: ids,
            objectSlot: item.slot, localBytes: Number(item.proof?.split(":")[1]), requests: 0, bytes: 0});
          continue;
        }
        if (frame.overflowUntil > Date.now() || blobCandidates.length > 1 || (blobs.length > 1 && blobCandidates.length)) {
          output.push({media: "video", code: "blob_ambiguous", resourceIds: ids, requests: 0, bytes: 0});
        } else if (blobCandidates.length === 1 && !locked) {
          output.push({media: "video", code: "blob_candidate", via: blobCandidates[0].kind,
            resourceIds: ids, site: blobCandidates[0].site, requests: 0, bytes: 0});
        } else output.push({media: "video", code: "blob_unknown", requests: 0, bytes: 0});
        continue;
      }
      const row = frame.results[item.key];
      if (item.code) output.push({media: item.media, code: item.code,
        requests: row ? row.requests : 0, bytes: row ? row.bytes : 0});
      else if (row) {
        const code = row.code === "checking" && row.owner !== instance ? "interrupted" : row.code;
        output.push({media: row.media, code, requests: row.requests, bytes: row.bytes});
      }
    }
    for (const sighting of sightings) {
      if (locked || locations.has(sighting.key) || (blobs.length && blobCandidates.includes(sighting))) continue;
      if (isStream(sighting.kind) || sighting.kind === "video") {
        output.push({media: "video", code: sighting.kind === "video" ? "network_video" : sighting.kind, requests: 0, bytes: 0});
      }
    }
  }
  return output.slice(0, CONTENT_LIMIT);
}

async function clearBadge(tabId: number): Promise<void> {
  await chrome.action.setBadgeText({tabId, text: ""});
}

async function badge(tabId: number, page: Page, config: Settings): Promise<void> {
  const action = actionFor(config, page.origin);
  const current = rows(page);
  const seen = current.some(row => (row.code === "hit" && action !== "skip") ||
    row.code === "source_alias" || row.code === "legacy_hit");
  if (seen) {
    await chrome.action.setBadgeBackgroundColor({tabId, color: "#1b6757"});
    await chrome.action.setBadgeText({tabId, text: "疑"});
  } else if (current.some(row => row.code === "protected")) {
    await chrome.action.setBadgeBackgroundColor({tabId, color: "#675039"});
    await chrome.action.setBadgeText({tabId, text: "护"});
  } else if (current.some(row => row.code === "checking")) {
    await chrome.action.setBadgeBackgroundColor({tabId, color: "#465670"});
    await chrome.action.setBadgeText({tabId, text: "…"});
  } else if (current.some(row => row.code === "miss")) {
    await chrome.action.setBadgeBackgroundColor({tabId, color: "#465670"});
    await chrome.action.setBadgeText({tabId, text: "浅"});
  } else await clearBadge(tabId);
}

function actionFor(settings: Settings, origin: string): HitAction {
  const mode = settings.sites[origin];
  return isHitAction(mode) ? mode : settings.defaultAction;
}

function detached(work: Promise<unknown>): void {
  void work.catch(() => undefined);
}

function nativeLookup(size: number, digest: string, signal: AbortSignal): Promise<VerdictStatus> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve("host_unavailable");
    const request: LookupShallow = {version: VERSION, request_id: crypto.randomUUID(), op: "lookup.shallow",
      size_bytes: size, prefix_sha256: digest};
    let port: ChromePort;
    try {
      port = chrome.runtime.connectNative(HOST);
    } catch {
      return resolve("host_unavailable");
    }
    let settled = false;
    const finish = (status: VerdictStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal.removeEventListener("abort", abort);
      try { port.disconnect(); } catch { /* Chrome already closed the port. */ }
      resolve(status);
    };
    const abort = () => finish("host_unavailable");
    const deadline = setTimeout(() => finish("timeout"), 6500);
    signal.addEventListener("abort", abort, {once: true});
    port.onMessage.addListener(value => finish(isVerdict(value, request.request_id) ? value.status : "protocol_error"));
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      finish("host_unavailable");
    });
    try {
      port.postMessage(request);
    } catch {
      finish("host_unavailable");
    }
  });
}

function frameFor(state: State, target: Context): Frame | undefined {
  const page = state.tabs[target.tab];
  const frame = page?.frames[target.frame];
  return page?.document === target.top && frame?.document === target.document ? frame : undefined;
}

async function runJob(job: Job): Promise<void> {
  const signal = job.controller.signal;
  const target = job.context;
  let protectedNow = false;
  const result = await shallow({source: job.source, media: job.media, signal, lookup: nativeLookup,
    authorized: async () => {
      if (signal.aborted) return false;
      const config = await readSettings();
      if (!await hasSite(config, job.source.origin) || !await context(target.tab, target.frame, target.document, target.origin, config)) return false;
      const frame = frameFor(await readState(), target);
      if (!frame?.items.some(item => item.key === job.key && !item.code)) return false;
      if (job.media === "video") {
        const status = await chrome.tabs.sendMessage(target.tab, {type: "checkProtection", slot: job.slot}, {documentId: target.document});
        if (status === "protected") protectedNow = true;
        if (status !== "clear") return false;
      }
      return !signal.aborted;
    }});
  if (protectedNow) result.code = "protected";
  await serial(async () => {
    const state = await readState();
    const frame = frameFor(state, target);
    if (!frame || frame.results[job.key]?.owner !== instance) return;
    frame.results[job.key] = {media: job.media, site: job.source.origin, ...result};
    await save(state);
    const config = await readSettings();
    if (await context(target.tab, target.frame, target.document, target.origin, config)) {
      await badge(target.tab, state.tabs[target.tab], config);
    }
  });
}

function pump(): void {
  let active = [...jobs].filter(job => job.running).length;
  for (const job of jobs) {
    if (active >= CONCURRENCY) break;
    if (job.running) continue;
    job.running = true;
    active++;
    detached((async () => {
      try {
        await runJob(job);
      } finally {
        jobs.delete(job);
        pump();
      }
    })());
  }
}

function identity(sender: ChromeSender): {tab: number; frame: number; document: string; origin: string} | undefined {
  const origin = httpOrigin(sender.url);
  const tab = sender.tab?.id;
  if (origin && origin === sender.origin && tab !== undefined && tab >= 0 && !sender.tab?.incognito &&
      sender.frameId !== undefined && sender.documentId && sender.documentLifecycle === "active") {
    return {tab, frame: sender.frameId, document: sender.documentId, origin};
  }
}

async function itemsFrom(input: unknown[], config: Settings, frame: Frame): Promise<{item: Item; source?: URL}[]> {
  const items: {item: Item; source?: URL}[] = [];
  const slots = new Set<number>();
  for (const value of input) {
    if (!value || typeof value !== "object") continue;
    const data = value as Record<string, unknown>;
    const {slot, media} = data;
    if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot <= 0 || slots.has(slot) ||
        (media !== "image" && media !== "video") || typeof data.protected !== "boolean") continue;
    slots.add(slot);
    if (data.protected && media === "video") {
      const previous = frame.items.find(item => item.slot === slot);
      items.push({item: {key: previous?.key ?? `protected:${slot}`, slot, media, code: "protected"}});
      continue;
    }
    const source = parseSource(data.url);
    if (!source) continue;
    const key = await hash(new TextEncoder().encode(source.href));
    if (source.protocol === "blob:") {
      if (media === "video" && source.origin === frame.origin) items.push({item: {key, slot, media, code: "blob_unknown", proof: typeof data.proof === "string" && data.proof.length <= 100 ? data.proof : undefined}});
      continue;
    }
    const kind = recent(frame).find(entry => entry.key === key)?.kind ?? classify(source, null);
    const authorized = await hasSite(config, source.origin);
    const code = !authorized ? "source_denied" : isStream(kind) ? kind : undefined;
    items.push({item: {key, slot, media, code, site: source.origin}, source});
  }
  return items;
}

async function observe(sender: ChromeSender, input: unknown[]): Promise<boolean> {
  const id = identity(sender);
  if (!id || input.length > CONTENT_LIMIT) return false;
  let added = false;
  const accepted = await serial(async () => {
    const config = await readSettings();
    const ctx = await context(id.tab, id.frame, id.document, id.origin, config);
    if (!ctx) return false;
    const state = await readState();
    const opened = openFrame(state, ctx);
    if (!opened) return false;
    const {page, frame} = opened;
    const candidates = await itemsFrom(input, config, frame);
    frame.items = candidates.map(({item}) => item);
    const restricted = new Set(frame.items.filter(item => item.code === "protected" || isStream(item.code as NetworkKind)).map(item => item.key));
    stopJobs(job => job.context.document === ctx.document && (restricted.has(job.key) ||
      !frame.items.some(item => item.key === job.key && item.slot === job.slot && !item.code)));
    state.starts = state.starts.filter(at => at > Date.now() - 60_000);
    const queued: Job[] = [];
    for (const {item, source} of candidates) {
      if (!source || item.code || restricted.has(item.key) || frame.results[item.key]) continue;
      if (page.started >= PER_PAGE || state.starts.length >= PER_MINUTE || jobs.size + queued.length >= MAX_JOBS) {
        item.code = "busy";
        continue;
      }
      state.starts.push(Date.now());
      page.started++;
      frame.results[item.key] = {code: "checking", media: item.media, site: source.origin, owner: instance};
      queued.push({context: ctx, source, key: item.key, slot: item.slot, media: item.media, controller: new AbortController()});
    }
    await save(state);
    for (const job of queued) jobs.add(job);
    added = queued.length > 0;
    await badge(ctx.tab, page, config);
    return true;
  });
  if (added) pump();
  return accepted;
}

async function network(details: ChromeRequest, source: URL, origin: string, kind: NetworkKind, proof?: string): Promise<void> {
  const document = details.documentId;
  if (!document) return;
  await serial(async () => {
    const config = await readSettings();
    if (!await hasSite(config, source.origin) || !await hasSite(config, origin)) return;
    const ctx = await context(details.tabId, details.frameId, document, origin, config);
    const key = await hash(new TextEncoder().encode(source.href));
    const observation = {id: crypto.randomUUID(), key, kind, proof, site: source.origin, at: Date.now()};
    if (!ctx) {
      // Headers can precede the committed tab metadata. Keep only a short-lived
      // digest until an authorized document with the exact browser identity arrives.
      const tab = await chrome.tabs.get(details.tabId);
      const top = httpOrigin(tab.pendingUrl ?? tab.url);
      if (top && !tab.incognito && (details.frameId !== 0 || top === origin) && await hasSite(config, top)) {
        rememberEarly(responseKey(details.tabId, details.frameId, document, origin), observation);
      }
      return;
    }
    const state = await readState();
    const opened = openFrame(state, ctx);
    if (!opened) return;
    const {page, frame} = opened;
    remember(frame, observation);
    if (isStream(kind)) {
      for (const item of frame.items) if (item.key === key && item.code !== "protected") item.code = kind;
      stopJobs(job => job.context.document === ctx.document && job.key === key);
    }
    await save(state);
    await badge(ctx.tab, page, config);
  });
}

async function forgetTab(tabId: number): Promise<void> {
  stopJobs(job => job.context.tab === tabId);
  for (const key of earlyResponses.keys()) if (key.startsWith(`${tabId}/`)) earlyResponses.delete(key);
  await serial(async () => {
    const state = await readState();
    if (state.tabs[tabId]) {
      delete state.tabs[tabId];
      await save(state);
    }
    await clearBadge(tabId);
  });
}

async function updateScripts(config: Settings): Promise<void> {
  const matches = [...new Set(Object.keys(config.sites).map(hostPattern))].sort();
  const signature = JSON.stringify(matches);
  if (networkPatterns !== signature) {
    // Rebind after Chrome changes optional host permissions. Chrome already has
    // a synchronous listener during worker startup for wake-up delivery.
    chrome.webRequest.onHeadersReceived.removeListener(networkEvent);
    if (matches.length) chrome.webRequest.onHeadersReceived.addListener(networkEvent, {urls: matches}, ["responseHeaders"]);
    networkPatterns = signature;
  }
  const [script] = await chrome.scripting.getRegisteredContentScripts({ids: [SCRIPT_ID]});
  if (!matches.length) {
    if (script) await chrome.scripting.unregisterContentScripts({ids: [SCRIPT_ID]});
  } else if (!script) {
    await chrome.scripting.registerContentScripts([{id: SCRIPT_ID, matches, js: ["content.js"], allFrames: true, runAt: "document_start"}]);
  } else if (JSON.stringify([...script.matches ?? []].sort()) !== JSON.stringify(matches)) {
    await chrome.scripting.updateContentScripts([{id: SCRIPT_ID, matches}]);
  }
}

async function dropOrigins(origins: Set<string>, config: Settings): Promise<void> {
  if (!origins.size) return;
  earlyResponses.clear();
  stopJobs(job => [job.context.origin, job.context.topOrigin, job.source.origin].some(origin => origins.has(origin)));
  const state = await readState();
  for (const [rawTab, page] of Object.entries(state.tabs)) {
    const tab = Number(rawTab);
    if (origins.has(page.origin)) {
      delete state.tabs[tab];
      detached(clearBadge(tab));
      continue;
    }
    for (const [rawFrame, frame] of Object.entries(page.frames)) {
      if (origins.has(frame.origin)) {
        delete page.frames[Number(rawFrame)];
        continue;
      }
      for (const item of frame.items) {
        if (item.site && origins.has(item.site)) {
          item.code = "source_denied";
        }
      }
      for (const [key, value] of Object.entries(frame.results)) {
        if (value.site && origins.has(value.site)) delete frame.results[key];
      }
      frame.observed = frame.observed.filter(item => !origins.has(item.site));
    }
    detached(badge(tab, page, config));
  }
  await save(state);
}

async function reconcile(): Promise<void> {
  await serial(async () => {
    await chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"});
    const config = await readSettings();
    const revoked = new Set<string>();
    for (const origin of Object.keys(config.sites)) {
      if (!await hasSite(config, origin)) {
        revoked.add(origin);
        delete config.sites[origin];
      }
    }
    if (revoked.size) {
      await chrome.storage.local.set({[CONFIG]: config});
      await dropOrigins(revoked, config);
    }
    await updateScripts(config);
  });
}

async function openExisting(tab: number, origin: string): Promise<void> {
  if (origin !== httpOrigin((await chrome.tabs.get(tab)).url)) return;
  try {
    await chrome.scripting.executeScript({target: {tabId: tab, allFrames: true}, files: ["content.js"]});
  } catch {
    await chrome.scripting.executeScript({target: {tabId: tab}, files: ["content.js"]});
  }
}

async function siteChange(message: Record<string, unknown>, popup: boolean): Promise<boolean> {
  const origin = httpOrigin(message.origin);
  if (!origin || origin !== message.origin) return false;
  const success = await serial(async () => {
    const config = await readSettings();
    if (message.type === "grant") {
      if (!await chrome.permissions.contains({origins: [hostPattern(origin)]})) return false;
      config.sites[origin] ??= "inherit";
    } else if (message.type === "revoke") {
      if (!Object.hasOwn(config.sites, origin)) return false;
      delete config.sites[origin];
      const pattern = hostPattern(origin);
      if (!Object.keys(config.sites).some(site => hostPattern(site) === pattern)) {
        await chrome.permissions.remove({origins: [pattern]});
      }
      await dropOrigins(new Set([origin]), config);
    } else {
      if (!Object.hasOwn(config.sites, origin) || (message.action !== "inherit" && !isHitAction(message.action))) return false;
      config.sites[origin] = message.action;
    }
    await chrome.storage.local.set({[CONFIG]: config});
    await updateScripts(config);
    if (message.type === "siteAction") {
      for (const [tab, page] of Object.entries((await readState()).tabs)) {
        if (page.origin === origin) await badge(Number(tab), page, config);
      }
    }
    return true;
  });
  if (success && message.type === "grant") {
    if (popup && typeof message.tab === "number") detached(openExisting(message.tab, origin));
    for (const [tab, page] of Object.entries((await readState()).tabs)) {
      for (const frame of Object.values(page.frames)) {
        detached(chrome.tabs.sendMessage(Number(tab), {type: "rescan"}, {documentId: frame.document}));
      }
    }
  }
  return success;
}

async function popupState(tab: number): Promise<PopupState> {
  return await serial(async () => {
    const config = await readSettings();
    const info = await chrome.tabs.get(tab);
    const origin = httpOrigin(info.url);
    const authorized = Boolean(origin && await hasSite(config, origin));
    const state = await readState();
    const page = state.tabs[tab];
    const result: PopupState = {authorized, action: origin ? actionFor(config, origin) : config.defaultAction,
      siteAction: (origin && config.sites[origin]) || "inherit", rows: []};
    if (!authorized || info.pendingUrl || !page || page.origin !== origin || page.document !== await currentDocument(tab, 0)) {
      await clearBadge(tab);
      return result;
    }
    let changed = false;
    for (const [rawFrame, frame] of Object.entries(page.frames)) {
      const number = Number(rawFrame);
      if ((number !== 0 && frame.document !== await currentDocument(tab, number)) || !await hasSite(config, frame.origin)) {
        delete page.frames[number];
        changed = true;
      }
    }
    if (changed) await save(state);
    await badge(tab, page, config);
    result.rows = rows(page);
    return result;
  });
}

async function message(value: Record<string, unknown>, sender: ChromeSender): Promise<unknown> {
  if (sender.id !== chrome.runtime.id) return false;
  if (value.type === "canObserve" || value.type === "canSampleBlob" || value.type === "observe") {
    const id = identity(sender);
    if (!id) return false;
    if (value.type === "observe") return Array.isArray(value.items) && await observe(sender, value.items);
    const ctx = await context(id.tab, id.frame, id.document, id.origin, await readSettings());
    if (value.type === "canObserve") return Boolean(ctx);
    const frame = ctx && frameFor(await readState(), ctx);
    return Boolean(frame && recent(frame).some(entry => entry.proof));
  }
  if (sender.tab && sender.url !== chrome.runtime.getURL("options.html")) return false;
  const popup = sender.url === chrome.runtime.getURL("popup.html");
  const options = sender.url === chrome.runtime.getURL("options.html");
  if (!popup && !options) return false;
  if (value.type === "popupState" && popup && typeof value.tab === "number") return await popupState(value.tab);
  if (value.type === "settings" && options) return await readSettings();
  if (value.type === "grant" || value.type === "revoke" || value.type === "siteAction") return await siteChange(value, popup);
  if (value.type === "defaultAction" && options && isHitAction(value.action)) {
    const action = value.action;
    return await serial(async () => {
      const config = await readSettings();
      config.defaultAction = action;
      await chrome.storage.local.set({[CONFIG]: config});
      for (const [tab, page] of Object.entries((await readState()).tabs)) await badge(Number(tab), page, config);
      return true;
    });
  }
  return false;
}

chrome.runtime.onMessage.addListener((value, sender, reply) => {
  if (!value || typeof value !== "object") return;
  detached((async () => {
    try {
      reply(await message(value as Record<string, unknown>, sender));
    } catch {
      reply(false);
    }
  })());
  return true;
});

function networkEvent(details: ChromeRequest): void {
  if (details.tabId < 0 || details.method !== "GET" || details.documentLifecycle !== "active" ||
      !details.documentId || details.statusCode < 200 || details.statusCode >= 300) return;
  const origin = httpOrigin(details.initiator);
  const source = parseSource(details.url);
  if (!origin || !source || source.protocol === "blob:") return;
  const mime = details.responseHeaders?.find(header => header.name.toLowerCase() === "content-type")?.value;
  const kind = classify(source, mime ?? null);
  const header = (name: string) => {
    const values = details.responseHeaders?.filter(entry => entry.name.toLowerCase() === name);
    return values?.length === 1 ? values[0].value : undefined;
  };
  const digest = /^sha-256=:([A-Za-z0-9+/]{43}=):$/.exec(header("content-digest") ?? "")?.[1];
  const length = header("content-length") ?? "";
  const encoding = header("content-encoding");
  const type = mime?.trim().toLowerCase();
  const proof = kind === "video" && details.statusCode === 200 && digest && /^[1-9][0-9]{0,4}$/.test(length) &&
    Number(length) <= 32768 && (!encoding || encoding.toLowerCase() === "identity") &&
    type && /^video\/[a-z0-9.+-]+$/.test(type) ? `${type}:${length}:${digest}` : undefined;
  if (kind) detached(network(details, source, origin, kind, proof));
}

chrome.webRequest.onHeadersReceived.addListener(networkEvent, {urls: ["http://*/*", "https://*/*"]}, ["responseHeaders"]);

chrome.tabs.onUpdated.addListener((tab, change) => {
  if (change.status === "loading") {
    stopJobs(job => job.context.tab === tab);
    detached(serial(async () => { await clearBadge(tab); }));
  }
  if (change.status === "complete") detached(chrome.tabs.sendMessage(tab, {type: "rescan"}));
});
chrome.tabs.onRemoved.addListener(tab => detached(forgetTab(tab)));
chrome.tabs.onReplaced.addListener((_added, removed) => detached(forgetTab(removed)));
chrome.permissions.onRemoved.addListener(() => detached(reconcile()));
chrome.runtime.onInstalled.addListener(() => detached(reconcile()));
chrome.runtime.onStartup.addListener(() => detached(reconcile()));
detached(reconcile());
