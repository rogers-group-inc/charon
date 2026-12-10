/**
 * tests/unit/imageSize.test.ts — header-parsed PNG/JPEG dimensions.
 *
 * These numbers size the alert email's letterhead logo (ported from polaris).
 * Charon ships no brand art, so the PNG cases run against synthetic headers.
 */

import { describe, it, expect } from "vitest";
import { imageSize, jpegSize, pngSize } from "../../src/utils/imageSize.js";

/** Minimal PNG: signature + an IHDR chunk stating w×h (plus a little padding). */
function pngBuffer(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([sig, ihdr, Buffer.alloc(16)]);
}
const brand = (name: string): Buffer =>
  name === "symbol" ? pngBuffer(512, 512) : name === "horiz" ? pngBuffer(900, 180) : pngBuffer(600, 400);

/** Minimal JPEG: SOI, one skippable APP0, then a SOF0 stating h×w. */
function jpegBuffer(width: number, height: number, opts: { sofMarker?: number } = {}): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  const sof = Buffer.alloc(11);
  sof[0] = 0xff;
  sof[1] = opts.sofMarker ?? 0xc0;
  sof.writeUInt16BE(9, 2); // segment length
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

describe("pngSize", () => {
  it("reads the IHDR dimensions", () => {
    expect(pngSize(brand("symbol"))).toEqual({ width: 512, height: 512 });
    expect(pngSize(brand("horiz"))).toEqual({ width: 900, height: 180 });
  });

  it("rejects a non-PNG and a truncated header", () => {
    expect(pngSize(Buffer.from("GIF89a not a png at all", "ascii"))).toBeNull();
    expect(pngSize(brand("symbol").subarray(0, 20))).toBeNull();
  });

  it("rejects a PNG signature whose first chunk isn't IHDR", () => {
    const buf = Buffer.from(brand("symbol"));
    buf.write("IDAT", 12, "ascii");
    expect(pngSize(buf)).toBeNull();
  });
});

describe("jpegSize", () => {
  it("reads dimensions past a skippable segment", () => {
    expect(jpegSize(jpegBuffer(1200, 400))).toEqual({ width: 1200, height: 400 });
  });

  it("reads a progressive frame (SOF2) the same way", () => {
    expect(jpegSize(jpegBuffer(64, 96, { sofMarker: 0xc2 }))).toEqual({ width: 64, height: 96 });
  });

  it("does not mistake a Huffman table (SOF-range, not a frame) for a frame", () => {
    // DHT sits at 0xc4, inside the 0xc0..0xcf range — length-skipped, not read.
    const dht = Buffer.from([0xff, 0xc4, 0x00, 0x05, 0x00, 0x00, 0x00]);
    const withDht = Buffer.concat([Buffer.from([0xff, 0xd8]), dht, jpegBuffer(20, 10).subarray(2)]);
    expect(jpegSize(withDht)).toEqual({ width: 20, height: 10 });
  });

  it("returns null when the scan starts before any frame header", () => {
    expect(jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]))).toBeNull();
  });

  it("returns null on a desynchronized marker chain rather than guessing", () => {
    expect(jpegSize(Buffer.from([0xff, 0xd8, 0x12, 0x34, 0x56, 0x78]))).toBeNull();
  });
});

describe("imageSize", () => {
  it("dispatches on the format", () => {
    expect(imageSize(brand("vert"))?.width).toBe(600);
    expect(imageSize(jpegBuffer(8, 8))).toEqual({ width: 8, height: 8 });
  });

  it("returns null for WebP — mail clients are unreliable with it", () => {
    const webp = Buffer.alloc(32);
    webp.write("RIFF", 0, "ascii");
    webp.write("WEBP", 8, "ascii");
    expect(imageSize(webp)).toBeNull();
  });

  it("never throws on garbage", () => {
    expect(() => imageSize(Buffer.alloc(0))).not.toThrow();
    expect(imageSize(Buffer.alloc(0))).toBeNull();
  });
});
