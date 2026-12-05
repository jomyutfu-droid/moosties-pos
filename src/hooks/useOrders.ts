import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getPinSessionToken } from '@/hooks/useAuth'
import { supabase } from '@/lib/supabase'
import { useSessionStore } from '@/store/session'
import type { SelectedOption } from '@/types'

export interface QueueOrder {
  id: string
  order_no: string | null
  prep_status: 'preparing' | 'ready' | 'served' | null
  note: string | null
  created_at: string
  items: {
    id: string
    name_snapshot: string
    qty: number
    options_json: SelectedOption[] | null
  }[]
}

export function useQueueOrders() {
  const token = useSessionStore((s) => s.pinSessionToken)
  return useQuery({
    queryKey: ['queue-orders'],
    queryFn: async (): Promise<QueueOrder[]> => {
      const { data, error } = await supabase.rpc('pos_queue', { p_token: token })
      if (error) throw error
      return (data ?? []) as QueueOrder[]
    },
    enabled: Boolean(token),
    refetchInterval: 5000,
    staleTime: 0,
  })
}

export function useUpdatePrepStatus() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ orderId, status }: { orderId: string; status: QueueOrder['prep_status'] }) => {
      const { error } = await supabase.rpc('pos_update_prep_status', {
        p_token: getPinSessionToken(),
        p_order_id: orderId,
        p_status: status,
      })
      if (error) throw error
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['queue-orders'] }),
  })
}
