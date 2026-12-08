import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { getActiveOrgId } from "@/lib/orgs.server";

export type CommandScope = "incidents" | "patrols" | "targets" | "intelligence" | "system";

export type ParsedCommandIntent = {
  text: string;
  scope: CommandScope;
  filters: {
    query: string;
    severityMin: number | null;
    status: string | null;
    location: string | null;
    zone: string | null;
    target: string | null;
  };
  confidence: number;
  summary: string;
  routingNote: string;
};

export type ApprovalDecision = "approve_all" | "approve_selected" | "reject" | "modify" | "delay";

export type ApprovalProposal = {
  id: string;
  title: string;
  confidence: number;
  reasoning: string[];
  devices: string[];
  risk: "low" | "medium" | "high";
  status: "pending" | "approved" | "rejected" | "delayed" | "modified";
};

export type AiQueryResult = ParsedCommandIntent & {
  accepted: boolean;
  request_id: string;
};

export type AiRecommendation = {
  accepted: boolean;
  request_id: string;
  priority: "low" | "medium" | "high" | "critical";
  suggested_patrols: Array<{
    id: string;
    name: string;
    eta_minutes: number;
    route: string;
    confidence: number;
  }>;
  dispatch_route: string[];
  affected_devices: string[];
  actions: Array<{
    id: string;
    label: string;
    selected: boolean;
    requiresApproval: boolean;
    kind: "patrol" | "device" | "zone" | "dispatch";
  }>;
  reasoning: string[];
};

const intentInput = z.object({
  text: z.string().min(1).max(500),
  context: z
    .object({
      scope: z.enum(["incidents", "patrols", "targets", "intelligence", "system"]).optional(),
      org_id: z.string().uuid().optional(),
      selected_ids: z.array(z.string().min(1)).max(50).optional(),
    })
    .optional(),
});

const queryInput = z.object({
  text: z.string().min(1).max(500),
  context: z
    .object({
      scope: z.enum(["incidents", "patrols", "targets", "intelligence", "system"]).optional(),
      org_id: z.string().uuid().optional(),
      selected_ids: z.array(z.string().min(1)).max(50).optional(),
    })
    .optional(),
});

const recommendationInput = z.object({
  incident_id: z.string().min(1).optional(),
  command_text: z.string().min(1).max(500).optional(),
  org_id: z.string().uuid().optional(),
  scope: z.enum(["incidents", "patrols", "targets", "intelligence", "system"]).optional(),
  selected_ids: z.array(z.string().min(1)).max(50).optional(),
});

const approvalInput = z.object({
  decision: z.enum(["approve_all", "approve_selected", "reject", "modify", "delay"]),
  proposal_ids: z.array(z.string().min(1)).max(50),
  note: z.string().max(500).optional(),
  delay_minutes: z.number().int().min(1).max(240).optional(),
  modification: z.string().max(500).optional(),
  command_text: z.string().max(500).optional(),
  operation_id: z.string().optional(),
  request_id: z.string().optional(),
  org_id: z.string().uuid().optional(),
});

/** How long the incident page waits for AI recommendations before using the local plan. */
const RECOMMEND_TIMEOUT_MS = 15_000;

function relationshipApiConfig() {
  const baseUrl = process.env.RELATIONSHIP_API_URL?.trim().replace(/\/+$/, "");
  const apiKey = process.env.RELATIONSHIP_API_KEY?.trim();
  if (!baseUrl || !apiKey) return null;
  return { baseUrl, apiKey };
}

function scoreConfidence(text: string) {
  const normalized = text.toLowerCase();
  const signalCount = [
    "incident",
    "patrol",
    "target",
    "lock",
    "camera",
    "zone",
    "floor",
    "wing",
    "respond",
    "elev",
    "blind spot",
    "perimeter",
  ].reduce((count, token) => count + (normalized.includes(token) ? 1 : 0), 0);
  return Math.max(62, Math.min(96, 68 + signalCount * 4));
}

function parseIntent(text: string, scope: CommandScope = "incidents"): ParsedCommandIntent {
  const normalized = text.trim().toLowerCase();
  const severityMin = normalized.includes("critical") || normalized.includes("sev 4") || normalized.includes("severity 4") || normalized.includes("4+") ? 4 : normalized.includes("high") ? 3 : null;
  const status = normalized.includes("resolved")
    ? "resolved"
    : normalized.includes("responding")
      ? "responding"
      : normalized.includes("open")
        ? "open"
        : normalized.includes("patrol")
          ? "active"
          : null;
  const locationMatch = normalized.match(/(?:zone|area|location|floor|wing)\s+([a-z0-9\- ]{2,30})/i);
  const targetMatch = normalized.match(/(reid-[a-z0-9\-]+)/i);
  const scopeHint = normalized.includes("patrol")
    ? "patrols"
    : normalized.includes("target") || targetMatch
      ? "targets"
      : normalized.includes("intel") || normalized.includes("osint")
        ? "intelligence"
        : normalized.includes("system") || normalized.includes("device")
          ? "system"
          : scope;

  return {
    text,
    scope: scopeHint,
    filters: {
      query: normalized.replace(/\s+/g, " ").trim(),
      severityMin,
      status,
      location: locationMatch?.[1]?.trim() ?? null,
      zone: normalized.includes("zone") ? (locationMatch?.[1]?.trim() ?? null) : null,
      target: targetMatch?.[1]?.toUpperCase?.() ?? null,
    },
    confidence: scoreConfidence(text),
    summary:
      scopeHint === "targets"
        ? `Track ${targetMatch?.[1]?.toUpperCase?.() ?? "tracked target"} and keep movement inside the selected topology.`
        : scopeHint === "patrols"
          ? "Filter active patrols, compliance, and missed check-ins from the live command feed."
          : scopeHint === "intelligence"
            ? "Focus on OSINT signals and area risk around the requested location."
            : "Filter incidents and live command data for the operator request.",
    routingNote: "Proposal staged for Relationship API validation and audit logging.",
  };
}

async function sendRelationshipApi<T>(path: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T | null> {
  const config = relationshipApiConfig();
  if (!config) return null;
  const response = await fetch(`${config.baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": config.apiKey,
      "X-Client-Name": "c4isod-dashboard",
    },
    body: JSON.stringify(body),
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (!response.ok) {
    const message = await response.text().catch(() => "");
    throw new Error(`Relationship API request failed: ${response.status} ${message}`.trim());
  }
  return response.json().catch(() => null);
}

function buildRecommendation(text: string, context?: { scope?: CommandScope; selected_ids?: string[]; incident_id?: string }): AiRecommendation {
  const intent = parseIntent(text, context?.scope ?? "incidents");
  const focus = intent.filters.zone ?? intent.filters.location ?? intent.filters.target ?? intent.text.split(/\s+/).slice(0, 4).join(" ");
  const severity = intent.filters.severityMin ?? (intent.scope === "targets" ? 3 : 4);
  const priority: AiRecommendation["priority"] = severity >= 4 ? "critical" : severity >= 3 ? "high" : "medium";
  const patrolBase = context?.selected_ids?.length ? context.selected_ids : [context?.incident_id ?? `${intent.scope}-focus`];

  return {
    accepted: true,
    request_id: `local-${crypto.randomUUID()}`,
    priority,
    suggested_patrols: patrolBase.slice(0, 3).map((id, index) => ({
      id,
      name: `Patrol ${index + 1}`,
      eta_minutes: Math.max(1, 2 + index),
      route: `${focus} → Control Node ${index + 1}`,
      confidence: Math.max(72, 94 - index * 6),
    })),
    dispatch_route: [`${focus}`, "Primary Camera", "Command Node", "Response Point"],
    affected_devices: [
      `CCTV-${String(focus).replace(/\s+/g, "-").toUpperCase().slice(0, 12)}`,
      `ACCESS-${String(focus).replace(/\s+/g, "-").toUpperCase().slice(0, 12)}`,
      `RADIO-${String(intent.scope).toUpperCase()}`,
    ],
    actions: [
      {
        id: "lock-adjacent-entrance",
        label: "Lock adjacent entrance",
        selected: true,
        requiresApproval: true,
        kind: "zone",
      },
      {
        id: "rotate-ptz-camera-3",
        label: "Rotate PTZ Camera 3",
        selected: false,
        requiresApproval: true,
        kind: "device",
      },
      {
        id: "dispatch-nearest-patrol",
        label: "Dispatch nearest patrol",
        selected: true,
        requiresApproval: true,
        kind: "dispatch",
      },
    ],
    reasoning: [
      `Command scope resolved to ${intent.scope}.`,
      `Target focus: ${focus}.`,
      "Approval is mandatory before any action is forwarded to the Autonomous Controller.",
    ],
  };
}

export const submitCommandIntent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => intentInput.parse(data))
  .handler(async ({ data, context }) => {
    const intent = parseIntent(data.text, data.context?.scope ?? "incidents");
    const result = await sendRelationshipApi<{
      accepted?: boolean;
      request_id?: string;
      filters?: ParsedCommandIntent["filters"];
      scope?: CommandScope;
    }>("/api/v1/command-intents", {
      actor_id: context.userId,
      organisation_id: data.context?.org_id ?? null,
      scope: intent.scope,
      text: data.text,
      filters: intent.filters,
      selected_ids: data.context?.selected_ids ?? [],
      confidence: intent.confidence,
      source: "c4isod-dashboard",
    });

    return (
      result ?? {
        accepted: true,
        request_id: `local-${crypto.randomUUID()}`,
        scope: intent.scope,
        filters: intent.filters,
      }
    );
  });

export const submitAiQuery = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => queryInput.parse(data))
  .handler(async ({ data, context }) => {
    const intent = parseIntent(data.text, data.context?.scope ?? "incidents");
    const result = await sendRelationshipApi<AiQueryResult>("/api/v1/ai/query", {
      actor_id: context.userId,
      organisation_id: data.context?.org_id ?? null,
      scope: intent.scope,
      text: data.text,
      filters: intent.filters,
      selected_ids: data.context?.selected_ids ?? [],
      confidence: intent.confidence,
      source: "c4isod-dashboard",
    });
    return result ?? {
      accepted: true,
      request_id: `local-${crypto.randomUUID()}`,
      ...intent,
    };
  });

export const submitAiRecommendation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => recommendationInput.parse(data))
  .handler(async ({ data, context }) => {
    const commandText = data.command_text ?? data.incident_id ?? "recommend response";
    const orgId = await getActiveOrgId(context.supabase, context.userId);
    let incidentObj: any = null;

    if (data.incident_id) {
      const { data: incident, error: incErr } = await context.supabase
        .from("incidents")
        .select("*")
        .eq("id", data.incident_id)
        .eq("organisation_id", orgId)
        .maybeSingle();

      if (!incErr && incident) {
        incidentObj = {
          id: incident.id,
          type: incident.type || "unknown",
          severity: Number(incident.severity) || 1,
          description: incident.description || "",
          location: {
            name: incident.location || "Default Location",
            // coord_y is latitude and coord_x is longitude, as everywhere else.
            lat: incident.coord_y != null ? Number(incident.coord_y) : 6.4281,
            lng: incident.coord_x != null ? Number(incident.coord_x) : 3.4219,
            address: incident.location || "",
          },
          reported_at: incident.reported_at || new Date().toISOString(),
          reporter_id: incident.reporter_id || context.userId,
          org_id: orgId || incident.organisation_id || "",
          status: incident.status || "reported"
        };
      }
    }

    if (!incidentObj) {
      incidentObj = {
        id: crypto.randomUUID(),
        type: "unknown",
        severity: 1,
        description: commandText,
        location: {
          name: "Main Zone",
          lat: 6.4281,
          lng: 3.4219,
          address: "Main Zone",
        },
        reported_at: new Date().toISOString(),
        reporter_id: context.userId,
        org_id: orgId,
        status: "reported"
      };
    }

    const payload = {
      request_type: "ai_recommend_response" as const,
      request_id: `req-${crypto.randomUUID()}`,
      org_id: orgId || incidentObj.org_id || "default",
      incident: incidentObj,
      context: {
        operator_id: context.userId,
        constraints: {
          command_text: commandText,
          scope: data.scope ?? "incidents",
          selected_ids: data.selected_ids ?? []
        }
      }
    };

    // Don't leave the operator watching a spinner: after 15 seconds, fall back to the local plan.
    const result = await sendRelationshipApi<any>("/api/v1/ai/recommend-response", payload, RECOMMEND_TIMEOUT_MS).catch((err) => {
      console.warn("[ai.recommend] AI service slow or unavailable, using the local plan:", (err as Error).message);
      return null;
    });
    
    if (result && result.status === "success" && result.data) {
      const nested = result.data;
      const actions = Array.isArray(nested.actions)
        ? nested.actions.map((act: any, idx: number) => {
            if (typeof act === "string") {
              return {
                id: `action-${idx}`,
                label: act,
                selected: true,
                requiresApproval: true,
                kind: "dispatch" as const
              };
            }
            return {
              id: act.id || `action-${idx}`,
              label: act.label || act.title || String(act),
              selected: act.selected !== false,
              requiresApproval: act.requiresApproval !== false,
              kind: act.kind || "dispatch"
            };
          })
        : [];

      return {
        accepted: true,
        request_id: result.request_id || nested.request_id || `req-${crypto.randomUUID()}`,
        priority: nested.priority || nested.response_plan?.priority || "medium",
        suggested_patrols: Array.isArray(nested.suggested_patrols) ? nested.suggested_patrols : [],
        dispatch_route: Array.isArray(nested.dispatch_route) ? nested.dispatch_route : [],
        affected_devices: Array.isArray(nested.affected_devices) ? nested.affected_devices : [],
        actions,
        reasoning: Array.isArray(nested.reasoning) ? nested.reasoning : [],
        meta: result.meta || {
          operation_id: result.meta?.operation_id || nested.operation_id,
          request_id: result.request_id
        }
      } as any;
    }

    return buildRecommendation(commandText, {
      scope: data.scope ?? "incidents",
      selected_ids: data.selected_ids ?? [],
      incident_id: data.incident_id,
    });
  });

export const submitApprovalDecision = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => approvalInput.parse(data))
  .handler(async ({ data, context }) => {
    const orgId = await getActiveOrgId(context.supabase, context.userId);
    const decisionMap = {
      approve_all: "approved",
      approve_selected: "approved",
      reject: "rejected",
      modify: "modified",
      delay: "rejected",
    } as const;

    const gatewayDecision = decisionMap[data.decision] || "approved";

    const result = await sendRelationshipApi<{
      accepted?: boolean;
      request_id?: string;
    }>("/api/v1/ai/approve", {
      request_type: "ai_approve" as const,
      request_id: data.request_id ?? `req-${crypto.randomUUID()}`,
      org_id: orgId,
      operation_id: data.operation_id ?? `op-${crypto.randomUUID()}`,
      decision: gatewayDecision,
      notes: data.note ?? "",
      approved_payload: {
        proposal_ids: data.proposal_ids,
        modification: data.modification,
        command_text: data.command_text,
      }
    });

    const isAccepted = data.decision !== "reject";
    let controllerWarning: string | null = null;

    if (isAccepted) {
      // Dispatching an approved AI proposal to the specific device(s) it references requires
      // resolving proposal_ids -> {device_id, action_key} pairs, which nothing in this codebase
      // does yet. This previously called a route that never existed on autonomouscontroller
      // (/api/v1/actions/execute, always 404) and bypassed relationship_api entirely — dead code
      // silently swallowed by the try/catch below. Removed rather than left unreachable.
      // Approval is still recorded via /api/v1/ai/approve above; per-device dispatch for a
      // specific action is the working, real path — see devices.functions.ts's
      // executeDeviceAction, which does go through relationship_api's /devices/:id/execute.
      controllerWarning = "Approval recorded. Automatic device dispatch for AI proposals is not yet implemented — use Devices/Sensors to act on a specific device.";
    }

    return result ?? {
      accepted: isAccepted,
      request_id: data.request_id ?? `local-${crypto.randomUUID()}`,
      controller_warning: controllerWarning,
    };
  });
