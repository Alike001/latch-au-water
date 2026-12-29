import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { AGENCIES, METRICS } from "./agencies.ts";
import { AustralianWaterProvider, POLICY, ProviderError } from "./provider.ts";

const provider = new AustralianWaterProvider();
const started = new Date();
const stats = { requests: 0, answered: 0, refused: 0, failed: 0 };

const ABOUT = {
  name: "Latch AU Water Telemetry",
  intent: "SENSOR_TELEMETRY_VERIFY_GENERAL",
  description:
    "Live river-gauge telemetry from Australian state water agencies, read directly from the agency. " +
    "Refuses stale, future-dated, agency-flagged or overdue readings instead of guessing.",
  endpoint: "GET /telemetry?sensor=<site>&metric=<metric>",
  coverage: Object.values(AGENCIES).map((a) => ({
    state: a.state,
    publisher: a.publisher,
    sensor_format: a.key === "VIC" ? "VIC 405200 (or a bare 6-digit site number)" : "QLD 143001C (or 6 digits and a letter)",
    licence: a.licence,
    attribution: a.attribution,
    copyright: a.copyrightUrl,
  })),
  metrics: METRICS.map((m) => ({ metric: m.key, also_accepted: m.aliases.filter((x) => x !== m.key) })),
  policy: {
    max_reading_age_minutes: POLICY.maxAgeSeconds / 60,
    refuses: ["unknown site", "metric not measured at site", "reading older than policy", "future timestamp",
      "agency quality code marking the value missing/estimated/suspect", "agency Telemetry Overdue flag set",
      "licence stamp missing (Queensland)", "unrecognised unit"],
    readings_are: "live telemetry, not yet audited by the agency (quality.audited = false)",
  },
  examples: [
    "/telemetry?sensor=VIC%20405200&metric=water%20level",
    "/telemetry?sensor=QLD%20143001C&metric=water%20level",
    "/telemetry?sensor=QLD%20143001C&metric=water%20temperature",
  ],
  source_code: "https://github.com/Alike001/latch-au-water",
};

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const began = Date.now();
  stats.requests += 1;

  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method_not_allowed" });
  if (url.pathname === "/") return send(res, 200, ABOUT);
  if (url.pathname === "/health") {
    return send(res, 200, { ok: true, started_at: started.toISOString(), uptime_s: Math.round(process.uptime()), ...stats });
  }
  if (url.pathname !== "/telemetry") return send(res, 404, { error: "not_found", see: "/" });

  const sensor = url.searchParams.get("sensor")?.trim();
  const metric = url.searchParams.get("metric")?.trim();
  if (!sensor || !metric || sensor.length > 64 || metric.length > 64) {
    stats.refused += 1;
    return send(res, 400, { error: "bad_request", code: "sensor_and_metric_required", message: "Pass sensor and metric (each up to 64 characters)" });
  }

  try {
    const answer = await provider.query(sensor, metric);
    stats.answered += 1;
    send(res, 200, answer);
    console.log(JSON.stringify({ at: new Date().toISOString(), sensor, metric, status: 200, ms: Date.now() - began }));
  } catch (error) {
    if (error instanceof ProviderError) {
      if (error.status >= 500) stats.failed += 1;
      else stats.refused += 1;
      send(res, error.status, { error: error.code, message: error.message, sensor, metric });
      console.log(JSON.stringify({ at: new Date().toISOString(), sensor, metric, status: error.status, code: error.code, ms: Date.now() - began }));
      return;
    }
    stats.failed += 1;
    console.error(error);
    send(res, 500, { error: "internal_error" });
  }
}

const port = Number(process.env.PORT ?? 10000);
createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error(error);
    if (!res.headersSent) send(res, 500, { error: "internal_error" });
  });
}).listen(port, () => console.log(`latch-au-water listening on ${port}`));
