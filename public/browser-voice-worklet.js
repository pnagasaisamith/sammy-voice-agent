// Runs on the audio thread: batches the microphone into ~64 ms mono frames and hands them to browser-voice.js.
// (ScriptProcessorNode froze this Electron's renderer as soon as real microphone audio flowed; a worklet does not.)
class SammyMicTap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(1024); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
    }
    return true;
  }
}
registerProcessor('sammy-mic-tap', SammyMicTap);
