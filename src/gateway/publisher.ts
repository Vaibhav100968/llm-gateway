import { Kafka, logLevel, type Producer } from "kafkajs";
import { USAGE_TOPIC, type UsageEvent } from "../shared/events.js";

const FLUSH_MS = 100;
const MAX_BATCH = 500;
const MAX_BUFFER = 10_000;

export interface Publisher { publish(e: UsageEvent): void; close(): Promise<void> }

/**
 * publish() only pushes to an array, so a slow or dead Kafka never slows a user
 * request. The buffer is bounded: past the limit we drop events and count them.
 */
export class KafkaPublisher implements Publisher {
  private buffer: UsageEvent[] = [];
  private producer: Producer;
  private connected = false;
  private sending: Promise<void> | null = null;
  private timer: NodeJS.Timeout;

  constructor(brokers: string[], private onDrop: (n: number) => void, private log: (msg: string, err?: unknown) => void) {
    this.producer = new Kafka({ clientId: "gateway", brokers, logLevel: logLevel.NOTHING, retry: { retries: 3 } }).producer();
    this.producer.on("producer.disconnect", () => { this.connected = false; });
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
  }

  publish(e: UsageEvent) {
    if (this.buffer.length >= MAX_BUFFER) return this.onDrop(1);
    this.buffer.push(e);
  }

  private flush(): Promise<void> {
    // One send at a time. While it runs, events collect and go out as a batch.
    return (this.sending ??= this.send().finally(() => { this.sending = null; }));
  }

  private async send() {
    if (this.buffer.length === 0) return;
    try {
      if (!this.connected) { await this.producer.connect(); this.connected = true; }
      while (this.buffer.length > 0) {
        const batch = this.buffer.slice(0, MAX_BATCH);
        await this.producer.send({
          topic: USAGE_TOPIC,
          messages: batch.map((e) => ({ key: e.client, value: JSON.stringify(e) })),
        });
        // Remove only after Kafka has them. A retry can duplicate, so the consumer dedupes by id.
        this.buffer.splice(0, batch.length);
      }
    } catch (err) {
      this.connected = false;
      this.log("kafka publish failed, will retry", err);
    }
  }

  async close() {
    clearInterval(this.timer);
    await this.sending;
    await this.flush();
    if (this.buffer.length) this.onDrop(this.buffer.length);
    await this.producer.disconnect().catch(() => {});
  }
}
