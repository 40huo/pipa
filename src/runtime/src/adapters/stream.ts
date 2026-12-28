import type { RuntimeEvent } from "../spi.ts";

// 先交付断流前已收到的正文和用量，再把异常传给统一留档层。
export class RunStream {
  private readonly stream: ReadableStream<RuntimeEvent | Error>;
  private controller!: ReadableStreamDefaultController<RuntimeEvent | Error>;
  private ended = false;
  constructor() {
    this.stream = new ReadableStream({
      start: (c) => {
        this.controller = c;
      },
      cancel: () => {
        this.ended = true;
      },
    });
  }
  emit(item: RuntimeEvent | Error) {
    if (this.ended) return;
    this.controller.enqueue(item);
    if (item instanceof Error || item.kind === "finished") {
      this.ended = true;
      this.controller.close();
    }
  }
  async *events() {
    for await (const item of this.stream) {
      if (item instanceof Error) throw item;
      yield item;
    }
  }
}

export const acpCapabilities = {
  durablePause: false,
  streaming: true,
  supportsMcpAttach: true,
  supportsSteer: false,
  supportsCancel: true,
};
