export interface MrKey { repo: string; iid: number }
export interface Caller { sessionId: string; pane?: string }
export interface Owner { handle: string; name: string }
export interface Assignment { version: number; owner: Owner | null }
export interface OwnerCommands {
  "mr-owner:get": { payload: MrKey; data: Assignment };
  "mr-owner:claim": { payload: { key: MrKey; caller: Caller; created?: boolean }; data: Assignment };
  "mr-owner:set": { payload: { key: MrKey; handle: string | null; version: number }; data: Assignment };
}
