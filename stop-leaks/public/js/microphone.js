// Gets audio out of the browser and keeps getting it: opens the microphone,
// runs features.js on the audio thread, and reopens things when they break.
//
// Nothing here trusts what the browser claims about its own state. iPadOS can
// leave an AudioContext "running" with its clock stopped (WebKit bugs 263627,
// 276687), so the only evidence of listening is that frames with sound in them
// keep arriving.

const STALE_MS = 4000;
const PROMPT_MS = 60000;

// What has to exist, in the order worth telling someone about.
export function missingFeature() {
  if (!window.isSecureContext) return 'This page has to be opened over https (or on localhost). Browsers do not allow microphone use otherwise.';
  if (!navigator.mediaDevices?.getUserMedia) return 'This browser does not give web pages access to the microphone.';
  if (!window.AudioWorkletNode || !crypto.randomUUID || !Array.prototype.findLast) return 'This browser is too old. An iPad needs iPadOS 15.4 or later.';
  return null;
}

export class Microphone {
  constructor(onFrame, onChange) {
    this.onFrame = onFrame;
    this.onChange = onChange;
    this.wanted = false;
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.opening = false;
    this.error = null;
    this.generation = 0;
    this.lastSound = 0;
    this.failures = 0;
    this.retryAt = 0;
  }

  // Call from a tap: that is what permits audio to run.
  start() {
    this.wanted = true;
    this.failures = 0;
    return this._open();
  }

  stop() {
    this.wanted = false;
    this.generation++;
    this.opening = false;
    this._release();
    this.ctx?.close().catch(() => {});
    this.ctx = null;
  }

  get hearing() {
    return this.wanted && Date.now() - this.lastSound < STALE_MS;
  }

  // A short code for the log; app.js has the words for each.
  get problem() {
    const track = this.stream?.getAudioTracks()[0];
    if (this.opening) return 'opening';
    if (this.error) return this.error;
    if (track?.readyState === 'ended') return 'mic-ended';
    if (track?.muted) return 'mic-muted';
    if (this.ctx && this.ctx.state !== 'running') return 'audio-suspended'; // or 'interrupted'
    return 'no-sound';
  }

  // Audio processing the browser says it left on, and what it will not say.
  // Safari has only echoCancellation; turning that off bypasses the system's
  // voice processing as a whole, so silence about the others is normal there.
  get processing() {
    const settings = this.stream?.getAudioTracks()[0]?.getSettings() ?? {};
    const names = ['echoCancellation', 'noiseSuppression', 'autoGainControl'];
    return {
      on: names.filter((n) => settings[n] !== undefined && settings[n] !== false),
      unreported: names.filter((n) => settings[n] === undefined),
    };
  }

  // Call about once a second, and (urgent) on a tap or on becoming visible.
  tick(urgent = false) {
    const now = Date.now();
    if (!this.wanted || this.hearing) return;
    // resume() can stay pending for ever (WebKit bug 281566): never await it.
    if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    if (urgent) this.retryAt = Math.min(this.retryAt, now + 1500);
    if (this.opening || now < this.retryAt) return;
    // Do not badger someone who said no, unless it had been working.
    if (this.error === 'mic-denied' && !this.lastSound && !urgent) return;
    this._open();
  }

  async _open() {
    const generation = ++this.generation;
    const current = () => generation === this.generation;
    this.opening = true;
    this.error = null;
    this._release();
    this.retryAt = Infinity;
    // A context that claims to run but does not is nudged the first time, and
    // replaced after that. Otherwise keep it, as it is the one a tap unlocked.
    if (this.ctx?.state === 'running') {
      const old = this.ctx;
      if (this.failures === 0) old.suspend().then(() => old.resume()).catch(() => {});
      else {
        old.close().catch(() => {});
        this.ctx = null;
      }
    }
    try {
      if (!this.ctx) {
        const ctx = new AudioContext({ latencyHint: 'playback' });
        ctx.onstatechange = () => this.onChange();
        this.ctx = ctx;
        this.module = ctx.audioWorklet.addModule(new URL('./features.js', import.meta.url));
        this.module.catch(() => {}); // reported by the await below
      }
      const { ctx } = this;
      ctx.resume().catch(() => {});
      this.onChange();
      const asked = navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      // If this attempt is abandoned, do not leave its microphone running.
      asked.then((s) => current() || s.getTracks().forEach((t) => t.stop()), () => {});
      const timeout = new Promise((_, reject) => setTimeout(reject, PROMPT_MS, new DOMException('', 'TimeoutError')));
      const stream = await Promise.race([asked, timeout]);
      await this.module;
      if (!current()) return;

      const [track] = stream.getAudioTracks();
      track.onended = () => { this.tick(true); this.onChange(); };
      track.onmute = track.onunmute = () => this.onChange();
      const source = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, 'noise-features', { numberOfInputs: 1, numberOfOutputs: 1 });
      node.port.onmessage = ({ data }) => {
        if (!current()) return;
        if (!data.silent) {
          this.lastSound = data.t;
          this.failures = 0;
        }
        this.onFrame(data);
      };
      source.connect(node);
      node.connect(ctx.destination); // outputs silence; unconnected nodes may not run
      Object.assign(this, { stream, source, node });
    } catch (e) {
      if (!current()) return;
      this.generation++;
      this.error = { NotAllowedError: 'mic-denied', NotFoundError: 'no-mic', NotReadableError: 'mic-busy', TimeoutError: 'mic-timeout' }[e.name] ?? 'mic-failed';
      console.warn('microphone:', e);
    }
    this.opening = false;
    this.failures++;
    this.retryAt = Date.now() + Math.min(60000, 5000 * 2 ** (this.failures - 1));
    this.onChange();
  }

  _release() {
    this.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    this.node?.port.postMessage('stop');
    this.node?.disconnect();
    this.source?.disconnect();
    this.stream = this.source = this.node = null;
  }
}
