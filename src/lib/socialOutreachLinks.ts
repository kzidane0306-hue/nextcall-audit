import { SocialProfile } from "@/types";
import { isValidExternalUrl, normalizeExternalUrl } from "@/lib/externalUrl";
import { buildBrowserFacebookUrl, normalizeFacebookPageUrl } from "@/lib/facebookUrl";

export type SocialOutreachPlatform = SocialProfile["platform"] | "messenger";

export interface SocialOutreachLink {
  platform: SocialOutreachPlatform;
  label: string;
  url: string;
  className: string;
}

export const SOCIAL_OUTREACH_LABELS: Record<SocialOutreachPlatform, string> = {
  facebook: "Facebook",
  instagram: "Instagram",
  linkedin: "LinkedIn",
  tiktok: "TikTok",
  youtube: "YouTube",
  twitter: "X",
  other: "Social",
  messenger: "Messenger",
};

const PLATFORM_HOSTS: Record<Exclude<SocialProfile["platform"], "other">, string[]> = {
  facebook: ["facebook.com", "fb.com", "fb.me"],
  instagram: ["instagram.com"],
  linkedin: ["linkedin.com"],
  tiktok: ["tiktok.com"],
  youtube: ["youtube.com", "youtu.be"],
  twitter: ["twitter.com", "x.com"],
};

const PLATFORM_BUTTONS: Record<SocialOutreachPlatform, string> = {
  facebook: "bg-[#1877f2] text-white hover:bg-[#166fe0]",
  instagram: "bg-gradient-to-r from-[#d946ef] to-[#f97316] text-white hover:brightness-95",
  linkedin: "bg-[#0a66c2] text-white hover:bg-[#0959a8]",
  tiktok: "bg-slate-900 text-white hover:bg-slate-800",
  youtube: "bg-[#ff0000] text-white hover:bg-[#e60000]",
  twitter: "bg-slate-900 text-white hover:bg-slate-800",
  other: "bg-slate-700 text-white hover:bg-slate-600",
  messenger: "bg-[#0084ff] text-white hover:bg-[#0076e5]",
};

function hostMatches(hostname: string, domains: string[]): boolean {
  return domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

function cleanSocialUrl(rawUrl: string): string | null {
  const normalized = normalizeExternalUrl(rawUrl);
  if (!normalized || !isValidExternalUrl(normalized)) return null;

  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.protocol = "https:";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function dedupeKey(platform: SocialOutreachPlatform, url: string): string {
  if (platform === "facebook") {
    const identity = normalizeFacebookPageUrl(url);
    if (identity) return `facebook:${identity.key}`;
  }

  const parsed = new URL(url);
  const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
  return `${platform}:${parsed.hostname.toLowerCase()}${path}${parsed.search}`;
}

/**
 * Builds the action buttons for the Facebook work queue: the screenshot-verified
 * Facebook page plus every supported social profile found during website crawl.
 * URLs are validated and deduplicated so the same Facebook page is never shown
 * twice if both the screenshot and website crawl found it.
 */
export function collectSocialOutreachLinks(
  profiles: Array<Pick<SocialProfile, "platform" | "url">> | null | undefined,
  screenshotFacebookUrl: string | null | undefined,
): SocialOutreachLink[] {
  const links: SocialOutreachLink[] = [];
  const seen = new Set<string>();

  const add = (platform: SocialOutreachPlatform, rawUrl: string | null | undefined) => {
    if (!rawUrl) return;

    let url: string | null;
    if (platform === "facebook") {
      const identity = normalizeFacebookPageUrl(rawUrl);
      url = identity ? (buildBrowserFacebookUrl(rawUrl) ?? identity.url) : null;
    } else {
      url = cleanSocialUrl(rawUrl);
    }
    if (!url) return;

    try {
      const hostname = new URL(url).hostname.toLowerCase();
      if (platform === "other") {
        if (!hostMatches(hostname, ["wa.me", "whatsapp.com"])) return;
      } else if (platform !== "messenger" && !hostMatches(hostname, PLATFORM_HOSTS[platform])) {
        return;
      }

      const key = dedupeKey(platform, url);
      if (seen.has(key)) return;
      seen.add(key);
      links.push({
        platform,
        label: SOCIAL_OUTREACH_LABELS[platform],
        url,
        className: PLATFORM_BUTTONS[platform],
      });
    } catch {
      // Ignore malformed stored URLs.
    }
  };

  // Prefer the screenshot-verified page for the Facebook action; website links
  // are added afterwards and an identical Facebook identity is deduplicated.
  add("facebook", screenshotFacebookUrl);
  for (const profile of profiles ?? []) {
    add(profile.platform, profile.url);
  }

  return links;
}
