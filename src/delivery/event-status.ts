import type postgres from "postgres";

function getMatchedDestinationIds(payload: unknown): Set<string> | null {
  if (typeof payload === "string") {
    try {
      return getMatchedDestinationIds(JSON.parse(payload));
    } catch {
      return null;
    }
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const matchedDestinationIds = (payload as Record<string, unknown>)[
    "_matched_destination_ids"
  ];

  if (
    !Array.isArray(matchedDestinationIds) ||
    matchedDestinationIds.length === 0 ||
    !matchedDestinationIds.every((id) => typeof id === "string")
  ) {
    return null;
  }

  return new Set(matchedDestinationIds);
}

// Lock only the parent while aggregating committed attempts. Never hold the
// transaction over a network delivery. A completed retry can repair failure.
export async function reconcileDeliveryStatus(
  sql: postgres.Sql, eventId: string, tenantId: string
): Promise<void> {
  await sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    const [event] = await tx`
      SELECT source_id, payload, metadata, status FROM events
      WHERE id = ${eventId} AND tenant_id = ${tenantId} FOR NO KEY UPDATE
    `;
    if (!event || !["pending", "failed", "partial_failure"].includes(event.status)) return;
    let required: string[] = event.metadata?.delivery_destinations;
    if (!Array.isArray(required)) {
      // Older events lack the server-side list. Preserve their scoped routing.
      const scope = getMatchedDestinationIds(event.payload);
      const active = await tx`
        SELECT id FROM destinations WHERE tenant_id = ${tenantId}
        AND source_id = ${event.source_id} AND enabled = true
      `;
      required = active.map(d => d.id as string).filter(id => !scope || scope.has(id));
    }
    if (!required.length) return;
    const results = await tx`
      SELECT destination_id, bool_or(status = 'success' AND status_code BETWEEN 200 AND 299) AS ok,
             (array_agg(status ORDER BY attempted_at DESC, attempt DESC, id DESC))[1] AS latest
      FROM deliveries WHERE event_id = ${eventId} AND tenant_id = ${tenantId}
      GROUP BY destination_id
    `;
    const byId = new Map(results.map(r => [r.destination_id, r]));
    let successes = 0;
    for (const id of required) {
      const result = byId.get(id);
      if (result?.ok) successes++;
      else if (result?.latest !== "dead_letter") return;
    }
    const status = successes === required.length ? "delivered" : successes ? "partial_failure" : "failed";
    await tx`UPDATE events SET status = ${status} WHERE id = ${eventId} AND tenant_id = ${tenantId}`;
  });
}
