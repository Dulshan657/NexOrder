import { supabase } from '@/lib/supabase'
import { extractFunctionErrorMessage } from '@/lib/functionError'
import type { OfficeDifferencesPayload } from '@/lib/officeDifferences'

/** NX-0053: pick differences and changed invoices waiting for the office. */
export async function getOfficeDifferences(): Promise<OfficeDifferencesPayload> {
  const { data, error } = await supabase.functions.invoke<OfficeDifferencesPayload>('list-office-differences', { body: {} })
  if (error) throw new Error(await extractFunctionErrorMessage(error, 'Could not load the differences, try again.'))
  return { picks: data?.picks ?? [], invoices: data?.invoices ?? [] }
}

export type { ResolveInput as ResolveOfficeDifferenceInput } from '@/lib/officeDifferences'
import type { ResolveInput as ResolveOfficeDifferenceInput } from '@/lib/officeDifferences'

/** NX-0053: the office marks one item as dealt with. */
export async function resolveOfficeDifference(input: ResolveOfficeDifferenceInput): Promise<void> {
  const { error } = await supabase.functions.invoke('resolve-office-difference', { body: input })
  if (error) throw new Error(await extractFunctionErrorMessage(error, 'Could not mark it done, try again.'))
}
