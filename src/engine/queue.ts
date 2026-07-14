export type OverflowPolicy = "backpressure" | "drop-newest";

export interface QueueStats {
  readonly capacity: number;
  readonly size: number;
  readonly enqueued: number;
  readonly dequeued: number;
  readonly overflowed: number;
  readonly blockedEnqueues: number;
  readonly closed: boolean;
}

interface PendingEnqueue<T> {
  readonly value: T;
  readonly resolve: (accepted: boolean) => void;
}

export class BoundedAsyncQueue<T> implements AsyncIterable<T> {
  readonly #capacity: number;
  readonly #overflowPolicy: OverflowPolicy;
  readonly #items: T[] = [];
  readonly #consumers: Array<(result: IteratorResult<T>) => void> = [];
  readonly #producers: Array<PendingEnqueue<T>> = [];
  #closed = false;
  #enqueued = 0;
  #dequeued = 0;
  #overflowed = 0;
  #blockedEnqueues = 0;

  constructor(capacity: number, overflowPolicy: OverflowPolicy = "backpressure") {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("Queue capacity must be a positive integer");
    }
    this.#capacity = capacity;
    this.#overflowPolicy = overflowPolicy;
  }

  enqueue(value: T): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);

    const consumer = this.#consumers.shift();
    if (consumer) {
      this.#enqueued += 1;
      this.#dequeued += 1;
      consumer({ value, done: false });
      return Promise.resolve(true);
    }

    if (this.#items.length < this.#capacity) {
      this.#items.push(value);
      this.#enqueued += 1;
      return Promise.resolve(true);
    }

    this.#overflowed += 1;
    if (this.#overflowPolicy === "drop-newest") return Promise.resolve(false);

    this.#blockedEnqueues += 1;
    return new Promise<boolean>((resolve) => {
      this.#producers.push({ value, resolve });
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const producer of this.#producers.splice(0)) producer.resolve(false);
    if (this.#items.length === 0) this.#finishConsumers();
  }

  stats(): QueueStats {
    return {
      capacity: this.#capacity,
      size: this.#items.length,
      enqueued: this.#enqueued,
      dequeued: this.#dequeued,
      overflowed: this.#overflowed,
      blockedEnqueues: this.#blockedEnqueues,
      closed: this.#closed,
    };
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => this.#next() };
  }

  #next(): Promise<IteratorResult<T>> {
    if (this.#items.length > 0) {
      const item = this.#items.shift() as T;
      this.#dequeued += 1;
      this.#admitProducer();
      return Promise.resolve({ value: item, done: false });
    }
    if (this.#closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise<IteratorResult<T>>((resolve) => this.#consumers.push(resolve));
  }

  #admitProducer(): void {
    const producer = this.#producers.shift();
    if (!producer) {
      if (this.#closed && this.#items.length === 0) this.#finishConsumers();
      return;
    }
    if (this.#closed) {
      producer.resolve(false);
      return;
    }
    this.#items.push(producer.value);
    this.#enqueued += 1;
    producer.resolve(true);
  }

  #finishConsumers(): void {
    for (const consumer of this.#consumers.splice(0)) {
      consumer({ value: undefined, done: true });
    }
  }
}
