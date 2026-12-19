import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  generateLLMResponse: vi.fn(),
}));

vi.mock("@/lib/ai", () => ({
  generateLLMResponse: mocks.generateLLMResponse,
}));

import {
  readWithVisionChain,
  resetVisionChainState,
  VisionChainError,
} from "@/lib/ai/visionChain";

const ENV_KEYS = [
  "NVIDIA_BASE_URL",
  "NVIDIA_ACCESS",
  "NVIDIA_MODEL",
  "GROK_BASE_URL",
  "GROK_ACCESS",
  "GROK_MODEL",
] as const;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function okReply(text = '{"name":"Acme"}') {
  return jsonResponse(200, { choices: [{ message: { content: text } }] });
}

function request() {
  return {
    system: "sys",
    user: "read this",
    imageBase64: "QUJD",
    mimeType: "image/png",
    timeoutMs: 5_000,
    maxTokens: 500,
  };
}

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

  process.env.NVIDIA_BASE_URL = "https://nvidia.test/v1";
  process.env.NVIDIA_ACCESS = "nvidia-key";
  process.env.NVIDIA_MODEL = "nvidia-vl";
  process.env.GROK_BASE_URL = "https://groq.test/v1";
  process.env.GROK_ACCESS = "groq-key";
  process.env.GROK_MODEL = "groq-vl";

  mocks.generateLLMResponse.mockReset();
  mocks.generateLLMResponse.mockRejectedValue(new Error("router down"));
  resetVisionChainState();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.unstubAllGlobals();
});

describe("readWithVisionChain", () => {
  it("falls back to the Groq slot when NVIDIA returns 503", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(503, { error: { message: "content safety screening is temporarily unavailable" } })
      )
      .mockResolvedValueOnce(okReply());

    vi.stubGlobal("fetch", fetchMock);

    const result = await readWithVisionChain(request());

    expect(result.provider).toBe("grok");
    expect(result.text).toBe('{"name":"Acme"}');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The router is the last resort and must not be called when a worker answered.
    expect(mocks.generateLLMResponse).not.toHaveBeenCalled();
  });

  it("parks a provider that returned 503 so the next call does not hit it again", async () => {
    // Only NVIDIA configured → rotation cannot dodge it.
    delete process.env.GROK_BASE_URL;
    delete process.env.GROK_ACCESS;
    delete process.env.GROK_MODEL;

    const fetchMock = vi.fn().mockImplementation(async () =>
      jsonResponse(503, { error: { message: "temporarily unavailable" } })
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = await readWithVisionChain(request()).catch((error) => error);
    expect(first).toBeInstanceOf(VisionChainError);
    expect((first as VisionChainError).failures[0].kind).toBe("unavailable");
    expect((first as VisionChainError).failures[0].status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second call: the provider is parked, so no second request goes out.
    const second = await readWithVisionChain(request()).catch((error) => error);
    expect(second).toBeInstanceOf(VisionChainError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a rejected key as an auth failure, not as a rate limit", async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      jsonResponse(401, { error: { message: "Invalid API key" } })
    );
    vi.stubGlobal("fetch", fetchMock);

    const error = (await readWithVisionChain(request()).catch((e) => e)) as VisionChainError;

    expect(error).toBeInstanceOf(VisionChainError);
    const nvidia = error.failures.find((failure) => failure.provider === "nvidia");
    expect(nvidia?.kind).toBe("auth");
    expect(error.message).toMatch(/401/);
  });

  it("does not fall through to the router when the image itself is rejected", async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      jsonResponse(400, { error: { message: "Image must have at least 32 pixels in each dimension" } })
    );
    vi.stubGlobal("fetch", fetchMock);

    const error = (await readWithVisionChain(request()).catch((e) => e)) as VisionChainError;

    expect(error).toBeInstanceOf(VisionChainError);
    expect(error.failures.every((failure) => failure.kind === "bad-image")).toBe(true);
    expect(mocks.generateLLMResponse).not.toHaveBeenCalled();
  });

  it("classifies Groq's token-per-minute 429 as rate-limit", async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      jsonResponse(429, {
        error: { message: "Rate limit reached ... on input tokens per minute (ITPM). Please try again in 6.5s." },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const error = (await readWithVisionChain(request()).catch((e) => e)) as VisionChainError;

    const grok = error.failures.find((failure) => failure.provider === "grok");
    expect(grok?.kind).toBe("rate-limit");
    expect(grok?.status).toBe(429);
  });

  it("parks a provider for an hour when its daily token cap is spent", async () => {
    delete process.env.GROK_BASE_URL;
    delete process.env.GROK_ACCESS;
    delete process.env.GROK_MODEL;

    const fetchMock = vi.fn().mockImplementation(async () =>
      jsonResponse(429, {
        error: {
          message:
            "Rate limit reached for model `qwen/qwen3.8-27b` ... on tokens per day (TPD): Limit 200000, Used 198889. Please try again in 1h30m.",
        },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = await readWithVisionChain(request()).catch((e) => e);
    expect(first).toBeInstanceOf(VisionChainError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Parked for ~1.5h: the next call must not hit NVIDIA again.
    const second = await readWithVisionChain(request()).catch((e) => e);
    expect(second).toBeInstanceOf(VisionChainError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
