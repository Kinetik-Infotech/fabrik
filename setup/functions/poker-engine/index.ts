import { answerEngine, serviceKey } from "../_shared/engine-serve.ts";
import { FILES } from "./files.ts";

if (import.meta.main) Deno.serve((req) => answerEngine(req, FILES, serviceKey()));
