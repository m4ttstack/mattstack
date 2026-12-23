import type {Database} from "bun:sqlite";
import type {ConsultCommands, Registration} from "../../../packages/rt-client/src/mr-consult.ts";
import type {TypedHandlers} from "./types.ts";
import {command} from "./mr-owner.ts";
import {attemptStore} from "../../state/mr-consult.ts";
import {scopeReader} from "../consult/scope.ts";

export function consultHandlers(db:Database, get:TypedHandlers["mr:get"], refresh:TypedHandlers["discussions:refresh"]) {
  const store=attemptStore(db);
  const readScope=scopeReader(get,refresh);
  return {
    "consult:register":command((r:Registration)=>store.register(r)),
    "consult:retire":command(({responseId}:{responseId:string})=>store.retire(responseId)),
    "consult:project":command(({keys}:ConsultCommands["consult:project"]["payload"])=>keys.map(store.project)),
    "consult:scope":command(async ({responseId,round}:ConsultCommands["consult:scope"]["payload"])=>{
      if (!Number.isSafeInteger(round) || round<1) throw Error("Invalid round");
      const scope=await readScope(store.active(responseId),round);
      const a=store.active(responseId);
      if ((a.round??0)>round) throw Error("Outdated round");
      store.save({...a,scope,round});
      return scope;
    }),
  };
}
