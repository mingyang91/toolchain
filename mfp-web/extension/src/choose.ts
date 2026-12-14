import {isVerdict, type Row} from "./native.js";

// This host can launch the system picker only. It receives no user input
// from the extension and never hands back a filename or a claim reference.
export function chooseFile(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const port = chrome.runtime.connectNative("org.local.mfp.picker");
    const first = crypto.randomUUID(), second = crypto.randomUUID();
    let greeting = true, done = false;
    const cancel = () => end("cancelled");
    const timer = setTimeout(() => end("timeout"), 300000);
    function end(error?: string) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      port.disconnect();
      if (error) reject(new Error(error));
      else resolve();
    }
    signal.addEventListener("abort", cancel, {once:true});
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      end("picker_unavailable");
    });
    port.onMessage.addListener((msg) => {
      if (done) return;
      if (!isVerdict(msg, greeting ? first : second)) return end("protocol_error");
      if (!msg.ok) return end(msg.error);
      const r:Row=msg.result;
      if (greeting) {
        if (r.protocol !== 2 || r.ready !== true) return end("protocol_error");
        greeting = false;
        port.postMessage({v:2,id:second,op:"pick"});
      } else if (r.offered===true && Number.isSafeInteger(r.expires_ms) && r.expires_ms > Date.now() &&
          r.expires_ms <= Date.now()+900000 && Object.keys(r).sort().join() === "expires_ms,offered") end();
      else end("protocol_error");
    });
    port.postMessage({v:2,id:first,op:"hello"});
  });
}
