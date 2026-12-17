import { defineModule } from "../../lib/types.ts";

/** 音声。PipeWire に PulseAudio / JACK の互換層を載せる。 */
export default defineModule({
  name: "desktop/audio",
  description: "PipeWire と WirePlumber",

  pacman: ["pipewire", "pipewire-pulse", "pipewire-jack", "wireplumber"],
});
