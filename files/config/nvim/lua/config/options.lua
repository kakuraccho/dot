local opt = vim.opt

opt.number = true -- 行番号
opt.relativenumber = true -- 相対行番号
opt.termguicolors = true -- 24bitカラー(カラースキームに必須)
opt.signcolumn = "yes" -- 診断アイコン用の余白を常に確保
opt.cursorline = true -- カーソル行をハイライト

opt.tabstop = 2
opt.shiftwidth = 2
opt.expandtab = true

opt.updatetime = 250 -- 診断・カーソルホールド系の反応を早く
opt.timeoutlen = 400

opt.splitright = true
opt.splitbelow = true

opt.scrolloff = 8
