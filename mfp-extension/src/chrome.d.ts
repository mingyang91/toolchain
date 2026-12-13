// The subset of Manifest V3 APIs used by this extension.
interface ChromeEvent<T extends unknown[]> {
  addListener(callback: (...args: T) => void): void;
  removeListener(callback: (...args: T) => void): void;
}

interface ChromeTab {
  id?: number;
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

interface ChromeRequest {
  tabId: number;
  frameId: number;
  documentId?: string;
  documentLifecycle?: string;
  initiator?: string;
  url: string;
  type: string;
  method: string;
  statusCode: number;
  responseHeaders?: {name: string; value?: string}[];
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
    connectNative(host: string): ChromePort;
    openOptionsPage(): Promise<void>;
    onInstalled: ChromeEvent<[]>;
    onStartup: ChromeEvent<[]>;
  };
  scripting: {
    executeScript(details: {
      target: {tabId: number; frameIds?: number[]; allFrames?: boolean};
      files?: string[];
      func?: () => unknown;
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
    onUpdated: ChromeEvent<[number, {status?: string}, ChromeTab]>;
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
  action: {
    setBadgeText(details: {tabId: number; text: string}): Promise<void>;
    setBadgeBackgroundColor(details: {tabId: number; color: string}): Promise<void>;
  };
  webRequest: {
    onHeadersReceived: {
      addListener(callback: (details: ChromeRequest) => void,
                  filter: {urls: string[]}, options: ["responseHeaders"]): void;
      removeListener(callback: (details: ChromeRequest) => void): void;
    };
  };
};
