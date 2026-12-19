import { describe, it, expect, vi, beforeEach } from "vitest";
import { facebookOutreachService } from "@/services/facebookOutreachService";
import { Business, Prospect } from "@/types";

const mocks = vi.hoisted(() => ({
  generateLLMResponse: vi.fn(),
  getProspectById: vi.fn(),
  updateFacebookMessage: vi.fn(),
  getBusinessById: vi.fn(),
  getLatestAudit: vi.fn(),
}));

vi.mock("@/lib/ai", () => ({
  generateLLMResponse: mocks.generateLLMResponse,
}));

vi.mock("@/services/prospectPersistenceService", () => ({
  prospectPersistenceService: {
    getProspectById: mocks.getProspectById,
    updateFacebookMessage: mocks.updateFacebookMessage,
  },
}));

vi.mock("@/services/persistenceService", () => ({
  persistenceService: {
    getBusinessById: mocks.getBusinessById,
  },
}));

vi.mock("@/services/auditPersistenceService", () => ({
  auditPersistenceService: {
    getLatestAudit: mocks.getLatestAudit,
  },
}));

const business = {
  id: "b1",
  name: "Acme Plumbing",
  categories: ["Plumber"],
  rating: 4.9,
  reviewCount: 212,
  location: { city: "Sandy", state: "UT" },
  metadata: { facebookUrl: "https://www.facebook.com/acmeplumbing" },
  sources: [],
  providerIds: {},
} as unknown as Business;

const prospect = {
  id: "p1",
  businessId: "b1",
  facebookUrl: "https://www.facebook.com/acmeplumbing",
  facebookStatus: "READY",
  facebookMessage: null,
} as unknown as Prospect;

/** A message that satisfies every hard rule in the validator (under 130 words). */
const GOOD_MESSAGE = [
  "Hey Acme Plumbing! 👋",
  "",
  "I came across your business while researching local plumbing companies in Sandy. Your 4.9 rating across 212 reviews shows you've built a solid reputation.",
  "",
  "I wanted to reach out because there's one thing that can quietly cost plumbing businesses customers: missed calls.",
  "",
  "When plumbers are under a sink or out on a job, calls can easily go unanswered. And those callers might end up contacting another plumber.",
  "",
  "That's exactly what we built NextCall for. It's an AI receptionist that answers your calls 24/7, handles inquiries, captures leads, and books appointments.",
  "",
  "You can try it free for 3 days with 30 minutes of AI call time. I've put together a free audit of your online presence. Would you like me to send it over?",
].join("\n");

function llmReply(message: string) {
  return {
    text: JSON.stringify({ message }),
    provider: "router",
    model: "test-model",
    fallback: false,
  };
}

beforeEach(() => {
  mocks.generateLLMResponse.mockReset();
  mocks.getProspectById.mockReset();
  mocks.updateFacebookMessage.mockReset();
  mocks.getBusinessById.mockReset();
  mocks.getLatestAudit.mockReset();

  mocks.getProspectById.mockResolvedValue(prospect);
  mocks.getBusinessById.mockResolvedValue(business);
  mocks.updateFacebookMessage.mockResolvedValue(undefined);
  mocks.getLatestAudit.mockResolvedValue(null);
});

describe("facebookOutreachService.ensureFacebookMessage", () => {
  it("keeps a good cold draft and saves it on the prospect", async () => {
    mocks.generateLLMResponse.mockResolvedValue(llmReply(GOOD_MESSAGE));

    const message = await facebookOutreachService.ensureFacebookMessage("p1");

    expect(message).toContain("Hey Acme Plumbing! 👋");
    expect(message).toContain("NextCall");
    expect(message).toContain("3 days");
    expect(message).toContain("30 minutes");
    expect(mocks.updateFacebookMessage).toHaveBeenCalledWith("p1", expect.any(String));
  });

  it("rejects a draft that skips the 3-day trial and ships the template instead", async () => {
    mocks.generateLLMResponse.mockResolvedValue(
      llmReply(GOOD_MESSAGE.replace("You can try it free for 3 days with 30 minutes of AI call time. ", ""))
    );

    const message = await facebookOutreachService.ensureFacebookMessage("p1");

    expect(message).toContain("3 days");
    expect(message).toContain("30 minutes");
    expect(message).toContain("NextCall");
    expect(mocks.updateFacebookMessage).toHaveBeenCalledWith("p1", expect.any(String));
  });

  it("rejects a draft with absolute claims and ships the safe template", async () => {
    mocks.generateLLMResponse.mockResolvedValue(
      llmReply(
        "Hey Acme Plumbing! 👋\n\nI called your phone system and you are losing customers because you miss calls. There is no online booking. NextCall is an AI receptionist. Try it free for 3 days with 30 minutes of AI call time. Worth a look?"
      )
    );

    const message = await facebookOutreachService.ensureFacebookMessage("p1");

    expect(message).not.toMatch(/you are losing/i);
    expect(message).not.toMatch(/phone system/i);
    expect(message).not.toMatch(/there is no online booking/i);
    expect(message).toContain("3 days");
    expect(message).toContain("30 minutes");
  });

  it("lets a personalized hook pass and accepts a business named with 24/7", async () => {
    const locksmith = {
      ...business,
      name: "24/7 Mobile Locksmith - Tampa",
      categories: ["Locksmith"],
      rating: 4.7,
      reviewCount: 776,
      metadata: { facebookUrl: "https://www.facebook.com/247mobilelocksmith" },
    } as unknown as Business;
    mocks.getBusinessById.mockResolvedValue(locksmith);
    mocks.getProspectById.mockResolvedValue({
      ...prospect,
      facebookUrl: "https://www.facebook.com/247mobilelocksmith",
    } as unknown as Prospect);

    mocks.generateLLMResponse.mockResolvedValue(
      llmReply(
        [
          "Hey 24/7 Mobile Locksmith - Tampa! 👋",
          "",
          "I came across your business while researching local locksmith companies in Tampa. Your 4.7 rating across 776 reviews is not easy to build.",
          "",
          "I wanted to reach out because there's one thing that can quietly cost locksmith businesses customers: missed calls.",
          "",
          "When a technician is on a lockout at 2am, urgent calls can easily go unanswered. And those callers might end up contacting another locksmith.",
          "",
          "That's exactly what we built NextCall for. It's an AI receptionist that answers your calls 24/7, handles inquiries, captures leads, and books appointments.",
          "",
          "Try it free for 3 days with 30 minutes of AI call time. I've put together a free audit of your online presence. Would you like me to send it over?",
        ].join("\n")
      )
    );

    const message = await facebookOutreachService.ensureFacebookMessage("p1");

    expect(message).toContain("Hey 24/7 Mobile Locksmith - Tampa! 👋");
    expect(message).toContain("776 reviews");
    expect(message).toContain("3 days");
    expect(mocks.updateFacebookMessage).toHaveBeenCalledWith("p1", expect.any(String));
  });

  it("returns null when the prospect has no outreach channel at all", async () => {
    mocks.getProspectById.mockResolvedValue({
      ...prospect,
      facebookUrl: null,
      contactEmail: null,
      businessSnapshot: {},
    } as unknown as Prospect);
    mocks.getBusinessById.mockResolvedValue({
      ...business,
      metadata: {},
      enrichment: {},
    } as unknown as Business);

    const message = await facebookOutreachService.ensureFacebookMessage("p1");

    expect(message).toBeNull();
    expect(mocks.generateLLMResponse).not.toHaveBeenCalled();
    expect(mocks.updateFacebookMessage).not.toHaveBeenCalled();
  });

  it("rewrites an em dash as a comma instead of shipping the dash-heavy template", async () => {
    mocks.generateLLMResponse.mockResolvedValue(
      llmReply(GOOD_MESSAGE.replace("missed calls.", "missed calls — really."))
    );

    const message = await facebookOutreachService.ensureFacebookMessage("p1");

    expect(message).not.toMatch(/—/);
    expect(message).not.toMatch(/\s-\s/);
    expect(message).toMatch(/^Hey Acme Plumbing! 👋/);
    expect(message).toContain("missed calls, really.");
    expect(message).toContain("3 days with 30 minutes of AI call time");
    expect(mocks.updateFacebookMessage).toHaveBeenCalledWith("p1", expect.any(String));
  });

  it("rejects a draft that offers a demo and ships the audit CTA instead", async () => {
    const demoDraft = GOOD_MESSAGE.replace(
      "I've put together a free audit of your online presence. Would you like me to send it over?",
      "Would you be open to a quick demo?"
    );
    mocks.generateLLMResponse.mockResolvedValue(llmReply(demoDraft));

    const message = await facebookOutreachService.ensureFacebookMessage("p1");

    // There is no demo product — only the audit and the free trial.
    expect(message).not.toMatch(/demo/i);
    expect(message).toContain("free audit");
  });

  it("reuses the stored message and only rewrites it when force is set", async () => {
    mocks.getProspectById.mockResolvedValue({
      ...prospect,
      facebookMessage: GOOD_MESSAGE,
    } as unknown as Prospect);

    const message = await facebookOutreachService.ensureFacebookMessage("p1");
    expect(message).toBe(GOOD_MESSAGE);
    expect(mocks.generateLLMResponse).not.toHaveBeenCalled();

    const freshDraft = GOOD_MESSAGE.replace(
      "I've put together a free audit of your online presence. Would you like me to send it over?",
      "Can I send over the audit report?"
    );
    mocks.generateLLMResponse.mockResolvedValue(llmReply(freshDraft));

    const fresh = await facebookOutreachService.ensureFacebookMessage("p1", { force: true });
    expect(fresh).not.toBe(GOOD_MESSAGE);
    expect(fresh).toContain("Can I send over the audit report?");
    expect(mocks.generateLLMResponse).toHaveBeenCalledTimes(1);
    expect(mocks.updateFacebookMessage).toHaveBeenCalledWith("p1", expect.any(String));
  });
});
