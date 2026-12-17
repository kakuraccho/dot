vim.g.mapleader = " "
vim.g.maplocalleader = " "

local map = vim.keymap.set

-- Diagnostics
map("n", "[d", vim.diagnostic.goto_prev, { desc = "Go to previous diagnostic" })
map("n", "]d", vim.diagnostic.goto_next, { desc = "Go to next diagnostic" })
map("n", "<leader>d", vim.diagnostic.open_float, { desc = "Show diagnostic in floating window" })
map("n", "<leader>q", vim.diagnostic.setloclist, { desc = "Send diagnostics to location list" })

-- oil.nvim
map("n", "-", "<CMD>Oil<CR>", { desc = "Open parent directory" })

map("n", "<leader>t", function()
  vim.cmd("tabnew")
  require("oil").open()
end, { desc = "Open oil in new tab" })

vim.api.nvim_create_autocmd("FileType", {
  pattern = "oil",
  callback = function(args)
    map("n", "q", require("oil").close, { buffer = args.buf, desc = "Close oil" })
  end,
})

-- bufferline.nvim
map("n", "<Tab>", "<Cmd>BufferLineCycleNext<CR>", { desc = "Go to next buffer" })
map("n", "<S-Tab>", "<Cmd>BufferLineCyclePrev<CR>", { desc = "Go to previous buffer" })
map("n", "<leader>bd", "<Cmd>bdelete<CR>", { desc = "Close buffer" })

-- conform.nvim
map("", "<leader>f", function()
  require("conform").format({ async = true, lsp_fallback = true })
end, { desc = "Format buffer" })

-- neo-tree.nvim
map("n", "<leader>e", "<cmd>Neotree toggle<cr>", { desc = "Toggle file explorer" })
