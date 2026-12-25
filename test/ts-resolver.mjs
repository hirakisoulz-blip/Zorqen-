// Test-only loader. The Worker source uses extensionless imports, which Vite
// and wrangler resolve. Node's type stripping needs a file extension, so this
// hook adds `.ts` for relative specifiers during tests.
import { register } from "node:module";

register("./ts-resolver-hooks.mjs", import.meta.url);
