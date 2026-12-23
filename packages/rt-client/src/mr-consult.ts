export interface MrKey { repo: string; iid: number }
export interface Caller { sessionId: string; pane?: string }
export interface Owner { handle: string; name: string }
export interface Assignment { version: number; owner: Owner | null }
export interface OwnerCommands {
  "mr-owner:get": { payload: MrKey; data: Assignment };
  "mr-owner:claim": { payload: { key: MrKey; caller: Caller; created?: boolean }; data: Assignment };
  "mr-owner:set": { payload: { key: MrKey; handle: string | null; version: number }; data: Assignment };
}

export interface Registration { key:MrKey; responseId:string; agentId:string; mrUrl:string; person?:string }
export interface Attempt extends Registration { sessionId:string }
export interface ReviewScope {
  headSha:string;
  threads:{id:string; notes:{id:number; author:string; body:string}[]}[];
  revision:string;
}
export interface Projection extends Assignment { key:MrKey; responseId?:string }
export interface ConsultCommands {
  "consult:register":{payload:Registration;data:Attempt};
  "consult:retire":{payload:{responseId:string};data:boolean};
  "consult:scope":{payload:{responseId:string; round:number};data:ReviewScope};
  "consult:project":{payload:{keys:MrKey[]};data:Projection[]};
}
