import { create } from 'zustand'
import type { Connection } from '../../shared'

interface UI {
  connection: Connection | null
  error: string | null
  selected: string | null
  online: boolean
}
export const useUI = create<UI>(() => ({
  connection: null,
  error: null,
  selected: null,
  online: false,
}))
export function selectRun(selected: string) {
  useUI.setState({ selected })
}
export async function connect() {
  try {
    const connection = await window.banjang.connection()
    const previous = useUI.getState().connection
    if (!previous || previous.port !== connection.port || previous.token !== connection.token)
      useUI.setState({ connection, error: null })
  } catch (error) {
    const message = error instanceof Error ? error.message.split('Error: ').at(-1) : null
    useUI.setState({
      connection: null,
      error: message || '엔진을 시작할 수 없습니다.',
      online: false,
    })
  }
}
