export interface Connection {
  port: number
  token: string
}
export interface Bridge {
  connection: () => Promise<Connection>
  chooseWorkflow: () => Promise<string | null>
}
declare global {
  interface Window {
    banjang: Bridge
  }
}
