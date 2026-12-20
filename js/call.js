// =====================================================================
//  Chamada de voz/vídeo + compartilhamento de tela (WebRTC)
//
//  - Conexão direta entre os participantes (peer-to-peer, "malha"):
//    o áudio/vídeo não passa por servidor, então a latência é a menor
//    possível. Ideal para grupos de até ~6–8 pessoas.
//  - O Supabase Realtime (canal privado) é usado só para "apresentar"
//    os participantes (sinalização) e saber quem está na sala.
//  - Usa o padrão "perfect negotiation" do WebRTC, que evita os erros
//    clássicos quando dois lados tentam negociar ao mesmo tempo.
// =====================================================================
import { supabase } from './supabase.js';
import { ICE_SERVERS } from './config.js';

const SPEAKING_THRESHOLD = 0.03;

// Qualidades da transmissão de tela (como no Discord)
export const SCREEN_QUALITY = {
  '720p30':  { label: '720p · 30 FPS',  width: 1280, height: 720,  fps: 30, bitrate: 2_500_000 },
  '1080p30': { label: '1080p · 30 FPS', width: 1920, height: 1080, fps: 30, bitrate: 4_500_000 },
  '1080p60': { label: '1080p · 60 FPS', width: 1920, height: 1080, fps: 60, bitrate: 8_000_000 },
  source:    { label: 'Fonte · 60 FPS', width: 0,    height: 0,    fps: 60, bitrate: 10_000_000 },
};

export class Call {
  constructor({
    channelId, user, micOn = true, onUpdate, onError, onPeerJoin, onPeerLeave,
    micDeviceId = '', outputDeviceId = '', noiseSuppression = true, echoCancellation = true,
    volumeFor = () => 1, ptt = false,
  }) {
    this.channelId = channelId;
    this.user = user;                 // { id, name }
    this.id = crypto.randomUUID();    // id desta sessão (permite a mesma conta em 2 abas)
    this.micOn = micOn;
    this.deafened = false;
    this.ptt = ptt;                   // "aperte para falar": só transmite com a tecla pressionada
    this.pttHeld = false;
    this.screenQuality = SCREEN_QUALITY['1080p30'];
    this.micStream = null;
    this.camStream = null;
    this.screenStream = null;
    this.peers = new Map();           // sessionId -> peer
    this.audioEls = new Map();        // streamId -> <audio>
    this.audioPeer = new Map();       // streamId -> sessionId de quem enviou
    this.micDeviceId = micDeviceId;
    this.outputDeviceId = outputDeviceId;
    this.noiseSuppression = noiseSuppression;
    this.echoCancellation = echoCancellation;
    this.volumeFor = volumeFor;       // userId -> 0..1 (volume escolhido para cada pessoa)
    this.meters = new Map();          // chave -> medidor de volume
    this.speaking = new Set();
    this.onUpdate = onUpdate || (() => {});
    this.onError = onError || (() => {});
    this.onPeerJoin = onPeerJoin || (() => {});
    this.onPeerLeave = onPeerLeave || (() => {});
    this.ch = null;
    this.closed = false;
    this.initialSync = false;
  }

  // ------------------------------------------------------------ entrada
  async join() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.audioCtx = new Ctx();
    this.audioCtx.resume?.().catch(() => {});

    if (this.micOn) await this.openMic();

    await supabase.realtime.setAuth();
    this.ch = supabase.channel(`call:${this.channelId}`, {
      config: { private: true, broadcast: { self: false }, presence: { key: this.id } },
    });

    this.ch
      .on('broadcast', { event: 'signal' }, ({ payload }) => this.handleSignal(payload))
      .on('presence', { event: 'sync' }, () => this.syncPeers())
      .on('presence', { event: 'leave' }, ({ key }) => {
        if (this.peers.has(key)) {
          this.closePeer(key);
          this.onPeerLeave();
          this.emit();
        }
      });

    await new Promise((resolve, reject) => {
      let settled = false;
      this.ch.subscribe(async (status, err) => {
        if (this.closed) return;
        if (status === 'SUBSCRIBED') {
          await this.publishState();
          if (!settled) { settled = true; resolve(); }
        } else if ((status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') && !settled) {
          settled = true;
          reject(err || new Error(`não foi possível conectar à sala (${status})`));
        }
      });
    });

    this.meterTimer = setInterval(() => this.checkSpeaking(), 120);
    this.emit();
  }

  async leave() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.meterTimer);
    for (const id of [...this.peers.keys()]) this.closePeer(id);
    for (const s of this.localStreams()) s.getTracks().forEach((t) => t.stop());
    this.micStream = this.camStream = this.screenStream = null;
    for (const el of this.audioEls.values()) { el.pause(); el.srcObject = null; }
    this.audioEls.clear();
    const ch = this.ch;
    this.ch = null;
    if (ch) {
      try { await ch.untrack(); } catch { /* ignora */ }
      supabase.removeChannel(ch);
    }
    this.audioCtx?.close().catch(() => {});
  }

  // ------------------------------------------------------------ controles
  async getMic() {
    const constraints = () => ({
      audio: {
        echoCancellation: this.echoCancellation,
        noiseSuppression: this.noiseSuppression,
        autoGainControl: true,
        ...(this.micDeviceId ? { deviceId: { exact: this.micDeviceId } } : {}),
      },
      video: false,
    });
    try {
      return await navigator.mediaDevices.getUserMedia(constraints());
    } catch (e) {
      // microfone escolhido foi desconectado: usa o padrão do sistema
      if (!this.micDeviceId || !['OverconstrainedError', 'NotFoundError'].includes(e?.name)) throw e;
      this.micDeviceId = '';
      return navigator.mediaDevices.getUserMedia(constraints());
    }
  }

  async openMic() {
    try {
      this.micStream = await this.getMic();
      this.applyMicEnabled();
      this.addMeter('local', this.micStream, this.id);
      for (const peer of this.peers.values()) this.addStreamToPeer(peer, this.micStream);
      return true;
    } catch (e) {
      this.micOn = false;
      this.onError('Microfone indisponível. Permita o acesso ao microfone no navegador (ícone de cadeado na barra de endereço).');
      return false;
    }
  }

  async toggleMic() {
    if (!this.micStream) {
      this.micOn = true;
      if (!(await this.openMic())) { this.emit(); return; }
    } else {
      this.micOn = !this.micOn;
      this.applyMicEnabled();
    }
    await this.publishState();
    this.emit();
  }

  // Transmite só se o microfone estiver ligado e (sem push-to-talk ou com a tecla apertada)
  transmitting() {
    return this.micOn && !!this.micStream && (!this.ptt || this.pttHeld);
  }

  applyMicEnabled() {
    const on = this.transmitting();
    this.micStream?.getAudioTracks().forEach((t) => { t.enabled = on; });
  }

  setPtt(enabled) {
    this.ptt = enabled;
    this.pttHeld = false;
    this.applyMicEnabled();
    this.emit();
  }

  setPttHeld(held) {
    if (!this.ptt || this.pttHeld === held) return;
    this.pttHeld = held;
    this.applyMicEnabled();
    this.emit();
  }

  async toggleCam() {
    if (this.camStream) {
      const s = this.camStream;
      this.camStream = null;
      for (const peer of this.peers.values()) this.removeStreamFromPeer(peer, s);
      s.getTracks().forEach((t) => t.stop());
    } else {
      try {
        this.camStream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
          audio: false,
        });
        for (const peer of this.peers.values()) this.addStreamToPeer(peer, this.camStream);
      } catch (e) {
        this.onError('Câmera indisponível. Verifique a permissão do navegador ou se outro app está usando a câmera.');
        return;
      }
    }
    await this.publishState();
    this.emit();
  }

  async toggleScreen(qualityKey) {
    if (this.screenStream) return this.stopScreen();
    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.onError('Este navegador não permite compartilhar a tela. Use Chrome, Edge ou Firefox no computador.');
      return;
    }
    const q = SCREEN_QUALITY[qualityKey] || this.screenQuality;
    this.screenQuality = q;
    const size = q.width ? { width: { ideal: q.width, max: q.width }, height: { ideal: q.height, max: q.height } } : {};
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: q.fps, max: q.fps }, ...size },
        audio: true, // áudio do sistema/aba (Chrome/Edge)
        systemAudio: 'include',
        selfBrowserSurface: 'exclude',
      });
      const [video] = stream.getVideoTracks();
      // 60 FPS (jogos/vídeos) prioriza fluidez; 30 FPS prioriza texto nítido
      if (video && 'contentHint' in video) video.contentHint = q.fps >= 60 ? 'motion' : 'detail';
      video?.addEventListener('ended', () => this.stopScreen()); // botão "parar" do navegador
      this.screenStream = stream;
      for (const peer of this.peers.values()) this.addStreamToPeer(peer, stream);
      await this.publishState();
      this.emit();
    } catch (e) {
      if (e?.name !== 'NotAllowedError' && e?.name !== 'AbortError') {
        this.onError('Não foi possível compartilhar a tela: ' + (e?.message || e));
      }
    }
  }

  async stopScreen() {
    const s = this.screenStream;
    if (!s) return;
    this.screenStream = null;
    for (const peer of this.peers.values()) this.removeStreamFromPeer(peer, s);
    s.getTracks().forEach((t) => t.stop());
    await this.publishState();
    this.emit();
  }

  setDeafened(value) {
    this.deafened = value;
    for (const el of this.audioEls.values()) el.muted = value;
    this.publishState();
  }

  // Troca o microfone (ou as opções de áudio) sem sair da chamada
  async updateMic({ deviceId = this.micDeviceId, noiseSuppression = this.noiseSuppression,
    echoCancellation = this.echoCancellation } = {}) {
    Object.assign(this, { micDeviceId: deviceId, noiseSuppression, echoCancellation });
    if (!this.micStream) return;
    let fresh;
    try { fresh = await this.getMic(); } catch {
      this.onError('Não foi possível usar esse microfone.');
      return;
    }
    if (this.closed || !this.micStream) { fresh.getTracks().forEach((t) => t.stop()); return; }
    const [newTrack] = fresh.getAudioTracks();
    const [oldTrack] = this.micStream.getAudioTracks();
    newTrack.enabled = this.transmitting();
    for (const peer of this.peers.values()) {
      const sender = oldTrack && peer.senders.get(oldTrack.id);
      if (!sender) continue;
      await sender.replaceTrack(newTrack).catch(() => {});
      peer.senders.delete(oldTrack.id);
      peer.senders.set(newTrack.id, sender);
    }
    // mantém o mesmo MediaStream (o id publicado para os outros não muda)
    if (oldTrack) { this.micStream.removeTrack(oldTrack); oldTrack.stop(); }
    this.micStream.addTrack(newTrack);
    const m = this.meters.get('local');
    if (m) { try { m.src.disconnect(); } catch { /* */ } this.meters.delete('local'); }
    this.addMeter('local', this.micStream, this.id);
  }

  // Saída de áudio (fone/caixa de som), onde o navegador permite
  setOutput(deviceId) {
    this.outputDeviceId = deviceId;
    for (const el of this.audioEls.values()) el.setSinkId?.(deviceId).catch(() => {});
  }

  // Aplica o volume escolhido para cada pessoa
  applyVolumes() {
    for (const [streamId, el] of this.audioEls) {
      const userId = this.meta(this.audioPeer.get(streamId))?.userId;
      const v = userId ? Number(this.volumeFor(userId)) : 1;
      el.volume = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));
    }
  }

  // ------------------------------------------------------------ estado
  publishState() {
    if (!this.ch || this.closed) return Promise.resolve();
    return this.ch.track({
      userId: this.user.id,
      name: this.user.name,
      mic: this.micOn && !!this.micStream,
      deaf: this.deafened,
      micStreamId: this.micStream?.id ?? null,
      camStreamId: this.camStream?.id ?? null,
      screenStreamId: this.screenStream?.id ?? null,
    }).catch(() => {});
  }

  meta(key) {
    return this.ch?.presenceState()[key]?.[0] ?? null;
  }

  // Lista pronta para a interface desenhar
  participants() {
    const list = [{
      id: this.id, userId: this.user.id, name: this.user.name, isLocal: true,
      mic: this.micOn && !!this.micStream, deaf: this.deafened, cam: this.camStream, screen: this.screenStream,
      speaking: this.speaking.has(this.id), connState: 'connected',
    }];
    if (!this.ch) return list;
    for (const [key, metas] of Object.entries(this.ch.presenceState())) {
      if (key === this.id || !metas[0]) continue;
      const m = metas[0];
      const peer = this.peers.get(key);
      list.push({
        id: key, userId: m.userId, name: m.name, isLocal: false, mic: !!m.mic, deaf: !!m.deaf,
        cam: m.camStreamId ? peer?.streams.get(m.camStreamId) ?? null : null,
        screen: m.screenStreamId ? peer?.streams.get(m.screenStreamId) ?? null : null,
        speaking: this.speaking.has(key),
        connState: peer?.pc.connectionState ?? 'new',
      });
    }
    return list;
  }

  emit() { if (!this.closed) this.onUpdate(); }

  localStreams() {
    return [this.micStream, this.camStream, this.screenStream].filter(Boolean);
  }

  // ------------------------------------------------------------ peers
  syncPeers() {
    if (!this.ch) return;
    for (const key of Object.keys(this.ch.presenceState())) {
      if (key === this.id || this.peers.has(key)) continue;
      this.createPeer(key);
      if (this.initialSync) this.onPeerJoin();
    }
    this.initialSync = true;
    this.applyVolumes();
    this.emit();
  }

  createPeer(peerId) {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: 'max-bundle' });
    const peer = {
      id: peerId, pc,
      polite: this.id < peerId,   // um lado "educado", outro não — resolve colisões
      makingOffer: false, ignoreOffer: false,
      senders: new Map(),          // trackId local -> RTCRtpSender
      streams: new Map(),          // streamId remoto -> MediaStream
      outCandidates: [], flushTimer: null,
    };
    this.peers.set(peerId, peer);

    pc.onnegotiationneeded = async () => {
      try {
        peer.makingOffer = true;
        await pc.setLocalDescription();
        this.send(peerId, { description: pc.localDescription.toJSON() });
      } catch (e) {
        console.warn('[call] negociação', e);
      } finally {
        peer.makingOffer = false;
      }
    };

    // Agrupa candidatos ICE para mandar menos mensagens
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return;
      peer.outCandidates.push(candidate.toJSON());
      if (!peer.flushTimer) {
        peer.flushTimer = setTimeout(() => {
          peer.flushTimer = null;
          const candidates = peer.outCandidates.splice(0);
          if (candidates.length) this.send(peerId, { candidates });
        }, 60);
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') pc.restartIce?.();
      this.emit();
    };

    pc.ontrack = ({ track, streams }) => {
      const stream = streams[0] || new MediaStream([track]);
      if (!peer.streams.has(stream.id)) {
        peer.streams.set(stream.id, stream);
        stream.addEventListener('removetrack', () => {
          if (stream.getTracks().length === 0) {
            peer.streams.delete(stream.id);
            this.removeAudio(stream.id);
            this.emit();
          }
        });
      }
      if (track.kind === 'audio') this.attachAudio(stream, peerId);
      track.addEventListener('unmute', () => this.emit());
      this.emit();
    };

    for (const s of this.localStreams()) this.addStreamToPeer(peer, s);
    return peer;
  }

  closePeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    clearTimeout(peer.flushTimer);
    try { peer.pc.close(); } catch { /* ignora */ }
    for (const id of peer.streams.keys()) this.removeAudio(id);
    for (const [key, m] of this.meters) {
      if (m.peerId === peerId) { try { m.src.disconnect(); } catch { /* */ } this.meters.delete(key); }
    }
    this.peers.delete(peerId);
    this.speaking.delete(peerId);
  }

  addStreamToPeer(peer, stream) {
    for (const track of stream.getTracks()) {
      if (peer.senders.has(track.id)) continue;
      const sender = peer.pc.addTrack(track, stream);
      peer.senders.set(track.id, sender);
      if (stream === this.screenStream && track.kind === 'video') this.tuneScreenSender(sender);
    }
  }

  removeStreamFromPeer(peer, stream) {
    for (const track of stream.getTracks()) {
      const sender = peer.senders.get(track.id);
      if (!sender) continue;
      try { peer.pc.removeTrack(sender); } catch { /* ignora */ }
      peer.senders.delete(track.id);
    }
  }

  // Tela compartilhada: prioriza nitidez e dá mais banda
  tuneScreenSender(sender) {
    try {
      const q = this.screenQuality;
      const p = sender.getParameters();
      if (p.encodings?.length) {
        p.encodings[0].maxBitrate = q.bitrate;
        p.encodings[0].maxFramerate = q.fps;
      }
      p.degradationPreference = q.fps >= 60 ? 'maintain-framerate' : 'maintain-resolution';
      sender.setParameters(p).catch(() => {});
    } catch { /* navegador sem suporte: usa o padrão */ }
  }

  // ------------------------------------------------------------ sinalização
  send(to, data) {
    this.ch?.send({ type: 'broadcast', event: 'signal', payload: { from: this.id, to, ...data } });
  }

  async handleSignal({ from, to, description, candidates }) {
    if (this.closed || to !== this.id || from === this.id) return;
    const peer = this.peers.get(from) || this.createPeer(from);
    const pc = peer.pc;
    try {
      if (description) {
        const collision = description.type === 'offer' &&
          (peer.makingOffer || pc.signalingState !== 'stable');
        peer.ignoreOffer = !peer.polite && collision;
        if (peer.ignoreOffer) return;
        await pc.setRemoteDescription(description);
        if (description.type === 'offer') {
          await pc.setLocalDescription();
          this.send(from, { description: pc.localDescription.toJSON() });
        }
      }
      if (candidates) {
        for (const c of candidates) {
          try { await pc.addIceCandidate(c); } catch (e) { if (!peer.ignoreOffer) console.warn('[call] ICE', e); }
        }
      }
    } catch (e) {
      console.warn('[call] sinal', e);
    }
  }

  // ------------------------------------------------------------ áudio
  attachAudio(stream, peerId) {
    if (this.audioEls.has(stream.id)) return;
    const el = new Audio();
    el.autoplay = true;
    el.srcObject = stream;
    el.muted = this.deafened;
    if (this.outputDeviceId) el.setSinkId?.(this.outputDeviceId).catch(() => {});
    el.play().catch(() => {});
    this.audioEls.set(stream.id, el);
    this.audioPeer.set(stream.id, peerId);
    this.applyVolumes();
    this.addMeter(`${peerId}:${stream.id}`, stream, peerId);
  }

  removeAudio(streamId) {
    const el = this.audioEls.get(streamId);
    if (el) { el.pause(); el.srcObject = null; this.audioEls.delete(streamId); }
    this.audioPeer.delete(streamId);
  }

  addMeter(key, stream, peerId) {
    if (!this.audioCtx || this.meters.has(key) || !stream.getAudioTracks().length) return;
    try {
      const src = this.audioCtx.createMediaStreamSource(stream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      this.meters.set(key, { src, analyser, data: new Uint8Array(analyser.fftSize), peerId, streamId: stream.id });
    } catch { /* ignora */ }
  }

  // Indicador de "falando" (contorno verde)
  checkSpeaking() {
    const now = new Set();
    for (const m of this.meters.values()) {
      if (m.peerId === this.id) {
        if (!this.transmitting()) continue;
      } else {
        const meta = this.meta(m.peerId);
        if (!meta || !meta.mic || meta.micStreamId !== m.streamId) continue;
      }
      m.analyser.getByteTimeDomainData(m.data);
      let sum = 0;
      for (const v of m.data) { const x = (v - 128) / 128; sum += x * x; }
      if (Math.sqrt(sum / m.data.length) > SPEAKING_THRESHOLD) now.add(m.peerId);
    }
    const changed = now.size !== this.speaking.size || [...now].some((id) => !this.speaking.has(id));
    if (changed) { this.speaking = now; this.emit(); }
  }
}
