import {isVerdict,limit,wireBytes, type Row} from "./wire.js";
export {unambiguous,type Row} from "./wire.js";
export type Sizes = {sentMax: number; replyMax: number};
type Pending = {op:string; sizes?: Sizes; resolve: (v: Row) => void; reject: (error: Error) => void};
export class Link {
  private port?: ChromePort;
  private pending = new Map<string, Pending>();
  private handshake?: Promise<void>;
  private live = false;
  failed=false;
  missingRegistration = false;
  get connected() {return this.live && !!this.port;}
  private idle?: ReturnType<typeof setTimeout>;
  constructor(private clear: () => void) {}

  close(reason = "host_unavailable") {
    const port = this.port;
    this.failed=reason!=="idle"&&reason!=="revoked";
    this.live = false;
    this.port = undefined;
    this.handshake = undefined;
    clearTimeout(this.idle);
    for (const call of this.pending.values()) call.reject(new Error(reason));
    this.pending.clear();
    port?.disconnect();
    this.clear();
  }

  private async open() {
    this.missingRegistration=false;
    const port = (this.port = chrome.runtime.connectNative("org.local.mfp.web"));
    port.onDisconnect.addListener(() => {
      const reason=chrome.runtime.lastError?.message??"";
      if(port===this.port){
        this.missingRegistration=/host (?:was )?not found|access to .*host .*forbidden|host.*not registered|找不到.*主机|未找到.*主机/i.test(reason);
        this.close();
      }
    });
    port.onMessage.addListener((value) => {
      if (this.port !== port) return;
      const id = (value as Row)?.id;
      const call = this.pending.get(id);
      if (!call || !isVerdict(value, id)) return this.close("protocol_error");
      this.pending.delete(id);
      if (call.sizes) call.sizes.replyMax = Math.max(call.sizes.replyMax, wireBytes(value));
      if (value.ok) call.resolve(value.result);
      else {
        this.clear();
        call.reject(new Error(value.error));
      }
    });
    const ack = await this.send("hello", {}, 6000);
    if(this.port!==port)throw new Error("host_unavailable");
    if (ack.protocol !== 2 || ack.ready !== true || ack.max_frame !== limit) {
      this.close("protocol_error");
      throw new Error("protocol_error");
    }
  }

  private async send(op: string, fields: Row, timeout_ms: number, sizes?: Sizes) {
    const id = crypto.randomUUID();
    const request = {...fields, op, v: 2, id, timeout_ms};
    const bytes = wireBytes(request);
    if (bytes > limit) {
      this.clear();
      throw new Error("protocol_error");
    }
    clearTimeout(this.idle);
    const active=this.port;
    const timer = setTimeout(() => {if(this.port===active)this.close("timeout");}, timeout_ms);
    try {
      return await new Promise<Row>((resolve, reject) => {
        this.pending.set(id, {op,resolve, reject, sizes});
        if (sizes) sizes.sentMax = Math.max(sizes.sentMax, bytes);
        this.port!.postMessage(request);
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
      if (!this.pending.size && this.port && active===this.port)
        this.idle = setTimeout(() => {if(active===this.port&&!this.pending.size)this.close("idle");},120000);
    }
  }

  async ready() {
    const hello = (this.handshake ??= this.open());
    try {
      await hello;
    } catch (error) {
      if (this.handshake === hello) this.close();
      throw error;
    }
    if (!this.port || hello !== this.handshake) throw new Error("host_unavailable");
    this.failed=false;this.live = true;
  }

  async call(op: string, fields: Row = {}, signal?: AbortSignal, timeout = 45000, sizes?: Sizes) {
    signal?.throwIfAborted();
    await this.ready();
    signal?.throwIfAborted();
    if (!this.port) throw new Error("host_unavailable");
    const abort = () => {
      this.clear();
      if (fields.job) void this.send("cancel", {job: fields.job}, 3000).catch(() => {});
    };
    signal?.addEventListener("abort", abort, {once: true});
    try {
      const result = await this.send(op, fields, timeout, sizes);
      signal?.throwIfAborted();
      return result;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  revoke() {
    if (!this.port){this.failed=false;return;}
    void this.send("revoke", {}, 2000).catch(() => {});
    this.close("revoked");
  }
}

