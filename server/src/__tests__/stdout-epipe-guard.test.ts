import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installStdoutEpipeGuard,
  installStreamEpipeGuard,
} from "../stdout-epipe-guard.js";

class FakeOutputStream extends EventEmitter {
  write(): boolean {
    return true;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("installStreamEpipeGuard", () => {
  it("swallows EPIPE instead of letting it crash the process", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stream = new FakeOutputStream();
    installStreamEpipeGuard(stream, "stdout");

    expect(() => {
      stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    }).not.toThrow();
    expect(stderr).not.toHaveBeenCalled();
  });

  it("reports non-EPIPE errors without throwing", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stream = new FakeOutputStream();
    installStreamEpipeGuard(stream, "stdout");

    expect(() => {
      stream.emit("error", Object.assign(new Error("boom"), { code: "EIO" }));
    }).not.toThrow();
    expect(stderr).toHaveBeenCalled();
  });
});

describe("installStdoutEpipeGuard", () => {
  it("guards both process output streams", () => {
    const stdout = vi.spyOn(process.stdout, "on");
    const stderr = vi.spyOn(process.stderr, "on");

    installStdoutEpipeGuard();

    expect(stdout).toHaveBeenCalledWith("error", expect.any(Function));
    expect(stderr).toHaveBeenCalledWith("error", expect.any(Function));
  });
});
