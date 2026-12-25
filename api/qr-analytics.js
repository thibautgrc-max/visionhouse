import { Pool } from "pg";
import { allowedOrigin, tokenMatches, validEvent } from "../lib/qr-analytics.js";
let pool;
const response = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control":"no-store", "X-Content-Type-Options":"nosniff" } });
function db() {
  if (!pool) {
    pool = new Pool({ connectionString: process.env.QR_ANALYTICS_DATABASE_URL, max: 2, connectionTimeoutMillis: 2500, statement_timeout: 2500, ssl: { rejectUnauthorized: true } });
    pool.on("error", () => {});
  }
  return pool;
}
export default {
  async fetch(request) {
    if (process.env.VERCEL_ENV !== "production" || process.env.QR_ANALYTICS_ENABLED !== "1" || !process.env.QR_ANALYTICS_DATABASE_URL) return response({error:"Indisponible"},503);
    try {
      if (request.method === "GET") {
        if (!tokenMatches(request.headers.get("authorization"), process.env.QR_STATS_TOKEN)) return response({error:"Non autorisé"},401);
        const {rows} = await db().query("SELECT day::text, event, total::text FROM vh_qr_daily WHERE day >= (now() AT TIME ZONE 'UTC')::date - 89 ORDER BY day DESC, event");
        return response({periodDays:90, timezone:"UTC", counts:rows});
      }
      if (request.method !== "POST") return response({error:"Méthode non autorisée"},405);
      if (!allowedOrigin(request.headers.get("origin"),process.env.QR_PUBLIC_ORIGIN)) return response({error:"Origine refusée"},403);
      if (request.headers.get("sec-gpc") === "1" || request.headers.get("dnt") === "1") return new Response(null,{status:204});
      if (!request.headers.get("content-type")?.startsWith("text/plain") || Number(request.headers.get("content-length")) > 32) return response({error:"Événement invalide"},400);
      const event = await request.text();
      if (!validEvent(event)) return response({error:"Événement invalide"},400);
      await db().query("INSERT INTO vh_qr_daily (day,event,total) VALUES ((now() AT TIME ZONE 'UTC')::date,$1,1) ON CONFLICT(day,event) DO UPDATE SET total=vh_qr_daily.total+1",[event]);
      await db().query("DELETE FROM vh_qr_daily WHERE day < (now() AT TIME ZONE 'UTC')::date - 89");
      return new Response(null,{status:204,headers:{"Cache-Control":"no-store"}});
    } catch { return response({error:"Indisponible"},503); }
  }
};
