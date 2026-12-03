import type { SupabaseClient } from '@supabase/supabase-js'

// Hard size cap for a submitted planning artifact (mc_submit_plan, MC planner). Kept as a
// named export so the limit is documented in one place and testable.
export const MC_SUBMIT_PLAN_MAX_LENGTH = 32768

// Actor string for plans the MC "Draft plan" button writes. Only a plan by this actor can be replaced.
export const MC_PLANNER_ACTOR = 'mc-planner'

// Pure input check for a plan argument — no DB access, so it's
// unit-testable on its own. Throws a clean Error; returns the validated plan.
export function validatePlanArg(plan: string | undefined): string {
  if (!plan || !plan.trim()) throw new Error('plan is required')
  if (plan.length > MC_SUBMIT_PLAN_MAX_LENGTH) {
    throw new Error(`plan exceeds max length of ${MC_SUBMIT_PLAN_MAX_LENGTH} characters`)
  }
  return plan
}

// Pure precondition + write-once check, run against the fetched mc_requests row. No DB access,
// so it's unit-testable on its own. A plan by 'mc-planner' may be replaced; any other plan stays write-once.
export function validatePlanPrecondition(
  current: { status: string; assigned_to: string | null; plan?: string | null; plan_by?: string | null },
): void {
  if (current.status !== 'submitted' || current.assigned_to !== 'hermes') {
    throw new Error('Plan intake requires a submitted request assigned to hermes')
  }
  if (current.plan && current.plan_by !== MC_PLANNER_ACTOR) {
    throw new Error('plan already submitted')
  }
}

// Shared compare-and-set plan write (mc_submit_plan and the MC planner). Returns null when the row changed.
export async function writePlan(
  supabase: SupabaseClient,
  args: { id: string; plan: string; actor: string; expectedUpdatedAt: string },
): Promise<{ id: string; phase: string; plan_submitted_at: string } | null> {
  const now = new Date().toISOString()
  const { data, error } = await supabase
    .from('mc_requests')
    .update({
      plan: args.plan,
      phase: 'planned',
      plan_submitted_at: now,
      plan_by: args.actor,
      updated_at: now,
    })
    .eq('id', args.id)
    .eq('status', 'submitted')
    .eq('assigned_to', 'hermes')
    .or(`plan.is.null,plan_by.eq.${MC_PLANNER_ACTOR}`)
    .eq('updated_at', args.expectedUpdatedAt)
    .select('id, phase, plan_submitted_at')
    .maybeSingle()
  if (error) throw new Error(error.message)
  return data as { id: string; phase: string; plan_submitted_at: string } | null
}
