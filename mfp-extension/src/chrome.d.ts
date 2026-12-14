interface ChromePort {
  postMessage(value: unknown): void;
  disconnect(): void;
  onMessage: {addListener(listener: (value: unknown) => void): void};
  onDisconnect: {addListener(listener: () => void): void};
}

declare const chrome: {
  runtime: {
    connectNative(name: "org.local.mfp"): ChromePort;
    lastError?: {message?: string};
  };
};
