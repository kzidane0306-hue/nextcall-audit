import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  cleanValue,
  extractFromScreenshot,
  ScreenshotError,
} from "@/services/screenshotExtractor";

const mocks = vi.hoisted(() => ({
  readWithVisionChain: vi.fn(),
}));

vi.mock("@/lib/ai/visionChain", () => ({
  readWithVisionChain: mocks.readWithVisionChain,
  VisionChainError: class VisionChainError extends Error {
    failures: Array<{
      provider: string;
      label: string;
      status: number | null;
      kind: string;
      message: string;
    }>;
    constructor(failures: VisionChainError["failures"]) {
      super(`All vision providers failed. ${failures.map((f) => `${f.label}: ${f.message}`).join(" | ")}`);
      this.name = "VisionChainError";
      this.failures = failures;
    }
  },
}));

import { VisionChainError } from "@/lib/ai/visionChain";

function reply(fields: Record<string, unknown>) {
  return {
    text: JSON.stringify(fields),
    provider: "nvidia",
    model: "test-vision",
  };
}

function screenshot(): File {
  return new File(["fake-png-bytes"], "shot.png", { type: "image/png" });
}

beforeEach(() => {
  mocks.readWithVisionChain.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("extractFromScreenshot", () => {
  it("reads the business details through the vision chain", async () => {
    mocks.readWithVisionChain.mockResolvedValue(reply({ name: "Acme" }));

    const result = await extractFromScreenshot("google", screenshot(), { timeoutMs: 5_000 });

    expect(result.fields.name).toBe("Acme");
    expect(result.engine).toBe("nvidia");
    expect(mocks.readWithVisionChain).toHaveBeenCalledTimes(1);
    const call = mocks.readWithVisionChain.mock.calls[0][0];
    expect(call.imageBase64).toBeTruthy();
    expect(call.mimeType).toBe("image/png");
  });

  it("accepts raw bytes stored by the ingest (worker path)", async () => {
    mocks.readWithVisionChain.mockResolvedValue(
      reply({ name: "From stored bytes", email: "hi@acme.com" })
    );

    const result = await extractFromScreenshot(
      "facebook",
      { bytes: Buffer.from("fake-jpeg-bytes"), mimeType: "image/jpeg" },
      { timeoutMs: 5_000 }
    );

    expect(result.fields.email).toBe("hi@acme.com");
    const call = mocks.readWithVisionChain.mock.calls[0][0];
    expect(call.mimeType).toBe("image/jpeg");
  });

  it("strips markdown fences around the JSON answer", async () => {
    mocks.readWithVisionChain.mockResolvedValue({
      text: '```json\n{"name":"Fenced Co"}\n```',
      provider: "nvidia",
      model: "test-vision",
    });

    const result = await extractFromScreenshot("google", screenshot(), { timeoutMs: 5_000 });
    expect(result.fields.name).toBe("Fenced Co");
  });

  it("waits out a rate limit and retries the same chain", async () => {
    vi.useFakeTimers();

    mocks.readWithVisionChain
      .mockRejectedValueOnce(new Error("429 Too Many Requests — All models exhausted. Soonest reset ~2s."))
      .mockResolvedValueOnce(reply({ name: "Acme" }));

    const pending = extractFromScreenshot("google", screenshot(), { timeoutMs: 30_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;

    expect(result.fields.name).toBe("Acme");
    expect(mocks.readWithVisionChain).toHaveBeenCalledTimes(2);
  });

  it("throws the friendly message when every attempt is rate limited", async () => {
    vi.useFakeTimers();

    mocks.readWithVisionChain.mockRejectedValue(
      new Error("429 Too Many Requests — All models exhausted. Soonest reset ~2s.")
    );

    const pending = extractFromScreenshot("google", screenshot(), { timeoutMs: 30_000 });
    const assertion = expect(pending).rejects.toThrow(ScreenshotError);
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;

    expect(mocks.readWithVisionChain).toHaveBeenCalledTimes(3);
  });

  it("rejects a non-image upload before any AI call", async () => {
    await expect(
      extractFromScreenshot("google", new File(["x"], "doc.pdf", { type: "application/pdf" }), {
        timeoutMs: 5_000,
      })
    ).rejects.toThrow(/not an image/i);

    expect(mocks.readWithVisionChain).not.toHaveBeenCalled();
  });

  it("says a provider is down instead of blaming a rate limit", async () => {
    vi.useFakeTimers();

    const error = new VisionChainError([
      {
        provider: "nvidia",
        label: "NVIDIA NIM",
        status: 503,
        kind: "unavailable",
        message: "HTTP 503: content safety screening is temporarily unavailable",
      },
      {
        provider: "grok",
        label: "Grok (xAI)",
        status: 429,
        kind: "rate-limit",
        message: "HTTP 429: Rate limit reached ... Please try again in 6.5s.",
      },
    ]);
    mocks.readWithVisionChain.mockRejectedValue(error);

    const pending = extractFromScreenshot("google", screenshot(), { timeoutMs: 30_000 });
    let thrown: ScreenshotError | null = null;
    const caught = pending.catch((error: unknown) => {
      thrown = error as ScreenshotError;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await caught;

    expect(thrown).not.toBeNull();
    expect(thrown!.userMessage).toContain("NVIDIA NIM is down (HTTP 503)");
    expect(thrown!.userMessage).toContain("Grok (xAI) is rate-limited");
  });

  it("blames the key when a vision provider rejects its credential", async () => {
    vi.useFakeTimers();

    mocks.readWithVisionChain.mockRejectedValue(
      new VisionChainError([
        {
          provider: "nvidia",
          label: "NVIDIA NIM",
          status: 401,
          kind: "auth",
          message: "HTTP 401: Invalid API key",
        },
      ])
    );

    const pending = extractFromScreenshot("google", screenshot(), { timeoutMs: 30_000 });
    const assertion = expect(pending).rejects.toThrow(/rejected its API key/i);
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
  });

  it("asks for a new screenshot when the image itself is too small", async () => {
    vi.useFakeTimers();

    mocks.readWithVisionChain.mockRejectedValue(
      new VisionChainError([
        {
          provider: "grok",
          label: "Grok (xAI)",
          status: 400,
          kind: "bad-image",
          message: "HTTP 400: Image must have at least 32 pixels in each dimension",
        },
      ])
    );

    const pending = extractFromScreenshot("google", screenshot(), { timeoutMs: 30_000 });
    const assertion = expect(pending).rejects.toThrow(/too small to read/i);
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
  });
});

describe("cleanValue", () => {
  it("trims and blanks out empty values", () => {
    expect(cleanValue("  Acme  ")).toBe("Acme");
    expect(cleanValue("   ")).toBeNull();
    expect(cleanValue(null)).toBeNull();
    expect(cleanValue(undefined)).toBeNull();
  });
});
