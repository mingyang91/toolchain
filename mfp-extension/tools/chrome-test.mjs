import {spawn} from "node:child_process";
import {writeFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import assert from "node:assert/strict";
import {isAbsolute, join} from "node:path";

export const chromePath = process.env.MFP_CHROME;

export async function until(label, evaluate, milliseconds = 7000) {
  const expires = Date.now() + milliseconds;
  let failure;
  while (Date.now() < expires) {
    try {
      const value = await evaluate();
      if (value) return value;
    } catch (error) {
      failure = error;
    }
    await delay(70);
  }
  throw new Error(`waiting for ${label}${failure ? ` (${failure.message})` : ""}`);
}

export class ChromeTest {
  #audit = {pages: 0, externalRequests: 0, extensionResources: 0, permissions: [], origins: []};
  #process;
  #log = "";
  #pending = new Map();
  #message = "";
  #next = 1;
  #exited;

  constructor(profile, executable = chromePath) {
    assert.ok(executable && isAbsolute(executable), "Set MFP_CHROME to the Chrome executable");
    this.#process = spawn(
      executable,
      [
        `--user-data-dir=${profile}`,
        "--headless=new",
        "--remote-debugging-pipe",
        "--enable-unsafe-extension-debugging",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-component-update",
        "--use-mock-keychain",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "about:blank",
      ],
      {stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"]},
    );
    this.#process.stderr.setEncoding("utf8").on("data", (data) => {
      this.#log = (this.#log + data).slice(-32_768);
    });
    this.#process.stdio[3].on("error", () => {});
    this.#process.stdio[4].setEncoding("utf8").on("data", (data) => this.#receive(data));
    this.#exited = new Promise((resolve) => {
      const closed = () => {
        for (const finish of this.#pending.values()) finish({error: {message: "Chrome exited"}});
        this.#pending.clear();
        resolve();
      };
      this.#process.once("exit", closed);
      this.#process.once("error", closed);
    });
  }

  #receive(data) {
    this.#message += data;
    let end = this.#message.indexOf("\0");
    while (end >= 0) {
      const reply = JSON.parse(this.#message.slice(0, end));
      if (reply.method === "Network.requestWillBeSent") {
        const u = reply.params.request.url;
        if (/^(https?|wss?|ftp):/i.test(u)) this.#audit.externalRequests++;
        if (u.startsWith("chrome-extension:")) this.#audit.extensionResources++;
      }
      if (reply.method === "Network.webSocketCreated") this.#audit.externalRequests++;
      this.#message = this.#message.slice(end + 1);
      this.#pending.get(reply.id)?.(reply);
      end = this.#message.indexOf("\0");
    }
  }

  command(method, params = {}, sessionId) {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const alarm = setTimeout(
        () => {
          this.#pending.delete(id);
          reject(new Error(`${method} timed out`));
        },
        method === "Runtime.evaluate" ? 60000 : 10000,
      );
      this.#pending.set(id, (reply) => {
        this.#pending.delete(id);
        clearTimeout(alarm);
        if (reply.error) reject(new Error(`${method}: ${reply.error.message}`));
        else resolve(reply.result);
      });
      this.#process.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + "\0");
    });
  }

  async attach(targetId) {
    const {sessionId} = await this.command("Target.attachToTarget", {targetId, flatten: true});
    return sessionId;
  }

  async page(url) {
    if (!/^chrome-extension:\/\/[a-p]{32}\/review\/index\.html$/.test(url))
      throw new Error("Expected a local review page");
    const {targetId} = await this.command("Target.createTarget", {url: "about:blank"});
    const session = await this.attach(targetId);
    await this.command("Network.enable", {}, session);
    await this.command("Network.setCacheDisabled", {cacheDisabled: true}, session);
    await this.command("Network.setBlockedURLs", {urls: ["http://*", "https://*", "ws://*", "wss://*"]}, session);
    await this.command("Page.navigate", {url}, session);
    const grants = await until("local extension permissions", () =>
      this.evaluate(
        session,
        "document.readyState==='complete' && location.protocol==='chrome-extension:' && chrome.permissions.getAll()",
      ),
    );
    const {permissions, origins} = grants;
    assert.deepEqual(permissions, ["nativeMessaging"]);
    assert.deepEqual(origins, []);
    Object.assign(this.#audit, {permissions, origins});
    this.#audit.pages++;
    return {targetId, session};
  }

  async evaluate(sessionId, expression, userGesture = false) {
    const {result, exceptionDetails} = await this.command(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture,
      },
      sessionId,
    );
    if (exceptionDetails) throw new Error(result.description?.split("\n")[0] ?? exceptionDetails.text);
    return result.value;
  }

  async capture(session, path) {
    const screenshot = await this.command("Page.captureScreenshot", {format: "png"}, session);
    await writeFile(path, Buffer.from(screenshot.data, "base64"));
  }

  async close(path) {
    try {
      await this.command("Browser.close");
    } catch {
      this.#process.kill();
    }
    const timed = setTimeout(() => this.#process.kill("SIGKILL"), 3000);
    await this.#exited;
    clearTimeout(timed);
    await writeFile(path, this.#log);
    await writeFile(join(path, "..", "audit.json"), JSON.stringify(this.#audit, null, 2));
    assert.equal(this.#audit.externalRequests, 0);
  }
}
