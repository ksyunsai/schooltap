(function installSchoolTapReader(channelId) {
  const isReaderPage = () =>
    window === window.top &&
    location.origin === 'https://ksyunsai.github.io' &&
    ['/schooltap/', '/schooltap/index.html'].includes(location.pathname) &&
    new URLSearchParams(location.search).get('role') === 'READER';

  if (!isReaderPage()) return false;

  let port, session, nextId = 0;
  const voices = new Map();
  function settleVoice(id, outcome) {
    const pending = voices.get(id);
    if (!pending) return;
    voices.delete(id);
    clearTimeout(pending.timer);
    if (outcome === 'done') pending.resolve();
    else pending.reject(new DOMException('Voice guidance could not finish', outcome));
  }
  const voice = Object.freeze({
    speak(text, lang) {
      if (!isReaderPage() || document.hidden || !port)
        return Promise.reject(new DOMException('Open the reader to speak', 'InvalidStateError'));
      if (typeof text !== 'string' || !text.trim() || text.length > 160 ||
          /[\u0000-\u001f\u007f]/.test(text) || !['ko-KR', 'en-US'].includes(lang))
        return Promise.reject(new DOMException('Unsupported speech request', 'NotSupportedError'));
      const id = String(++nextId);
      return new Promise((resolve, reject) => {
        // Each accepted line has a timeout on the device. Keep this as a lost-port guard.
        const timer = setTimeout(() => settleVoice(id, 'TimeoutError'), 600000);
        voices.set(id, {resolve, reject, timer});
        try { port.postMessage('speak:' + id + ':' + lang + ':' + text); }
        catch { settleVoice(id, 'AbortError'); }
      });
    },
    cancel() {
      if (port && isReaderPage()) port.postMessage('cancelVoice');
      for (const id of voices.keys()) settleVoice(id, 'AbortError');
    }
  });
  function finish(current, error) {
    clearTimeout(current.timer);
    if (current.signal) current.signal.removeEventListener('abort', current.abort);
    if (current.reject) current.reject(error);
    session = null;
  }
  function stop(current) {
    if (session !== current) return;
    if (port) port.postMessage('stop:' + current.id);
    finish(current, new DOMException('Scan stopped', 'AbortError'));
  }
  function receive(event) {
    if (!isReaderPage() || typeof event.data !== 'string') return;
    const spoken = /^voice:([1-9]\d{0,9}):(done|OperationError|NotAllowedError|NotSupportedError|AbortError)$/.exec(event.data);
    if (spoken) { settleVoice(spoken[1], spoken[2]); return; }
    if (!session) return;
    const match = /^(ready|error|tag):(\d+)(?::(.+))?$/.exec(event.data);
    if (!match || Number(match[2]) !== session.id) return;
    const current = session;
    if (match[1] === 'error') {
      const error = new DOMException('NFC reader unavailable', match[3] || 'NotReadableError');
      finish(current, error);
      if (current.ready) current.reader.dispatchEvent(new Event('readingerror'));
    } else if (match[1] === 'ready' && !current.ready) {
      current.ready = true;
      clearTimeout(current.timer);
      current.resolve();
      current.reject = null;
    } else if (match[1] === 'tag' && current.ready && !document.hidden &&
               /^(?:[0-9A-F]{2}:){3,9}[0-9A-F]{2}$/.test(match[3] || '')) {
      const reading = new Event('reading');
      Object.defineProperty(reading, 'serialNumber', { value: match[3] });
      current.reader.dispatchEvent(reading);
      if (typeof current.reader.onreading === 'function') current.reader.onreading(reading);
    }
  }
  function connect(event) {
    if (event.data !== channelId || event.ports.length !== 1 || !isReaderPage()) return;
    window.removeEventListener('message', connect);
    port = event.ports[0];
    port.onmessage = receive;
    port.start();
    Object.defineProperty(window, 'SchoolTapVoice', {configurable: true, value: voice});
    if (session) port.postMessage('scan:' + session.id);
  }
  window.addEventListener('message', connect);

  class VehicleReader extends EventTarget {
    scan(options = {}) {
      if (!isReaderPage() || document.hidden)
        return Promise.reject(new DOMException('Reader page must be visible', 'InvalidStateError'));
      if (session) stop(session);
      const signal = options.signal;
      if (signal && signal.aborted)
        return Promise.reject(new DOMException('Scan stopped', 'AbortError'));
      return new Promise((resolve, reject) => {
        const current = { id: ++nextId, reader: this, signal, resolve, reject, ready: false };
        current.abort = () => stop(current);
        current.timer = setTimeout(() => stop(current), 8000);
        session = current;
        if (signal) signal.addEventListener('abort', current.abort, { once: true });
        if (port) port.postMessage('scan:' + current.id);
      });
    }
  }
  Object.defineProperty(window, 'NDEFReader', { configurable: true, value: VehicleReader });
  return true;
})
