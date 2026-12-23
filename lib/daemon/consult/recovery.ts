import type {Database} from "bun:sqlite";
import {statSync, readdirSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {homedir} from "node:os";
import {registryRoots} from "../../claude-registry.ts";
import {getAgent} from "../../state/agents-store.ts";
import {pendingHandoffFor} from "../../state/chat-handoff.ts";
import {getIdentity} from "../../state/identity-store.ts";
import {presenceForSession} from "../../state/presence-store.ts";
import {locateTranscript} from "../../agent-adopt.ts";
import {cswapAccountNumbers} from "../../cswap.ts";
import {writeChatSession} from "../../chat-session.ts";
import type {TypedHandlers} from "../handlers/types.ts";

type State="live"|"closed"|"unknown";
interface Route {
  handle:string; repo:string; valid:()=>boolean;
  recoveryAt?:number; mark:(at:number)=>void;
}
interface Transport {
  probe:(session:string)=>Promise<State>;
  launch:(session:string,repo:string,valid:()=>boolean)=>Promise<void>;
  restore:(session:string,handle:string)=>Promise<void>;
  now?:()=>number;
  sleep?:(ms:number)=>Promise<void>;
}

// A missing messaging socket alone does not prove the process exited.
function processStillRunning(session:string) {
  for(const root of registryRoots()){
    let files:string[];
    try { files=readdirSync(root); }
    catch(e) { if ((e as NodeJS.ErrnoException).code==="ENOENT") continue; throw e; }
    for(const f of files){
      if (!/^\d+\.json$/.test(f)) continue;
      const row=JSON.parse(readFileSync(join(root,f),"utf8"));
      if (row?.sessionId!==session) continue;
      try { process.kill(Number(f.slice(0,-5)),0); return true; }
      catch(e) { if ((e as NodeJS.ErrnoException).code!=="ESRCH") throw e; }
    }
  }
  return false;
}

export function transport(db:Database,h:Pick<TypedHandlers,"inbox:probe"|"agent:adopt"|"agent:resume"|"chat:sign-in">):Transport {
  return {
    async probe(session) {
      const p=await h["inbox:probe"]({session});
      if (!p.ok) return "unknown";
      return p.data.reachable?"live":processStillRunning(session)?"unknown":"closed";
    },
    async launch(sessionId,repo,valid) {
      let agent=getAgent(sessionId,db);
      if (!agent) {
        const adopted=await h["agent:adopt"]({sessionId,repo});
        if (!adopted.ok) throw Error("no_transcript");
        agent=adopted.data;
      }
      if (agent.sessionId!==sessionId || agent.provider!=="claude") throw Error("identity_mismatch");
      const hit=await locateTranscript(sessionId,agent.account,{home:process.env.HOME??homedir(),cswapAccounts:cswapAccountNumbers});
      if (!hit) throw Error("no_transcript");
      if (hit.cwd!==agent.cwd || hit.account!==agent.account || !statSync(hit.cwd).isDirectory()) throw Error("identity_mismatch");
      if (!valid() || processStillRunning(sessionId)) throw Error("identity_mismatch");
      const res=await h["agent:resume"]({id:agent.id,surface:"herdr",prompt:"Resume this conversation for an incoming private MR consultation. Check rt chat for consult_open requests. Do not change the MR."});
      if (!res.ok || res.data.sessionId!==sessionId) throw Error("resume_failed");
    },
    async restore(sessionId,handle) {
      const signed=await h["chat:sign-in"]({sessionId,continue:handle,noRoom:true});
      if (!signed.ok || signed.data.handle!==handle) throw Error("identity_mismatch");
      const {baseHandle,name}=signed.data;
      writeChatSession({sessionId,handle,name,baseHandle,signedInAt:Date.now()});
    },
  };
}

export function ownerRecovery(db:Database,io:Transport) {
  const starting=new Map<string,Promise<void>>();
  const now=io.now??Date.now;
  const sleep=io.sleep??(async ms=>{await Bun.sleep(ms)});
  return async function ensureOwner(r:Route) {
    const session=getIdentity(r.handle,db)?.sessionId;
    if (!session) throw Error("identity_unavailable");
    const valid=()=>r.valid() && !pendingHandoffFor(r.handle,db) && getIdentity(r.handle,db)?.sessionId===session;
    if (!valid()) throw Error("identity_mismatch");
    const state=await io.probe(session);
    if (!valid()) throw Error("identity_mismatch");
    if (state==="unknown") throw Error("identity_unavailable");
    const signed=()=>{
      const p=presenceForSession(session,db);
      if (p && p.handle!==r.handle) throw Error("identity_mismatch");
      return p && p.signedOutAt===undefined;
    };
    if (state==="live" && !starting.has(session)) {
      if (!signed()) throw Error("owner_signed_out");
      return session;
    }
    const at=r.recoveryAt??now();
    if (!r.recoveryAt) r.mark(at);
    async function start(id:string) {
      if (!r.recoveryAt && await io.probe(id)==="closed" && valid()) await io.launch(id,r.repo,valid);
      while (valid()) {
        if (await io.probe(id)==="live") {
          if (!valid()) throw Error("identity_mismatch");
          if (!signed()) await io.restore(id,r.handle);
          return;
        }
        if (now()-at>=60_000) throw Error("resume_failed");
        await sleep(500);
      }
      throw Error("identity_mismatch");
    }
    let pending=starting.get(session);
    if (!pending) {
      pending=start(session).finally(()=>starting.delete(session));
      starting.set(session,pending);
    }
    await pending;
    if (!valid() || !signed()) throw Error("identity_mismatch");
    return session;
  };
}
