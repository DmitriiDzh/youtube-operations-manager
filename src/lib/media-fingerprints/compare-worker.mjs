// BL-281 stage 2 (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §5.1, §10): the entry of the comparison's worker thread. The server is a
// bundle, so the worker runs this module's TypeScript sources directly from the repository (Node strips the types, as the encoder
// helper runs from `src/` too). The one thing Node does not do natively -- resolve the sources' extensionless relative imports -- is
// added here for this folder only. Started only by `compareFingerprintFiles` (off-thread.ts).
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const here = new URL("./", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith(here) && !/\.[cm]?[jt]s$/.test(specifier)) {
      const url = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(url))) return next(url.href, context);
    }
    return next(specifier, context);
  },
});

await import("./compare-worker.ts");
