export interface QueueDelivery<Body> {
  readonly body: Body;
  ack(): void;
  retry(): void;
}
