return {
  "saghen/blink.cmp",
  event = "InsertEnter",
  version = "1.*",
  -- NixOS: GitHubのプリビルド(Rust製)バイナリはそのままでは動かないことが多いため、
  -- blink.cmp自身のflakeでNix経由でビルドする(公式推奨のNixOS向け手順)
  build = "nix run .#build-plugin",
  opts = {
    keymap = { preset = "default" }, -- <C-y>で確定, <C-n>/<C-p>で選択移動など
    appearance = { nerd_font_variant = "mono" },
    completion = { documentation = { auto_show = true } },
    sources = {
      default = { "lsp", "path", "buffer" },
    },
  },
}
