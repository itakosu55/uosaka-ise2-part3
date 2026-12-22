import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./workers/app.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "phyphox-positioning",
    compatibilityDate: "2026-12-17",
    entrypoint,
    observability: { enabled: true },
    env: {
      // 値はここに書かない。本番は Worker の secret、ローカルは .dev.vars で設定する
      ROOM_TOKEN: bindings.secret(),
    },
    exports: {
      Classroom: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
