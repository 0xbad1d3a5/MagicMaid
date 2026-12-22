import { RTCPeerConnection, type RTCDataChannel } from "werift";

export const DEFAULT_WEBRTC_PORT_RANGE: [number, number] = [3850, 3860];
export const DEFAULT_WEBRTC_STUN_URL = "stun:stun.cloudflare.com:3478";
const MAX_FRAME_CHUNKS = 64;
const MAX_FRAME_BYTES = 512 * 1024;
const MAX_SDP_BYTES = 64 * 1024;

export interface VisionRtcInboundFrame {
  data: Buffer;
  mimeType: string;
  requestId: string | null;
  ask: boolean;
}

export interface VisionRtcPeerOptions {
  icePortRange?: [number, number];
  stunUrl?: string | null;
  includeLoopback?: boolean;
  filterPrivateNatCandidates?: boolean;
  hiddenIcePrefixes?: readonly string[];
  onOpen?: () => void;
  onClose?: () => void;
  onFrame: (frame: VisionRtcInboundFrame) => { ok: true; bytes: number } | { ok: false; error: string };
  onLog?: (message: string) => void;
}

interface PendingFrameAssembly {
  frameId: string;
  mimeType: string;
  totalBytes: number;
  expectedChunks: number;
  requestId: string | null;
  ask: boolean;
  chunks: Array<Buffer | null>;
  receivedChunks: number;
  receivedBytes: number;
}

/**
 * Strips host candidates browsers can't reach (Docker/WSL ranges plus configured address prefixes, such
 * as VM networks) from the SDP answer, so they connect faster over LAN, VPN, loopback, or STUN srflx.
 */
export function filterAnswerSdpCandidates(sdp: string, hiddenPrefixes: readonly string[] = []): string {
  const lines = sdp.split(/\r?\n/);
  const kept = lines.filter((line) => {
    if (!line.startsWith("a=candidate:")) return true;
    // Standard ICE candidate format: a=candidate:<foundation> <component> <proto> <prio> <ip> <port> typ <type> ...
    const parts = line.split(" ");
    const ip = parts[4] ?? "";
    const typIdx = parts.indexOf("typ");
    const candType = typIdx >= 0 ? (parts[typIdx + 1] ?? "") : "";
    if (candType !== "host") return true;
    if (
      hiddenPrefixes.some((prefix) => ip.startsWith(prefix)) ||
      /^172\.(?:1[6-9]|2\d|3[01])\./.test(ip)
    ) {
      return false;
    }
    return true;
  });
  return kept.join("\r\n");
}

export class VisionRtcPeer {
  private readonly pc: RTCPeerConnection;
  private readonly options: VisionRtcPeerOptions;
  private dc: RTCDataChannel | null = null;
  private assembly: PendingFrameAssembly | null = null;
  private closed = false;
  private notifiedOpen = false;
  private notifiedClose = false;

  constructor(options: VisionRtcPeerOptions) {
    this.options = options;
    const stunUrl = options.stunUrl === undefined ? DEFAULT_WEBRTC_STUN_URL : options.stunUrl;
    this.pc = new RTCPeerConnection({
      icePortRange: options.icePortRange,
      iceUseDefaultStunServer: false,
      iceServers: stunUrl ? [{ urls: stunUrl }] : [],
      iceUseIpv4: true,
      iceUseIpv6: false,
      iceUseTcp: false,
      iceStunGatherTimeout: 1.5,
      iceAdditionalHostAddresses: options.includeLoopback === false ? undefined : ["127.0.0.1"],
    });

    this.pc.ondatachannel = (ev) => {
      this.attachDataChannel(ev.channel);
    };

    this.pc.connectionStateChange.subscribe((state) => {
      if (state === "failed" || state === "closed" || state === "disconnected") {
        this.handleClosed();
      }
    });
  }

  private log(msg: string): void {
    this.options.onLog?.(`[vision-rtc] ${msg}`);
  }

  isOpen(): boolean {
    return !this.closed && Boolean(this.dc && this.dc.readyState === "open");
  }

  async acceptOffer(offerSdp: string): Promise<{ type: "answer"; sdp: string }> {
    if (this.closed) {
      throw new Error("WebRTC peer already closed.");
    }
    if (!offerSdp || offerSdp.length > MAX_SDP_BYTES) {
      throw new Error("Invalid SDP offer size.");
    }
    await this.pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    const localSdp = this.pc.localDescription?.sdp ?? answer.sdp;
    const sdp =
      this.options.filterPrivateNatCandidates === false
        ? localSdp
        : filterAnswerSdpCandidates(localSdp, this.options.hiddenIcePrefixes);
    return { type: "answer", sdp };
  }

  sendJson(payload: Record<string, unknown>): boolean {
    if (!this.isOpen() || !this.dc) {
      return false;
    }
    try {
      this.dc.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  async close(revokeReason?: string): Promise<void> {
    if (this.closed) return;
    if (revokeReason && this.isOpen()) {
      this.sendJson({ type: "revoked", reason: revokeReason });
    }
    this.closed = true;
    this.assembly = null;
    try {
      this.dc?.close();
    } catch {
      // Ignore
    }
    this.dc = null;
    try {
      await this.pc.close();
    } catch {
      // Ignore
    }
    this.handleClosed();
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    if (this.closed) {
      try {
        channel.close();
      } catch {
        // Ignore
      }
      return;
    }
    if (channel.label !== "teto-vision") {
      try {
        channel.close();
      } catch {
        // Ignore
      }
      return;
    }
    this.dc = channel;

    const markOpen = () => {
      if (this.closed || this.notifiedOpen) return;
      this.notifiedOpen = true;
      this.log("WebRTC P2P DataChannel opened");
      try {
        this.options.onOpen?.();
      } catch {
        // Ignore listener errors
      }
    };

    if (channel.readyState === "open") {
      markOpen();
    }

    channel.stateChanged.subscribe((state) => {
      if (state === "open") {
        markOpen();
      } else if (state === "closed" || state === "closing") {
        this.handleClosed();
      }
    });

    channel.onMessage.subscribe((raw) => {
      if (this.closed) return;
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      this.handleDataChannelText(text);
    });
  }

  private handleClosed(): void {
    if (this.notifiedClose) return;
    this.notifiedClose = true;
    this.assembly = null;
    if (this.notifiedOpen) {
      this.log("WebRTC P2P DataChannel closed");
    }
    if (!this.closed) {
      this.closed = true;
      try {
        this.dc?.close();
      } catch {
        // Ignore
      }
      this.dc = null;
      void this.pc.close().catch(() => {});
    }
    try {
      this.options.onClose?.();
    } catch {
      // Ignore listener errors
    }
  }

  private handleDataChannelText(text: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    const kind = typeof msg.type === "string" ? msg.type : "";
    if (kind === "frame_start") {
      const frameId = typeof msg.frameId === "string" ? msg.frameId.trim().slice(0, 32) : "";
      const mimeType = typeof msg.mimeType === "string" ? msg.mimeType.trim() : "";
      const totalBytes = typeof msg.totalBytes === "number" ? Math.floor(msg.totalBytes) : 0;
      const chunks = typeof msg.chunks === "number" ? Math.floor(msg.chunks) : 0;
      if (
        !frameId ||
        !mimeType ||
        totalBytes <= 0 ||
        totalBytes > MAX_FRAME_BYTES ||
        chunks <= 0 ||
        chunks > MAX_FRAME_CHUNKS
      ) {
        this.assembly = null;
        if (frameId) {
          this.sendJson({ type: "frame_ack", frameId, ok: false, error: "Invalid frame header or size limit exceeded." });
        }
        return;
      }
      this.assembly = {
        frameId,
        mimeType,
        totalBytes,
        expectedChunks: chunks,
        requestId: typeof msg.requestId === "string" && msg.requestId.trim() ? msg.requestId.trim() : null,
        ask: msg.ask === true,
        chunks: new Array<Buffer | null>(chunks).fill(null),
        receivedChunks: 0,
        receivedBytes: 0,
      };
      return;
    }

    if (kind === "frame_chunk") {
      const asm = this.assembly;
      if (!asm) return;
      const frameId = typeof msg.frameId === "string" ? msg.frameId : "";
      const index = typeof msg.index === "number" ? Math.floor(msg.index) : -1;
      const b64 = typeof msg.b64 === "string" ? msg.b64 : "";
      if (frameId !== asm.frameId || index < 0 || index >= asm.expectedChunks || !b64) {
        return;
      }
      if (asm.chunks[index] !== null) {
        return;
      }
      const chunkBuf = Buffer.from(b64, "base64");
      if (asm.receivedBytes + chunkBuf.length > MAX_FRAME_BYTES) {
        this.assembly = null;
        this.sendJson({ type: "frame_ack", frameId: asm.frameId, ok: false, error: "Payload exceeds 512 KB." });
        return;
      }
      asm.chunks[index] = chunkBuf;
      asm.receivedChunks += 1;
      asm.receivedBytes += chunkBuf.length;

      if (asm.receivedChunks === asm.expectedChunks) {
        this.assembly = null;
        const fullBuf = Buffer.concat(
          asm.chunks.filter((c): c is Buffer => c !== null),
          asm.receivedBytes,
        );
        const outcome = this.options.onFrame({
          data: fullBuf,
          mimeType: asm.mimeType,
          requestId: asm.requestId,
          ask: asm.ask,
        });
        if (outcome.ok) {
          this.sendJson({ type: "frame_ack", frameId: asm.frameId, ok: true, bytes: outcome.bytes });
        } else {
          this.sendJson({ type: "frame_ack", frameId: asm.frameId, ok: false, error: outcome.error });
        }
      }
    }
  }
}
