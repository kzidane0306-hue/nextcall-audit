// Cloudflare Email Worker — forwards every inbound message to the NextCall app.
//
// Setup (Cloudflare dashboard):
//   1. Email Routing → Email Workers → Create → paste this file → Deploy.
//      Name it e.g. "nextcall-replies".
//   2. Open the worker → Settings → Variables and Secrets → add a SECRET:
//        CRON_SECRET = <the same value as the app's CRON_SECRET env>
//   3. Email Routing → Routes → edit audit@getnextcall.com →
//      Action: "Send to a Worker" → pick "nextcall-replies".
//      (A route can have one action; if you also want a Gmail copy, add a
//       second destination rule for another address, or forward from the app.)
//
// The worker posts the RAW MIME message; the app parses it into
// from/to/subject/body and files it in the REPLIES inbox.

export default {
  async email(message, env, ctx) {
    const raw = await new Response(message.raw).text();

    const response = await fetch("https://audit-nextcall.onrender.com/api/webhooks/inbound-reply", {
      method: "POST",
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "x-cron-secret": env.CRON_SECRET,
      },
      body: raw,
    });

    console.log("inbound-reply forwarded:", response.status, await response.text());
  },
};
