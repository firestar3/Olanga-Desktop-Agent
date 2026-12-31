/* No network or recognition here: bounded mono PCM batches only. */
class OlangaCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(1024);
    this.offset = 0;
    this.pending = 0;
    this.backlog = [];
    this.overflow = false;
    this.port.onmessage = event => {
      if (event.data === 'ack') {
        if (!this.pending) return;
        this.pending--;
        if (this.backlog.length) this.send(this.backlog.shift());
      } else if (event.data?.type === 'flush' && Number.isSafeInteger(event.data.id)) {
        this.clearBacklog();
        this.buffer.fill(0); this.offset = 0; this.overflow = false;
        // Port ordering puts every earlier PCM packet before this boundary.
        this.port.postMessage({ flushed: event.data.id });
      }
    };
  }
  send(samples) {
    this.port.postMessage({ samples }, [samples.buffer]);
    this.pending++;
  }
  clearBacklog() {
    for (const samples of this.backlog) samples.fill(0);
    this.backlog.length = 0;
  }
  process(inputs) {
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    let read = 0;
    while (read < samples.length) {
      const count = Math.min(samples.length - read, this.buffer.length - this.offset);
      // Audio render quanta normally fit in full. Reuse that view instead of
      // creating a subarray object for every 128 samples of always-on capture.
      this.buffer.set(read === 0 && count === samples.length ? samples : samples.subarray(read, read + count), this.offset);
      this.offset += count; read += count;
      if (this.offset === this.buffer.length) {
        if (this.pending < 8) {
          if (this.overflow) { this.port.postMessage({ gap: true }); this.overflow = false; }
          this.send(this.buffer);
          this.buffer = new Float32Array(1024);
        } else if (!this.overflow && this.backlog.length < 16) {
          // A busy renderer can miss half a second of acknowledgements.
          // Hold up to 64 KiB here (1.024 s at 16 kHz) without posting more
          // messages. An acknowledgement frees exactly one send slot.
          this.backlog.push(this.buffer);
          this.buffer = new Float32Array(1024);
        } else if (!this.overflow) {
          // Never join two fragments into a command. Drop the unsent tail
          // and reuse this buffer until the receiver can handle a gap.
          this.clearBacklog();
          this.overflow = true;
        }
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('olanga-capture', OlangaCaptureProcessor);
