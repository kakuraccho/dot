-- Hyprland 設定 (0.55+ の Lua 形式)
-- 旧 hyprland.conf と scripts/{toggle-app,layout-launch,cycle-windows}.sh を移植したもの

local mod = "SUPER"

------------------
---- モニター ----
------------------

hl.monitor({ output = "desc:Chimei Innolux Corporation 0x145E", mode = "2560x1600@120", position = "3840x140", scale = 2 })
hl.monitor({ output = "desc:I-O Data Device Inc GD241JD 16ML04783093", mode = "1920x1080@180", position = "1920x0", scale = 1 })
-- hl.monitor({ output = "desc:<自宅モニターの型番>", mode = "1920x1080@60", position = "-1920x0", scale = 1 })
hl.monitor({ output = "", mode = "preferred", position = "auto", scale = "auto" })

------------------
---- 環境変数 ----
------------------

-- fcitx5 (Wayland では GTK_IM_MODULE は設定しない)
hl.env("XMODIFIERS", "@im=fcitx")
hl.env("QT_IM_MODULES", "wayland;fcitx")

------------------
---- 自動起動 ----
------------------

hl.on("hyprland.start", function()
    hl.exec_cmd("fcitx5 -d")
    hl.exec_cmd("hyprpaper")
    hl.exec_cmd("~/.config/hypr/scripts/set-wallpaper.sh")
    hl.exec_cmd("waybar")
end)

--------------------
---- 入力・挙動 ----
--------------------

hl.config({
    input = {
        touchpad = {
            natural_scroll = true,
        },
    },

    -- 分割時は常に右/下側に新しいウィンドウを追加
    dwindle = {
        force_split = 2,
    },
})

-- ウィンドウ切り替え時のアニメーションを高速化(Alt+Tabでの全画面切り替えを見やすくする)
hl.animation({ leaf = "windowsMove", enabled = true, speed = 1, bezier = "default" })

----------------------
---- ヘルパー関数 ----
----------------------

-- class に pattern を含むウィンドウを探す(大文字小文字は無視)。ws を渡すとそのワークスペース内だけ
local function find_window(pattern, ws)
    pattern = pattern:lower()
    for _, w in ipairs(hl.get_windows()) do
        local class = (w.class or ""):lower()
        if class:find(pattern, 1, true) then
            if ws == nil or (w.workspace and w.workspace.id == ws) then
                return w
            end
        end
    end
    return nil
end

-- ワークスペース ws にアプリを置く
-- fresh=true: ws に無ければ毎回新規起動(複数インスタンス可)
-- fresh=false: 他のワークスペースにあれば ws へ移動、どこにも無ければ起動
local function place(pattern, cmd, ws, fresh)
    if find_window(pattern, ws) then return end

    if fresh then
        hl.exec_cmd(cmd)
        return
    end

    local w = find_window(pattern)
    if w then
        hl.dispatch(hl.dsp.window.move({ window = w, workspace = ws, follow = false }))
    else
        hl.exec_cmd(cmd)
    end
end

-- 旧 toggle-app.sh: ワークスペースへ移動し、そこにアプリを置く
local function toggle_app(pattern, cmd, ws, fresh)
    return function()
        hl.dispatch(hl.dsp.focus({ workspace = ws }))
        place(pattern, cmd, ws, fresh)
    end
end

-- 旧 layout-launch.sh: ワークスペースへ移動し、アプリを2つ並べる
local function layout_launch(ws, app1, app2)
    return function()
        hl.dispatch(hl.dsp.focus({ workspace = ws }))
        place(app1[1], app1[2], ws, app1.fresh)
        place(app2[1], app2[2], ws, app2.fresh)
    end
end

-- 旧 cycle-windows.sh: 全モニター・全ワークスペースのウィンドウを順にフォーカスし、最大化を維持する
local function cycle_windows()
    local wins = hl.get_windows()
    if #wins == 0 then return end

    table.sort(wins, function(a, b)
        local wa = a.workspace and a.workspace.id or 0
        local wb = b.workspace and b.workspace.id or 0
        if wa ~= wb then return wa < wb end
        return a.at.x < b.at.x
    end)

    local current = hl.get_active_window()
    local next_win = wins[1]
    if current then
        for i, w in ipairs(wins) do
            if w.address == current.address then
                next_win = wins[(i % #wins) + 1]
                break
            end
        end
    end

    hl.dispatch(hl.dsp.focus({ window = next_win }))
    if next_win.fullscreen == 0 then
        hl.dispatch(hl.dsp.window.fullscreen({ window = next_win, mode = "maximized", action = "set" }))
    end
end

------------------------
---- キーバインド ----
------------------------

-- 抜けられなくなる事故防止
hl.bind(mod .. " + SHIFT + E", hl.dsp.exit())
hl.bind(mod .. " + C", hl.dsp.window.close())

-- アプリランチャー
hl.bind(mod .. " + D", hl.dsp.exec_cmd("rofi -show drun"))

-- アプリ起動・ワークスペース切り替え (Super+数字)
-- 各アプリは専用のワークスペースに割り当て。未起動ならそのワークスペースで起動する
hl.bind(mod .. " + Return", hl.dsp.exec_cmd("ghostty"))
hl.bind(mod .. " + 1", toggle_app("ghostty", "ghostty", 1, true))
hl.bind(mod .. " + 2", toggle_app("zen", "zen", 2))
hl.bind(mod .. " + 3", toggle_app("claude", "claude-desktop", 3))
hl.bind(mod .. " + 4", toggle_app("obsidian", "obsidian", 4))
hl.bind(mod .. " + 5", toggle_app("spotify", "spotify", 5))
hl.bind(mod .. " + 6", toggle_app("figma-linux", "figma-linux", 6))
hl.bind(mod .. " + 7", layout_launch(7, { "thunderbird", "thunderbird" }, { "teams-for-linux", "teams-for-linux" }))
hl.bind(mod .. " + 8", layout_launch(8, { "ghostty", "ghostty", fresh = true }, { "zen", "zen" }))
hl.bind(mod .. " + 9", layout_launch(9, { "ghostty", "ghostty", fresh = true }, { "claude", "claude-desktop" }))

-- フォーカス移動
hl.bind(mod .. " + left",  hl.dsp.focus({ direction = "left" }))
hl.bind(mod .. " + right", hl.dsp.focus({ direction = "right" }))
hl.bind(mod .. " + up",    hl.dsp.focus({ direction = "up" }))
hl.bind(mod .. " + down",  hl.dsp.focus({ direction = "down" }))

-- Alt+Tabで全モニター・全ワークスペースのウィンドウを順番にフォーカス
hl.bind("ALT + Tab", cycle_windows)
