/** Hands the microphone's sound to the page in blocks of 32 milliseconds. */
class NyxMic extends AudioWorkletProcessor {
  constructor() {
    super()
    this.block = new Float32Array(512)
    this.size = 0
  }

  process([input]) {
    for (const value of input?.[0] ?? []) {
      this.block[this.size++] = value
      if (this.size < this.block.length) continue
      this.port.postMessage(this.block, [this.block.buffer])
      this.block = new Float32Array(512)
      this.size = 0
    }
    return true
  }
}
registerProcessor('nyx-mic', NyxMic)
