return {
  "shellRaining/hlchunk.nvim",
  event = { "BufReadPre", "BufNewFile" },
  config = function()
    require("hlchunk").setup({
      chunk = {
        enable = true,
        style = {
          { fg = "#c98d69" },
        },
      },
      indent = {
        enable = true,
      },
      line_num = {
        enable = true,
        style = {
          { fg = "#ff9e64" },
        },
      },
      blank = {
        enable = true,
      },
    })
  end,
}
