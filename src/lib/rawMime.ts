/**
 * A small, dependency-free parser for RAW email (RFC 822 / MIME).
 *
 * Cloudflare Email Routing hands the Worker the raw message; the Worker POSTs
 * that raw text to /api/webhooks/inbound-reply. This parser pulls out the
 * fields the inbox shows: From, To, Subject and the human-readable body
 * (text/plain preferred, HTML stripped as a fallback), decoding the two
 * encodings real mail uses — quoted-printable and base64.
 */

export interface ParsedEmail {
  from: string;
  to: string;
  subject: string;
  body: string;
  date: string | null;
}

interface Headers {
  [name: string]: string;
}

/** Unfolds continuation lines and lower-cases the header names. */
function parseHeaders(block: string): Headers {
  const headers: Headers = {};
  const lines = block.split(/\r?\n/);
  let current: string | null = null;

  for (const line of lines) {
    if (/^[ \t]/.test(line) && current) {
      headers[current] = `${headers[current]} ${line.trim()}`;
      continue;
    }
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    current = line.slice(0, idx).trim().toLowerCase();
    headers[current] = line.slice(idx + 1).trim();
  }

  return headers;
}

/** RFC 2047: =?UTF-8?B?...?= and =?UTF-8?Q?...?= in headers. */
function decodeHeaderValue(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_match, charset, encoding, text) => {
    try {
      const buffer =
        encoding.toUpperCase() === "B"
          ? Buffer.from(text, "base64")
          : Buffer.from(text.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_m: string, hex: string) => String.fromCharCode(parseInt(hex, 16))), "binary");
      return buffer.toString(charset.toLowerCase() === "utf-8" ? "utf8" : "utf8");
    } catch {
      return text;
    }
  });
}

/** RFC 2045 quoted-printable → UTF-8 text. */
export function decodeQuotedPrintable(input: string): string {
  const soft = input.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < soft.length; i++) {
    const ch = soft[i];
    if (ch === "=" && /^[0-9A-Fa-f]{2}$/.test(soft.slice(i + 1, i + 3))) {
      bytes.push(parseInt(soft.slice(i + 1, i + 3), 16));
      i += 2;
      continue;
    }
    bytes.push(soft.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Very small HTML → text: drop tags, decode the common entities. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeBody(body: string, headers: Headers): string {
  const encoding = (headers["content-transfer-encoding"] ?? "").toLowerCase().trim();
  if (encoding === "base64") {
    try {
      return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    } catch {
      return body;
    }
  }
  if (encoding === "quoted-printable") return decodeQuotedPrintable(body);
  return body;
}

function pickBoundary(contentType: string): string | null {
  const match = /boundary="?([^";]+)"?/i.exec(contentType);
  return match ? match[1] : null;
}

/** Splits a multipart body into {headers, body} parts. */
function splitParts(body: string, boundary: string): string[] {
  const marker = `--${boundary}`;
  const chunks = body.split(marker);
  const parts: string[] = [];
  for (const chunk of chunks) {
    if (chunk.startsWith("--")) break; // closing marker
    const cleaned = chunk.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    if (cleaned.trim()) parts.push(cleaned);
  }
  return parts;
}

function splitHeadersAndBody(raw: string): { headerBlock: string; body: string } {
  const match = /\r?\n\r?\n/.exec(raw);
  if (!match) return { headerBlock: raw, body: "" };
  return {
    headerBlock: raw.slice(0, match.index),
    body: raw.slice(match.index + match[0].length),
  };
}

/** Extracts the best text part from a decoded part list. */
function textFromParts(parts: string[]): string {
  let htmlFallback = "";
  for (const part of parts) {
    const { headerBlock, body } = splitHeadersAndBody(part);
    const headers = parseHeaders(headerBlock);
    const type = (headers["content-type"] ?? "").toLowerCase();

    if (type.includes("multipart/")) {
      // Boundaries are CASE-SENSITIVE: read them from the raw header value,
      // never from the lower-cased copy used for the type check.
      const boundary = pickBoundary(headers["content-type"] ?? "");
      if (boundary) {
        const nested = textFromParts(splitParts(body, boundary));
        if (nested) return nested;
      }
      continue;
    }

    const decoded = decodeBody(body, headers);
    if (type.includes("text/plain") && decoded.trim()) return decoded.trim();
    if (type.includes("text/html") && !htmlFallback) {
      htmlFallback = htmlToText(decoded);
    }
  }
  return htmlFallback;
}

export function parseRawEmail(raw: string): ParsedEmail {
  const { headerBlock, body } = splitHeadersAndBody(raw);
  const headers = parseHeaders(headerBlock);

  const from = decodeHeaderValue(headers["from"] ?? "").trim();
  const to = decodeHeaderValue(headers["to"] ?? "").trim();
  const subject = decodeHeaderValue(headers["subject"] ?? "").trim();
  const date = headers["date"] ?? null;

  const contentTypeRaw = headers["content-type"] ?? "";
  const contentType = contentTypeRaw.toLowerCase();
  // Boundaries are CASE-SENSITIVE: extract from the original value.
  const boundary = pickBoundary(contentTypeRaw);

  let text = "";
  if (boundary) {
    text = textFromParts(splitParts(body, boundary));
  } else {
    const decoded = decodeBody(body, headers);
    text = contentType.includes("text/html") ? htmlToText(decoded) : decoded.trim();
  }

  return {
    from,
    to,
    subject: subject || "(no subject)",
    body: text.slice(0, 20_000),
    date,
  };
}
