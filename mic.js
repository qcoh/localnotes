class UltrasonicInput extends AudioWorkletProcessor {
  constructor() {
    super()
    this.samples = new Float32Array(2048)
    this.offset = 0
  }
  process(inputs) {
    const mono = inputs[0][0]
    if (!mono) return true
    for (const sample of mono) {
      this.samples[this.offset++] = sample
      if (this.offset === this.samples.length) {
        this.port.postMessage(this.samples)
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor('ultrasonic-input', UltrasonicInput)
