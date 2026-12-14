export const limit = 524288;
export const wireBytes = (data: unknown) => 4 + new TextEncoder().encode(JSON.stringify(data)).length;
export type Row = Record<string, any>;
export function isVerdict(value: unknown, id: string): value is Row {
  if (!value || typeof value !== "object") return false;
  const data = value as Row;
  const keys = Object.keys(data).sort().join(",");
  return (
    data.v === 2 &&
    data.id === id &&
    !!id &&
    wireBytes(data) <= limit &&
    ((data.ok === true &&
      keys === "id,ok,result,v" &&
      !!data.result &&
      typeof data.result === "object" &&
      !Array.isArray(data.result)) ||
      (data.ok === false && data.clear === true && keys === "clear,error,id,ok,v" && typeof data.error === "string"))
  );
}

type Pending = {resolve: (v: Row) => void; reject: (error: Error) => void};
type Operation = "groups" | "members" | "check" | "preview" | "offers" | "preflight";
function validFields(op: Operation, fields: Row) {
  const keys = Object.keys(fields).sort().join(",");
  if (op === "offers") return keys === "";
  if (typeof fields.revision !== "string" || !fields.revision) return false;
  if (op === "preflight") return keys === "ref,revision" && typeof fields.ref === "string" && !!fields.ref;
  if (op === "groups" || op === "members")
    return keys === "after,revision" && Number.isSafeInteger(fields.after) && fields.after >= 0;
  if (op === "preview")
    return (
      keys === "frame,revision,side,ticket" &&
      (fields.side === "a" || fields.side === "b") &&
      typeof fields.ticket === "string" &&
      !!fields.ticket &&
      Number.isSafeInteger(fields.frame) &&
      fields.frame >= 0
    );
  const b = fields.binding;
  return (
    op === "check" &&
    keys === "binding,revision" &&
    b &&
    Object.keys(b).sort().join(",") === "a,b,library,proof,relation,ta,tb" &&
    Object.values(b).every((v) => typeof v === "string" && !!v)
  );
}

export class Link {
  private port?: ChromePort;
  private pending = new Map<string, Pending>();
  private handshake?: Promise<void>;
  private idle?: ReturnType<typeof setTimeout>;
  private offered = new Map<string, number>();
  private generation?: string;
  constructor(private clear: (reason?: string) => void) {}

  close(reason = "host_unavailable") {
    this.offered.clear();
    this.generation = undefined;
    const port = this.port;
    this.port = undefined;
    this.handshake = undefined;
    clearTimeout(this.idle);
    for (const call of this.pending.values()) call.reject(new Error(reason));
    this.pending.clear();
    port?.disconnect();
    this.clear(reason);
  }

  private async open() {
    const port = (this.port = chrome.runtime.connectNative("org.local.mfp"));
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port === this.port) this.close();
    });
    port.onMessage.addListener((value) => {
      if (this.port !== port) return;
      const id = (value as Row)?.id;
      const call = this.pending.get(id);
      if (!call || !isVerdict(value, id)) return this.close("protocol_error");
      this.pending.delete(id);
      if (value.ok) call.resolve(value.result);
      else {
        call.reject(new Error(value.error));
        this.close(value.error);
      }
    });
    const ack = await this.#send("hello", {}, 6000);
    if (ack.protocol !== 2 || ack.ready !== true || ack.max_frame !== limit) {
      this.close("protocol_error");
      throw new Error("protocol_error");
    }
  }

  async #send(op: Operation | "hello", fields: Row, timeout_ms: number) {
    if (op !== "hello" && !validFields(op, fields)) throw new Error("protocol_error");
    const id = crypto.randomUUID();
    const request = {...fields, op, v: 2, id, timeout_ms};
    const bytes = wireBytes(request);
    if (bytes > limit) {
      this.clear();
      throw new Error("protocol_error");
    }
    clearTimeout(this.idle);
    const timer = setTimeout(() => this.close("timeout"), timeout_ms);
    try {
      return await new Promise<Row>((resolve, reject) => {
        this.pending.set(id, {resolve, reject});
        this.port!.postMessage(request);
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
      if (!this.pending.size && this.port)
        this.idle = setTimeout(() => this.close(), op === "offers" || op === "preflight" ? 900000 : 120000);
    }
  }

  async call(op: Operation, fields: Row, signal?: AbortSignal) {
    if (!validFields(op, fields)) throw new Error("protocol_error");
    signal?.throwIfAborted();
    if (op === "offers") this.offered.clear();
    if (op === "preflight") {
      const expires = this.offered.get(fields.ref);
      this.offered.delete(fields.ref);
      const remaining = (expires ?? 0) - Date.now();
      if (!this.port || remaining <= 0) throw new Error("expired");
      if (fields.revision !== this.generation) throw new Error("stale");
      return this.#send(op, fields, Math.min(900000, remaining));
    }
    const hello = (this.handshake ??= this.open());
    try {
      await hello;
    } catch (error) {
      if (this.handshake === hello) this.close();
      throw error;
    }
    signal?.throwIfAborted();
    if (!this.port) throw new Error("host_unavailable");
    const abort = () => this.clear();
    signal?.addEventListener("abort", abort, {once: true});
    try {
      const port = this.port;
      const result = await this.#send(op, fields, 45000);
      signal?.throwIfAborted();
      if (port !== this.port) throw new Error("host_unavailable");
      if (op === "offers") {
        this.generation = result.revision;
        if (Array.isArray(result.items) && result.items.length <= 32)
          for (const item of result.items)
            if (Number.isSafeInteger(item?.expires_ms)) this.offered.set(item.ref, item.expires_ms);
      }
      return result;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
}

export function unambiguous(row: Row) {
  if (row.relation === "screenshot" && ((row.frames?.length ?? 0) > 1 || (row.segments?.length ?? 0) > 1)) return false;
  return (
    row.still == null &&
    !row.ambiguity &&
    (row.ambiguous === undefined || (Array.isArray(row.ambiguous) && row.ambiguous.length === 0))
  );
}
