import { describe, expect, it } from "vitest";
import { collectSocialOutreachLinks } from "@/lib/socialOutreachLinks";
import { SocialProfile } from "@/types";

const profile = (platform: SocialProfile["platform"], url: string): SocialProfile => ({
  platform,
  url,
  sourceUrl: "https://example.com",
  confidence: 90,
});

describe("collectSocialOutreachLinks", () => {
  it("returns the screenshot Facebook page plus every website social platform once", () => {
    const links = collectSocialOutreachLinks(
      [
        profile("facebook", "https://www.facebook.com/acme/about"),
        profile("instagram", "https://instagram.com/acme/"),
        profile("linkedin", "https://www.linkedin.com/company/acme/"),
        profile("youtube", "https://youtu.be/acme"),
      ],
      "facebook.com/acme"
    );

    expect(links.map((link) => link.platform)).toEqual(["facebook", "instagram", "linkedin", "youtube"]);
    expect(links[0].url).toBe("https://m.facebook.com/acme");
    expect(links.map((link) => link.url)).not.toContain("https://www.facebook.com/acme/about");
  });

  it("validates that profile URLs belong to their declared platform", () => {
    const links = collectSocialOutreachLinks(
      [
        profile("instagram", "https://instagram.com/acme"),
        profile("linkedin", "https://instagram.com/not-linkedin"),
        profile("twitter", "javascript:alert(1)"),
      ],
      null
    );

    expect(links.map((link) => link.platform)).toEqual(["instagram"]);
  });

  it("supports WhatsApp contact links stored as other and ignores unrelated hosts", () => {
    const links = collectSocialOutreachLinks(
      [
        profile("other", "https://wa.me/15555550100"),
        profile("other", "https://example.com/contact"),
      ],
      "https://facebook.com/acme"
    );

    expect(links.map((link) => link.platform)).toEqual(["facebook", "other"]);
    expect(links[1].url).toBe("https://wa.me/15555550100");
  });
});
