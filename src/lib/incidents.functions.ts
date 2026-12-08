import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { throwSafeError } from "@/lib/server-errors";
import { getActiveOrgId } from "@/lib/orgs.server";

const evidenceItem = z.object({
  path: z.string().min(1).max(500),
  kind: z.enum(["image", "video", "audio", "document"]),
  size: z.number().int().min(0).max(60_000_000),
  name: z.string().min(1).max(200),
});

const incidentInput = z.object({
  type: z.enum([
    "intrusion", "theft", "robbery", "armed_attack", "kidnapping",
    "medical", "fire", "suspicious", "civil_unrest", "vandalism",
    "fraud_scam", "cyber_incident", "other",
    "man_overboard", "capsize", "collision", "hijack", "sea_robbery", "boarding_attempt", "crude_theft", "cargo_theft", "seal_tamper", "stowaway", "pollution_spill", "drifting_vessel",
  ]),
  severity: z.number().int().min(1).max(5),
  title: z.string().max(100).optional(),
  location: z.string().min(1).max(200),
  zone: z.string().min(1).max(120),
  floor: z.string().max(120).optional(),
  description: z.string().max(1000).optional(),
  officer: z.string().max(120).optional(),
  coord_x: z.number().optional(),
  coord_y: z.number().optional(),
  location_id: z.string().uuid().nullable().optional(),
  occurred_at: z.string().datetime().optional(),
  suspect_count: z.number().int().min(0).max(999).optional(),
  suspect_description: z.string().max(500).optional(),
  victim_name: z.string().max(120).optional(),
  victim_contact: z.string().max(120).optional(),
  witnesses: z.string().max(500).optional(),
  linked_incident_id: z.string().uuid().nullable().optional(),
  client_visible: z.boolean().optional(),
  quick_report: z.boolean().optional(),
  evidence: z.array(evidenceItem).max(15).optional(),
});

function relationshipApiConfig() {
  const baseUrl = process.env.RELATIONSHIP_API_URL?.trim().replace(/\/+$/, "");
  const apiKey = process.env.RELATIONSHIP_API_KEY?.trim();
  if (!baseUrl || !apiKey) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("Relationship API is not configured for incident orchestration.");
    }
    return null;
  }
  return { baseUrl, apiKey };
}

/** How long creating an incident waits for the AI analysis before returning. */
const ORCHESTRATION_WAIT_MS = 4_000;

async function orchestrateIncident(row: Record<string, any>, orgId: string, userId: string) {
  const config = relationshipApiConfig();
  if (!config) return null;

  const response = await fetch(`${config.baseUrl}/api/v1/incidents`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": config.apiKey,
      "X-Org-Id": orgId,
      "X-Actor-Id": userId,
      "X-Actor-Role": "operator",
      "X-Client-Name": "c4isod-dashboard",
    },
    body: JSON.stringify({
      id: row.id,
      type: row.type,
      severity: row.severity,
      description: row.description || row.title || "",
      reported_at: row.reported_at || row.created_at || new Date().toISOString(),
      reporter_id: userId,
      org_id: orgId,
      client_type: "dashboard",
      status: row.status || "reported",
      location: {
        name: row.location,
        description: [row.location, row.zone, row.floor].filter(Boolean).join(" · "),
        lat: typeof row.coord_y === "number" ? row.coord_y : undefined,
        lng: typeof row.coord_x === "number" ? row.coord_x : undefined,
      },
    }),
  });

  if (!response.ok) {
    const message = await response.text().catch(() => "");
    throw new Error(`Relationship API incident orchestration failed: ${response.status} ${message}`.trim());
  }

  return response.json();
}


export const listIncidents = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const orgId = await getActiveOrgId(context.supabase, context.userId);
    const { data, error } = await context.supabase
      .from("incidents").select("*")
      .eq("organisation_id", orgId)
      .order("reported_at", { ascending: false });
    if (error) throwSafeError("incidents.list", error, "Unable to load incidents.");
    return data;
  });

// Cheap enough to run in the app shell on every page: an open-incident count plus the single
// most severe, longest-open incident for the priority bar.
export const getOpenIncidentSummary = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const orgId = await getActiveOrgId(context.supabase, context.userId);
    const { data, error, count } = await context.supabase
      .from("incidents")
      .select("id, code, title, type, severity, status, zone, location, reported_at", { count: "exact" })
      .eq("organisation_id", orgId)
      .not("status", "in", "(resolved,closed)")
      .order("severity", { ascending: false })
      .order("reported_at", { ascending: true })
      .limit(1);
    if (error) throwSafeError("incidents.openSummary", error, "Unable to load open incidents.");
    return { openCount: count ?? 0, top: data?.[0] ?? null };
  });

export const createIncident = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => incidentInput.parse(d))
  .handler(async ({ data, context }) => {
    const orgId = await getActiveOrgId(context.supabase, context.userId);
    if (data.evidence?.length) {
      const { withIntakeHashes } = await import("./casefile.server");
      (data as any).evidence = await withIntakeHashes(context.supabase, data.evidence);
    }
    const { error, data: row } = await context.supabase
      .from("incidents")
      .insert({ ...data, reported_by: context.userId, organisation_id: orgId } as any)
      .select().single();
    if (error) throwSafeError("incidents.create", error, "Unable to create incident.");
    // The AI analysis can take a long time. The incident is already saved, so wait only
    // briefly: the analysis service writes its results to the incident when it finishes,
    // and the incident page shows "AI analysis is running" until then.
    const orchestrating = orchestrateIncident(row as Record<string, any>, orgId, context.userId).catch((err) => {
      console.warn("[incidents.create] AI analysis request failed:", (err as Error).message);
      return null;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const orchestration = await Promise.race([
      orchestrating,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ORCHESTRATION_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    const asyncState = orchestration as Record<string, any> | null;
    return {
      ...row,
      analysis_status: asyncState?.analysis_status ?? asyncState?.status ?? "pending",
      dispatch_plan: asyncState?.dispatch_plan ?? row.dispatch_plan ?? null,
      analysis: asyncState?.analysis ?? row.analysis ?? null,
      agent_output: asyncState?.agent_output ?? row.agent_output ?? null,
    };
  });

export const updateIncidentStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z.object({
      id: z.string().uuid(),
      status: z.enum(["reported", "acknowledged", "responding", "contained", "resolved", "escalated", "closed"]),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { error } = await context.supabase
      .from("incidents").update({ status: data.status }).eq("id", data.id);
    if (error) throwSafeError("incidents.updateStatus", error, "Access denied or unable to update incident.");
    return { ok: true };
  });

export const assignIncidentToMe = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { data: profile } = await context.supabase
      .from("profiles").select("display_name").eq("user_id", context.userId).maybeSingle();
    const name = profile?.display_name?.trim() || "Operator";
    const { error } = await context.supabase
      .from("incidents")
      .update({ officer: name, status: "responding" })
      .eq("id", data.id);
    if (error) throwSafeError("incidents.assign", error, "Access denied or unable to assign incident.");
    return { ok: true, officer: name };
  });

// Status-change events from the activity log, so analytics can measure real response and
// resolution times (report → first acknowledgement/response, report → resolved) instead of
// estimating them.
export const listIncidentStatusChanges = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => z.object({ since: z.string().datetime() }).parse(d))
  .handler(async ({ data, context }) => {
    const orgId = await getActiveOrgId(context.supabase, context.userId);
    const { data: rows, error } = await context.supabase
      .from("incident_activity")
      .select("incident_id, created_at, meta")
      .eq("organisation_id", orgId)
      .eq("kind", "status_changed")
      .gte("created_at", data.since)
      .order("created_at", { ascending: true })
      .limit(5000);
    if (error) throwSafeError("incidents.statusChanges", error, "Unable to load incident timings.");
    return (rows ?? []).map((r) => ({
      incident_id: r.incident_id,
      at: r.created_at,
      to: (r.meta as { to?: string } | null)?.to ?? null,
    }));
  });
