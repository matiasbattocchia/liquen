import { retentionSuite } from "./suite/retention.ts";
import { sqlite } from "./suite/mod.ts";

retentionSuite(sqlite);
