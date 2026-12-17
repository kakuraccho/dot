import { defineModule } from "../../lib/types.ts";

/** 常駐サービス。 */
export default defineModule({
  name: "apps/services",
  description: "Syncthing と印刷（CUPS）",

  pacman: ["syncthing", "cups"],

  units: ["cups.service"],
  userUnits: ["syncthing.service"],
});
