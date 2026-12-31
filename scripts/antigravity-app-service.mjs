import path from "node:path";
import { createAntigravityAppService } from "../src/antigravity-app-service.mjs";

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--root" || !path.isAbsolute(args[1])) throw new Error("absolute_bridge_root_required");
const service = createAntigravityAppService(args[1]);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => service.close().finally(() => process.exit(0)));
service.start();
