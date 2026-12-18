import { describe, expect, it } from "vitest";
import { FrameReader, bambuCameraLogin, hasCamera } from "./camera";

const frame = (bytes: number[]) => {
  const head = Buffer.alloc(16);
  head.writeUInt32LE(bytes.length, 0);
  return Buffer.concat([head, Buffer.from(bytes)]);
};

describe("printer cameras", () => {
  it("logs in to a Bambu camera with the access code", () => {
    const b = bambuCameraLogin("12345678");
    expect(b.length).toBe(80);
    expect(b.readUInt32LE(0)).toBe(0x40);
    expect(b.readUInt32LE(4)).toBe(0x3000);
    expect(b.toString("ascii", 16, 20)).toBe("bblp");
    expect(b.toString("ascii", 48, 56)).toBe("12345678");
  });
  it("cuts the stream into pictures, however it arrives", () => {
    const one = [0xff, 0xd8, 1, 2, 0xff, 0xd9], two = [0xff, 0xd8, 3, 0xff, 0xd9];
    const all = Buffer.concat([frame(one), frame(two)]);
    const r = new FrameReader();
    const got = [...r.push(all.subarray(0, 10)), ...r.push(all.subarray(10, 25)), ...r.push(all.subarray(25))];
    expect(got.map((f) => [...f])).toEqual([one, two]);
  });
  it("offers the camera of Bambu printers it can reach", () => {
    expect(hasCamera({ driver: "bambu", host: "192.168.1.244", accessCode: "x" })).toBe(true);
    expect(hasCamera({ driver: "anycubic", host: "192.168.1.192", accessCode: "x" })).toBe(false);
    expect(hasCamera({ driver: "bambu", host: "", accessCode: "x" })).toBe(false);
  });
});
