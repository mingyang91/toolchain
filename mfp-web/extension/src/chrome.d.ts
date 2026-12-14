// The subset of Manifest V3 APIs used by this extension.
interface ChromeEvent<T extends unknown[]> {
  addListener(callback: (...args: T) => void): void;
  removeListener(callback: (...args: T) => void): void;
}

interface ChromeTab {
  id?: number;
  windowId?: number;
  url?: string;
  pendingUrl?: string;
  incognito?: boolean;
}

interface ChromeSender {
  id?: string;
  tab?: ChromeTab;
  url?: string;
  origin?: string;
  frameId?: number;
  documentId?: string;
  documentLifecycle?: string;
}

interface ChromePort {
  postMessage(value: unknown): void;
  disconnect(): void;
  onMessage: ChromeEvent<[unknown]>;
  onDisconnect: ChromeEvent<[]>;
}

interface ChromeStorage {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  setAccessLevel(options: {accessLevel: "TRUSTED_CONTEXTS"}): Promise<void>;
}

interface ChromePermissions {
  origins?: string[];
}

declare const chrome: {
  runtime: {
    id: string;
    lastError?: {message?: string};
    getURL(path: string): string;
    sendMessage(value: unknown): Promise<unknown>;
    onMessage: {
      addListener(callback: (value: unknown, sender: ChromeSender, reply: (value: unknown) => void) => boolean | void): void;
    };
    connectNative(host: "org.local.mfp" | "org.local.mfp.picker" | "org.local.mfp.web"): ChromePort;
    getManifest(): {version: string};
    openOptionsPage(): Promise<void>;
    onInstalled: ChromeEvent<[]>;
    onStartup: ChromeEvent<[]>;
  };
  scripting: {
    executeScript(details: {
      target: {tabId: number; frameIds?: number[]; documentIds?: string[]; allFrames?: boolean};
      files?: string[];
      func?: (...args: never[]) => unknown;
      args?: unknown[];
      world?: "ISOLATED" | "MAIN";
    }): Promise<{frameId: number; documentId: string; result?: unknown}[]>;
    getRegisteredContentScripts(filter?: {ids?: string[]}): Promise<{id: string; matches?: string[]}[]>;
    registerContentScripts(scripts: {
      id: string; matches: string[]; js: string[]; allFrames: boolean; runAt: "document_start";
    }[]): Promise<void>;
    updateContentScripts(scripts: {id: string; matches: string[]}[]): Promise<void>;
    unregisterContentScripts(filter: {ids: string[]}): Promise<void>;
  };
  tabs: {
    query(filter: {active?: boolean; lastFocusedWindow?: boolean}): Promise<ChromeTab[]>;
    get(id: number): Promise<ChromeTab>;
    sendMessage(id: number, value: unknown, options?: {documentId?: string}): Promise<unknown>;
    onUpdated: ChromeEvent<[number, {status?: string; url?: string}, ChromeTab]>;
    onActivated: ChromeEvent<[{tabId: number; windowId: number}]>;
    onRemoved: ChromeEvent<[number]>;
    onReplaced: ChromeEvent<[number, number]>;
  };
  permissions: {
    contains(value: ChromePermissions): Promise<boolean>;
    request(value: ChromePermissions): Promise<boolean>;
    remove(value: ChromePermissions): Promise<boolean>;
    onRemoved: ChromeEvent<[ChromePermissions]>;
  };
  storage: {local: ChromeStorage; session: ChromeStorage; onChanged: ChromeEvent<[Record<string, unknown>, string]>};
  sidePanel: {open(details: {windowId?: number; tabId?: number}): Promise<void>};
  action: {
    setBadgeText(details: {tabId: number; text: string}): Promise<void>;
    setBadgeBackgroundColor(details: {tabId: number; color: string}): Promise<void>;
  };
};
