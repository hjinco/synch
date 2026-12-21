import { createTransport } from "@synch/sync-testkit/transport";

/** E2E opts into wire capture and corruption; benchmark transport does neither. */
export class DeviceNetwork {
  readonly sent: string[] = [];
  readonly received: string[] = [];
  readonly uploads: Uint8Array[] = [];
  readonly downloads: Uint8Array[] = [];
  readonly downloadBatches: number[] = [];
  readonly batchedDownloadSizes = new Set<number>();
  readonly uploadBatches: number[] = [];
  blockPutBatch = true;
  blockGetBatch = true;
  tamperBlob = false;
  disconnectOnBatchCommit = false;
  lostCommitItems = 0;
  get commitSizes() {
    return this.sent.map(text => JSON.parse(text) as { type: string; mutations: unknown[] })
      .filter(frame => frame.type === "commit_mutations").map(frame => frame.mutations.length);
  }
  private hold: { reached(): void; release: Promise<void> } | undefined;

  holdNextCommit() {
    let reached = false;
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    this.hold = { reached: () => { reached = true; }, release: released };
    return { hasReached: () => reached, release };
  }

  private readonly transport = createTransport({
    sent: text => { this.sent.push(text); },
    received: text => { this.received.push(text); },
    beforeSend: text => {
      if (this.hold && JSON.parse(text).type === "commit_mutations") {
        const hold = this.hold;
        this.hold = undefined;
        hold.reached();
        return hold.release;
      }
    },
    beforeRequest: input => {
      if (input.method !== "PUT" || !(input.body instanceof ArrayBuffer)) return;
      if (!input.url.endsWith("/transfers/batch")) {
        this.uploads.push(new Uint8Array(input.body.slice(0)));
        return;
      }
      const view = new DataView(input.body);
      if (view.getUint32(0) !== 0x53425432) throw new Error("Expected SBT2");
      const count = view.getUint16(4);
      this.uploadBatches.push(count);
      let offset = 6 + 108 * count;
      for (let i = 0; i < count; i++) {
        const length = view.getUint32(6 + 108 * i + 72);
        this.uploads.push(new Uint8Array(input.body.slice(offset, offset + length)));
        offset += length;
      }
      if (offset !== input.body.byteLength) throw new Error("Unexpected SBT2 frame size");
    },
    response: (input, status, buffer) => {
      if (status === 200 && input.method === "POST" && input.url.endsWith("/roots/batch")) {
        const view = new DataView(buffer);
        if (view.getUint32(0) !== 0x53474231) throw new Error("Expected SGB1");
        const count = view.getUint16(4);
        this.downloadBatches.push(count);
        let offset = 6;
        for (let i = 0; i < count; i++) {
          const codeSize = view.getUint16(offset + 2);
          const length = view.getUint32(offset + 4);
          offset += 8;
          if (length) {
            const bytes = new Uint8Array(buffer, offset, length);
            this.batchedDownloadSizes.add(length);
            this.downloads.push(bytes.slice());
            if (this.tamperBlob) bytes[length - 1] ^= 1;
          }
          offset += length + codeSize;
        }
        if (offset !== buffer.byteLength) throw new Error("Unexpected SGB1 frame size");
      }
      if (status >= 200 && status < 300 && (!input.method || input.method === "GET") && (input.url.includes("/blobs/") || input.url.includes("/objects/"))) {
        const bytes = new Uint8Array(buffer);
        this.downloads.push(bytes.slice());
        if (this.tamperBlob) bytes[bytes.length - 1] ^= 1;
      }
    },
  }, 10_000);
  readonly httpClient = this.transport.httpClient;
  readonly createWebSocket = (url: string, protocols: string[]) => {
    const socket = this.transport.createWebSocket(url, protocols);
    if (this.blockPutBatch && this.blockGetBatch && !this.disconnectOnBatchCommit) return socket;
    // Simulate an older hello without changing the real server or HTTP routes.
    const target: EventTarget = socket;
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    const listeners = new WeakMap<EventListener, EventListener>();
    target.addEventListener = (type, listener, options) => {
      if (type !== "message" || typeof listener !== "function") return add(type, listener, options);
      const receive: EventListener = event => {
        const data: unknown = (event as MessageEvent).data;
        if (typeof data === "string") {
          const frame = JSON.parse(data) as Record<string, unknown>;
          if (this.disconnectOnBatchCommit && frame.type === "commit_mutations_committed"
            && Array.isArray(frame.results) && frame.results.length > 1) {
            this.disconnectOnBatchCommit = false;
            this.lostCommitItems = frame.results.length;
            socket.close(4001, "lost commit response");
            return;
          }
          if (frame.type === "hello_ack") {
            if (!this.blockPutBatch) delete frame.blockPutBatch;
            if (!this.blockGetBatch) delete frame.blockGetBatch;
            return listener(new MessageEvent("message", { data: JSON.stringify(frame) }));
          }
        }
        listener(event);
      };
      listeners.set(listener, receive);
      add(type, receive, options);
    };
    target.removeEventListener = (type, listener, options) => {
      remove(type, typeof listener === "function" ? listeners.get(listener) ?? listener : listener, options);
    };
    return socket;
  };
  close() { this.transport.close(); }
}
