(() => {
  const slot = globalThis as typeof globalThis & {__mfp3aSchedule?: () => void};
  if (slot.__mfp3aSchedule) {
    slot.__mfp3aSchedule();
    return;
  }

  type Item = {slot: number; media: "image" | "video"; url?: string; protected: boolean; proof?: string};
  const protectedMedia = new WeakSet<HTMLVideoElement>();
  const identities = new WeakMap<HTMLElement, number>();
  let nextId = 1;
  let previous = "";
  let scheduled = false;
  let dirty = false;
  let current = new Map<number, HTMLVideoElement>();

  function mediaURL(value: string): string | undefined {
    try {
      const url = new URL(value, document.baseURI);
      return value && ["https:", "http:", "blob:"].includes(url.protocol) && url.href.length <= 4096 ? url.href : undefined;
    } catch {
      return;
    }
  }

  function densityCandidates(value: string): {url: string; unit: string; weight: number}[] {
    const candidates = [];
    // A URL token may contain commas. Separators follow its descriptor or trail the URL.
    const tokens = value.slice(0, 16384).matchAll(/(?:^|,)\s*([^\s]+?)(?:\s+([^,]+)|(?=,\s|$))/g);
    for (const [, raw, descriptor] of tokens) {
      const url = mediaURL(raw);
      const field = descriptor?.trim() ?? "1x";
      const width = /^([1-9][0-9]*)w$/.exec(field);
      const density = /^(\d+(?:\.\d+)?|\.\d+)x$/.exec(field);
      const weight = Number((width ?? density)?.[1]);
      if (url && Number.isFinite(weight) && weight > 0) candidates.push({url, unit: width ? "w" : "x", weight});
    }
    return candidates;
  }

  function largestImage(image: HTMLImageElement): string | undefined {
    const actual = mediaURL(image.currentSrc || image.src);
    const picture = image.parentElement;
    let candidates = densityCandidates(image.srcset);
    if (picture instanceof HTMLPictureElement && actual) {
      for (const child of picture.children) {
        if (child === image) break;
        if (!(child instanceof HTMLSourceElement) || (child.media && !matchMedia(child.media).matches)) continue;
        const sourceCandidates = densityCandidates(child.srcset);
        if (sourceCandidates.some(candidate => candidate.url === actual)) {
          candidates = sourceCandidates;
          break;
        }
      }
    }
    if (!candidates.length || candidates.some(item => item.unit !== candidates[0].unit)) return actual;
    const ordered = candidates.sort((left, right) => right.weight - left.weight);
    if (ordered[0].unit === "x" && ordered[0].weight < 1 && actual) return actual;
    return ordered[0].url;
  }

  function slotOf(element: HTMLElement): number {
    let id = identities.get(element);
    if (id === undefined) {
      id = nextId++;
      identities.set(element, id);
    }
    return id;
  }

  function protection(video: HTMLVideoElement): boolean {
    return protectedMedia.has(video) || Boolean(video.mediaKeys);
  }

  const sampled = new Map<string, string>();
  const limit = 32768;
  async function blobProof(video: HTMLVideoElement, url: string): Promise<string | undefined> {
    if (sampled.has(url)) return sampled.get(url) || undefined;
    if (sampled.size >= 4 || video.paused || video.readyState < 2 ||
        !await chrome.runtime.sendMessage({type: "canSampleBlob"}) || protection(video)) return;
    sampled.set(url, "");
    try {
      const reply = await fetch(url, {headers: {Range: `bytes=0-${limit - 1}`},
        signal: AbortSignal.timeout(800), credentials: "omit", redirect: "error"});
      const range = /^bytes 0-(\d+)\/(\d+)$/.exec(reply.headers.get("content-range") ?? "");
      const size = Number(range?.[2]);
      const mime = reply.headers.get("content-type")?.toLowerCase();
      if (reply.status !== 206 || !mime?.startsWith("video/") || !reply.body ||
          !(size > 0 && size <= limit) || Number(range?.[1]) !== size - 1 || protection(video)) {
        if (reply.body) await reply.body.cancel();
        return;
      }
      const reader = reply.body.getReader({mode: "byob"});
      const buffer = new Uint8Array(size);
      try {
        let offset = 0;
        while (offset < size && !protection(video)) {
          const {done, value} = await reader.read(new Uint8Array(size - offset));
          if (done) return;
          buffer.set(value, offset);
          offset += value.byteLength;
        }
        if (offset !== size || !(await reader.read(new Uint8Array(1))).done) return;
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
      if (protection(video) || !video.isConnected || video.currentSrc !== url) return;
      const proof = `${mime}:${size}:${btoa(String.fromCharCode(...hash))}`;
      sampled.set(url, proof);
      return proof;
    } catch {
      // MediaSource URLs and unavailable local objects cannot provide this proof.
    }
  }

  async function scan() {
    try {
      if (!await chrome.runtime.sendMessage({type: "canObserve"})) {
        previous = "";
        current.clear();
        return;
      }
      const elements = document.querySelectorAll("video,img");
      const items: Item[] = [];
      const videos = new Map<number, HTMLVideoElement>();
      for (let index = 0; index < Math.min(elements.length, 320) && items.length < 20; index++) {
        if (index > 0 && index % 40 === 0) await new Promise<void>(finish => requestAnimationFrame(() => finish()));
        const element = elements[index];
        if (!element.isConnected) continue;
        if (element instanceof HTMLImageElement) {
          if (element.naturalWidth < 96 || element.naturalHeight < 64 || element.width < 48 || element.height < 32) continue;
          const url = largestImage(element);
          if (url) items.push({slot: slotOf(element), media: "image", url, protected: false});
        } else if (element instanceof HTMLVideoElement) {
          const locked = protection(element);
          const url = mediaURL(element.currentSrc || element.src || element.querySelector("source[src]")?.getAttribute("src") || "");
          if (!locked && (!url || (!url.startsWith("blob:") && !element.readyState))) continue;
          const id = slotOf(element);
          videos.set(id, element);
          const proof = !locked && url?.startsWith("blob:") && new URL(url).origin === location.origin
            ? await blobProof(element, url) : undefined;
          const protectedNow = protection(element);
          items.push({slot: id, media: "video", url: protectedNow ? undefined : url,
            protected: protectedNow, proof: protectedNow ? undefined : proof});
        }
      }
      current = videos;
      const signature = JSON.stringify(items);
      if (previous !== signature && await chrome.runtime.sendMessage({type: "observe", items})) previous = signature;
    } catch {
      // The document or extension may have been unloaded.
    } finally {
      scheduled = false;
      if (dirty) schedule();
    }
  }

  function schedule() {
    dirty = true;
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      dirty = false;
      void scan();
    });
  }

  slot.__mfp3aSchedule = schedule;
  chrome.runtime.onMessage.addListener((value, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.tab || !value || typeof value !== "object") return;
    const message = value as {type?: unknown; slot?: unknown};
    if (message.type === "checkProtection" && typeof message.slot === "number") {
      const video = current.get(message.slot);
      reply(video && video.isConnected ? (protection(video) ? "protected" : "clear") : "gone");
    } else if (message.type === "rescan") {
      previous = "";
      schedule();
      reply(true);
    }
  });
  new MutationObserver(schedule).observe(document, {
    attributes: true, attributeFilter: ["src", "srcset", "sizes", "media", "type"], childList: true, subtree: true,
  });
  for (const event of ["load", "error", "loadedmetadata", "emptied", "playing"]) {
    document.addEventListener(event, schedule, true);
  }
  document.addEventListener("encrypted", event => {
    if (event.isTrusted && event.target instanceof HTMLVideoElement) {
      protectedMedia.add(event.target);
      schedule();
    }
  }, true);
  window.addEventListener("pageshow", schedule);
  window.addEventListener("resize", schedule);
  schedule();
})();
