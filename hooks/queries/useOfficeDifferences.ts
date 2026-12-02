import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getOfficeDifferences,
  resolveOfficeDifference,
  type ResolveOfficeDifferenceInput,
} from '@/services/supabase/officeDifferencesService'

export const officeDifferencesKeys = {
  all: ['office_differences'] as const,
}

/** NX-0053: the Differences screen's list (Admin and Manager). */
export function useOfficeDifferences() {
  return useQuery({
    queryKey: officeDifferencesKeys.all,
    queryFn: getOfficeDifferences,
  })
}

/** Marks one item done, then reloads the list so it moves to Done. */
export function useResolveOfficeDifference() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: ResolveOfficeDifferenceInput) => resolveOfficeDifference(input),
    onSettled: () => qc.invalidateQueries({ queryKey: officeDifferencesKeys.all }),
  })
}
