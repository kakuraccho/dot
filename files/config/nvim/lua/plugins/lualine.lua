return {
  "nvim-lualine/lualine.nvim",
  event = "VeryLazy",
  opts = {
    options = {
      theme = "auto", -- 読み込んだcolorschemeに自動追従(乗り換えても書き換え不要)
      globalstatus = true,
    },
  },
}
