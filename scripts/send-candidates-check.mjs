// Quick count: how many prospects are actually sendable right now?
// Usage: node scripts/send-candidates-check.mjs
import { readFileSync } from "node:fs";
import { DataAPIClient } from "@datastax/astra-db-ts";

function loadEnv(file) {
  try {
    return Object.fromEntries(
      readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.includes("=") && !l.trim().startsWith("#"))
        .map((l) => {
          const i = l.indexOf("=");
          return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
        })
    );
  } catch {
    return {};
  }
}

const env = { ...loadEnv(".env"), ...loadEnv(".env.local") };
const client = new DataAPIClient(env.ASTRA_DB_APPLICATION_TOKEN);
const db = client.db(env.ASTRA_DB_API_ENDPOINT);

const prospects = db.collection("prospects");
const fresh = await prospects.countDocuments(
  { pipelineStatus: "NEW", outreachState: "UNCONTACTED" },
  { limit: 5000 }
);
const sent = await prospects.countDocuments({ outreachState: "SENT" }, { limit: 5000 });
console.log(`NEW+UNCONTACTED: ${fresh} | SENT: ${sent}`);
