// Printer cameras, live in the farm page. Bambu Lab A1, A1 mini and P1 printers send their camera as JPEG
// pictures over TLS on port 6000, after an 80-byte login with the LAN access code. Each picture comes with a
// 16-byte header whose first 4 bytes are its size. OPF passes them on as an MJPEG stream, which an <img> shows.
//
// One printer connection is shared by everyone watching it, and closed when the last one stops. A stream ends
// by itself after 10 minutes, so a camera left open does not keep loading the network.

import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PrinterConfig } from "../core/types";

export const CAMERA_MINUTES = 10;
const BOUNDARY = "opfcamera";

/** Whether OPF can show this printer's camera. */
export function hasCamera(p: Pick<PrinterConfig, "driver" | "host" | "accessCode">): boolean {
  return p.driver === "bambu" && !!p.host && !!p.accessCode;
}

/** The login a Bambu printer's camera port expects: 0x40, 0x3000, two zeros, then user and access code. */
export function bambuCameraLogin(accessCode: string): Buffer {
  const b = Buffer.alloc(80);
  b.writeUInt32LE(0x40, 0);
  b.writeUInt32LE(0x3000, 4);
  b.write("bblp", 16, "ascii");
  b.write(accessCode.slice(0, 32), 48, "ascii");
  return b;
}

/** Cuts the camera's byte stream into pictures. */
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);
  push(chunk: Buffer): Buffer[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames: Buffer[] = [];
    while (this.buf.length >= 16) {
      const size = this.buf.readUInt32LE(0);
      if (size <= 0 || size > 20_000_000) { this.buf = Buffer.alloc(0); break; } // lost step: wait for the next
      if (this.buf.length < 16 + size) break;
      const frame = this.buf.subarray(16, 16 + size);
      if (frame[0] === 0xff && frame[1] === 0xd8) frames.push(Buffer.from(frame));
      this.buf = this.buf.subarray(16 + size);
    }
    return frames;
  }
}

interface Feed { socket: TLSSocket; viewers: Set<ServerResponse>; last: Buffer | null }

export class Cameras {
  private feeds = new Map<string, Feed>();

  /** Streams a printer's camera to one viewer until they close it, or for 10 minutes. */
  watch(p: PrinterConfig, req: IncomingMessage, res: ServerResponse) {
    if (!hasCamera(p)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "OPF cannot show this printer's camera." }));
      return;
    }
    res.writeHead(200, { "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`, "Cache-Control": "no-store", Connection: "close" });
    const feed = this.feeds.get(p.id) ?? this.open(p);
    feed.viewers.add(res);
    if (feed.last) send(res, feed.last);
    const limit = setTimeout(() => res.end(), CAMERA_MINUTES * 60_000);
    const leave = () => {
      clearTimeout(limit);
      feed.viewers.delete(res);
      if (!feed.viewers.size) this.close(p.id);
    };
    req.on("close", leave);
    res.on("close", leave);
  }

  private open(p: PrinterConfig): Feed {
    const reader = new FrameReader();
    const socket = tlsConnect({ host: p.host!, port: 6000, rejectUnauthorized: false, timeout: 15_000 }, () => socket.write(bambuCameraLogin(p.accessCode!)));
    const feed: Feed = { socket, viewers: new Set(), last: null };
    socket.on("data", (chunk: Buffer) => {
      for (const frame of reader.push(chunk)) {
        feed.last = frame;
        for (const v of feed.viewers) send(v, frame);
      }
    });
    const end = () => {
      if (this.feeds.get(p.id) === feed) this.feeds.delete(p.id);
      for (const v of feed.viewers) v.end();
      feed.viewers.clear();
      socket.destroy();
    };
    socket.on("timeout", end);
    socket.on("error", end);
    socket.on("close", end);
    this.feeds.set(p.id, feed);
    return feed;
  }

  private close(id: string) {
    const feed = this.feeds.get(id);
    if (!feed) return;
    this.feeds.delete(id);
    feed.socket.destroy();
  }

  shutdown() {
    for (const id of [...this.feeds.keys()]) this.close(id);
  }
}

function send(res: ServerResponse, frame: Buffer) {
  if (res.writableEnded) return;
  res.write(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
  res.write(frame);
  res.write("\r\n");
}
