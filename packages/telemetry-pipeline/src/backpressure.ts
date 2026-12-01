import { EventEmitter } from 'node:events';

export interface BoundedBufferOptions<T> {
  readonly capacity: number;
  readonly highWaterMark: number;
  readonly lowWaterMark?: number;
  readonly batchSize: number;
  readonly flushIntervalMs: number;
  readonly maxConcurrentFlushes?: number;
  readonly onFlushBatch: (batch: readonly T[]) => Promise<void>;
  readonly onFlushError?: (error: unknown, batchSize: number) => void;
}

export interface BufferStats {
  readonly queued: number;
  readonly capacity: number;
  readonly highWaterMark: number;
  readonly lowWaterMark: number;
  readonly inFlightFlushes: number;
  readonly paused: boolean;
  readonly totalEnqueued: number;
  readonly totalFlushed: number;
  readonly totalDroppedOverflow: number;
  readonly highWaterTransitions: number;
  readonly lowWaterTransitions: number;
}

/**
 * Yields control back to the Node.js event loop via `setImmediate` so heavy frame bursts
 * never starve timers, health probes, or socket I/O callbacks.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Non-blocking micro-batch ingestion buffer with O(1) circular queue operations
 * and high/low water-mark backpressure signaling (`highWater` / `lowWater` events).
 */
export class BoundedIngestionBuffer<T> extends EventEmitter {
  private readonly ring: Array<T | undefined>;
  private readonly capacity: number;
  private readonly highWaterMark: number;
  private readonly lowWaterMark: number;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxConcurrentFlushes: number;
  private readonly onFlushBatch: (batch: readonly T[]) => Promise<void>;
  private readonly onFlushError?: (error: unknown, batchSize: number) => void;

  private head = 0;
  private tail = 0;
  private count = 0;
  private inFlightFlushes = 0;
  private isPausedState = false;
  private closed = false;
  private timer: NodeJS.Timeout | null = null;

  private totalEnqueued = 0;
  private totalFlushed = 0;
  private totalDroppedOverflow = 0;
  private highWaterTransitions = 0;
  private lowWaterTransitions = 0;

  constructor(options: BoundedBufferOptions<T>) {
    super();
    if (options.capacity < 1) {
      throw new RangeError('BoundedIngestionBuffer capacity must be >= 1');
    }
    if (options.highWaterMark < 1 || options.highWaterMark > options.capacity) {
      throw new RangeError('highWaterMark must be between 1 and capacity');
    }

    this.capacity = options.capacity;
    this.highWaterMark = options.highWaterMark;
    this.lowWaterMark =
      options.lowWaterMark ?? Math.max(1, Math.floor(options.highWaterMark * 0.5));
    this.batchSize = Math.max(1, options.batchSize);
    this.flushIntervalMs = Math.max(5, options.flushIntervalMs);
    this.maxConcurrentFlushes = Math.max(1, options.maxConcurrentFlushes ?? 4);
    this.onFlushBatch = options.onFlushBatch;
    this.onFlushError = options.onFlushError;
    this.ring = new Array<T | undefined>(this.capacity);
  }

  public start(): void {
    if (this.timer || this.closed) {
      return;
    }
    this.timer = setInterval(() => {
      void this.pump();
    }, this.flushIntervalMs);
    this.timer.unref();
  }

  public isBackpressured(): boolean {
    return this.isPausedState;
  }

  public getStats(): BufferStats {
    return {
      queued: this.count,
      capacity: this.capacity,
      highWaterMark: this.highWaterMark,
      lowWaterMark: this.lowWaterMark,
      inFlightFlushes: this.inFlightFlushes,
      paused: this.isPausedState,
      totalEnqueued: this.totalEnqueued,
      totalFlushed: this.totalFlushed,
      totalDroppedOverflow: this.totalDroppedOverflow,
      highWaterTransitions: this.highWaterTransitions,
      lowWaterTransitions: this.lowWaterTransitions,
    };
  }

  /**
   * Pushes an item in O(1) time. Returns `false` if queue capacity is completely exhausted.
   */
  public enqueue(item: T): boolean {
    if (this.closed) {
      return false;
    }

    if (this.count >= this.capacity) {
      this.totalDroppedOverflow += 1;
      this.enterBackpressureIfNeeded();
      setImmediate(() => {
        void this.pump();
      });
      return false;
    }

    this.ring[this.tail] = item;
    this.tail = (this.tail + 1) % this.capacity;
    this.count += 1;
    this.totalEnqueued += 1;

    if (this.count >= this.highWaterMark) {
      this.enterBackpressureIfNeeded();
    }

    if (this.count >= this.batchSize) {
      setImmediate(() => {
        void this.pump();
      });
    }

    return true;
  }

  private enterBackpressureIfNeeded(): void {
    if (!this.isPausedState) {
      this.isPausedState = true;
      this.highWaterTransitions += 1;
      this.emit('highWater', this.count);
    }
  }

  private exitBackpressureIfDrained(): void {
    if (this.isPausedState && this.count <= this.lowWaterMark) {
      this.isPausedState = false;
      this.lowWaterTransitions += 1;
      this.emit('lowWater', this.count);
    }
  }

  private dequeueBatch(maxItems: number): T[] {
    const n = Math.min(this.count, maxItems);
    const batch: T[] = new Array<T>(n);
    for (let i = 0; i < n; i++) {
      const val = this.ring[this.head] as T;
      this.ring[this.head] = undefined;
      this.head = (this.head + 1) % this.capacity;
      batch[i] = val;
    }
    this.count -= n;
    this.exitBackpressureIfDrained();
    return batch;
  }

  public async pump(): Promise<void> {
    while (this.count > 0 && this.inFlightFlushes < this.maxConcurrentFlushes) {
      const batch = this.dequeueBatch(this.batchSize);
      if (batch.length === 0) {
        break;
      }

      this.inFlightFlushes += 1;
      try {
        await this.onFlushBatch(batch);
        this.totalFlushed += batch.length;
      } catch (err) {
        this.onFlushError?.(err, batch.length);
      } finally {
        this.inFlightFlushes -= 1;
      }
    }
  }

  /**
   * Drains all queued items and awaits in-flight flushes during graceful shutdown.
   */
  public async drainAndStop(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    while (this.count > 0 || this.inFlightFlushes > 0) {
      if (this.count > 0 && this.inFlightFlushes < this.maxConcurrentFlushes) {
        await this.pump();
      } else {
        await yieldToEventLoop();
      }
    }
  }
}
