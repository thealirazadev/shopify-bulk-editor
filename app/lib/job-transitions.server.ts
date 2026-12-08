// Merchant-driven job status transitions used by the edit/preview route. Each
// is a guarded updateMany, so a duplicate submit or a request against a job in
// the wrong state changes nothing and returns false.
//
// Both hand the job back to the worker by clearing heartbeatAt. Staging leaves
// its own heartbeat on the job when it reaches `staged`, and the worker only
// picks up fresh staging/queued work whose heartbeat is null, so a transition
// that kept it would leave the job waiting for the stale-heartbeat recovery
// path (or, for `queued`, forever).

import db from "~/db.server";

// draft|staged -> staging: (re)stage an edit job with a validated edit set.
// Only edit jobs carry an edit set. A staged undo or CSV import job has its
// items written when it is created, so re-staging one would attach an edit set
// it never uses and, for an undo, send it to a staging path that fails it.
export async function markStaging(shop: string, jobId: string, editSetJson: string) {
  const updated = await db.job.updateMany({
    where: { id: jobId, shop, type: "edit", status: { in: ["draft", "staged"] } },
    data: {
      editSetJson,
      status: "staging",
      errorCode: null,
      errorMessage: null,
      heartbeatAt: null,
    },
  });
  return updated.count > 0;
}

// staged -> queued: the explicit apply intent, the only way into a write.
export async function markQueued(shop: string, jobId: string) {
  const updated = await db.job.updateMany({
    where: { id: jobId, shop, status: "staged" },
    data: { status: "queued", heartbeatAt: null },
  });
  return updated.count > 0;
}
