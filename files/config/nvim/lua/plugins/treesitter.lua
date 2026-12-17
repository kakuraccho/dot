return {
  "nvim-treesitter/nvim-treesitter",
  branch = "main", -- masterは互換維持のみのロック済みブランチなのでmainを使う
  build = ":TSUpdate",
  event = { "BufReadPost", "BufNewFile" },
  config = function()
    local ts = require("nvim-treesitter")
    local parsers = { "c", "lua", "vim", "vimdoc", "query", "markdown", "markdown_inline" }

    ts.install(parsers)

    vim.api.nvim_create_autocmd("FileType", {
      pattern = { "c", "lua", "vim", "help", "query" },
      callback = function()
        vim.treesitter.start()
        vim.bo.indentexpr = "v:lua.require'nvim-treesitter'.indentexpr()"
      end,
    })
  end,
}
