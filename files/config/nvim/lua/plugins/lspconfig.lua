return {
  "neovim/nvim-lspconfig",
  event = { "BufReadPre", "BufNewFile" },
  config = function()
    -- blink.cmpの補完キャパビリティを全サーバーの既定値にマージ
    -- (vim.lsp.config("*", ...) はvim.lsp.enableで有効化する全サーバーに適用される)
    vim.lsp.config("*", {
      capabilities = require("blink.cmp").get_lsp_capabilities(),
    })

    -- clangd: home.packagesのclang-tools、または各devshell(direnv)のPATH上のものを使用
    -- gopls: home.packagesのgopls
    -- ts_ls: home.packagesのnodePackages.typescript-language-server
    vim.lsp.enable({ "clangd", "gopls", "ts_ls" })

    vim.diagnostic.config({
      virtual_text = true,
      signs = true,
      underline = true,
      update_in_insert = false,
      severity_sort = true,
      float = { border = "rounded" },
    })
  end,
}
