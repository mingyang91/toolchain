import {spawn} from "node:child_process";
import {writeFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";

export const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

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
  #process;
  #log = "";
  #pending = new Map();
  #message = "";
  #next = 1;
  #exited;

  constructor(profile, executable = chromePath) {
    this.#process = spawn(executable, [
      `--user-data-dir=${profile}`, "--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
      "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-sync",
      "--disable-component-update", "--use-mock-keychain", "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding", "--proxy-server=http://127.0.0.1:1", "--proxy-bypass-list=127.0.0.1;localhost",
      "--host-resolver-rules=EXCLUDE localhost, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND", "about:blank",
    ], {stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"]});
    this.#process.stderr.setEncoding("utf8").on("data", data => { this.#log = (this.#log + data).slice(-32_768); });
    this.#process.stdio[3].on("error", () => {});
    this.#process.stdio[4].setEncoding("utf8").on("data", data => this.#receive(data));
    this.#exited = new Promise(resolve => {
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
      this.#message = this.#message.slice(end + 1);
      this.#pending.get(reply.id)?.(reply);
      end = this.#message.indexOf("\0");
    }
  }

  command(method, params = {}, sessionId) {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const alarm = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 10_000);
      this.#pending.set(id, reply => {
        this.#pending.delete(id);
        clearTimeout(alarm);
        if (reply.error) reject(new Error(`${method}: ${reply.error.message}`));
        else resolve(reply.result);
      });
      this.#process.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + "\0");
    });
  }

  async targets(type) {
    const {targetInfos} = await this.command("Target.getTargets", {filter: [{type}]});
    return targetInfos;
  }

  async attach(targetId) {
    const {sessionId} = await this.command("Target.attachToTarget", {targetId, flatten: true});
    return sessionId;
  }

  async page(url) {
    const {targetId} = await this.command("Target.createTarget", {url});
    return {targetId, session: await this.attach(targetId)};
  }

  async evaluate(sessionId, expression, userGesture = false) {
    const {result, exceptionDetails} = await this.command("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true, userGesture,
    }, sessionId);
    if (exceptionDetails) throw new Error(result.description?.split("\n")[0] ?? exceptionDetails.text);
    return result.value;
  }

  async navigate(session, url) {
    const {errorText} = await this.command("Page.navigate", {url}, session);
    if (errorText) throw new Error(errorText);
    await until("navigation", async () => await this.evaluate(session,
      `document.readyState === 'complete' && location.href === ${JSON.stringify(url)}`));
  }

  async popup(id, page, url) {
    await this.command("Page.bringToFront", {}, page.session);
    const target = await until("active browser tab", async () => (await this.targets("tab")).find(tab => tab.url === url));
    await this.command("Extensions.triggerAction", {id, targetId: target.targetId});
    const app = `chrome-extension://${id}/popup.html`;
    const popup = await until("toolbar popup target", async () => (await this.targets("page")).find(target => target.url === app));
    return {targetId: popup.targetId, session: await this.attach(popup.targetId)};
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
  }
}
