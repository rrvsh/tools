-- luacheck: globals ya cx ui Status Command
local hovered = ya.sync(function()
	local f = cx.active.current.hovered
	if f then
		return tostring(f.url.path), f.cha.is_dir
	end
end)

local update = ya.sync(function(state, snapshot)
	state.snapshot = snapshot
	ui.render()
end)

local function deck(id, data)
	local file = type(data.file) == "string" and data.file:match("[^/]+$") or "empty"
	if type(data.error) == "string" then
		file = "Playback failed"
	end
	local bars = data.volume // 10
	local pos = math.floor(tonumber(data.position) or 0)
	return ui.Line({
		ui.Span(" " .. id .. " "):bg("#d5a34c"):fg("#181818"):bold(),
		ui.Span(string.format(" %s  %02d:%02d  %3d%%  ", data.state, pos // 60, pos % 60, data.volume)):fg("#eee8dd"),
		ui.Span(string.rep("━", bars)):fg("#d5a34c"),
		ui.Span(string.rep("─", 10 - bars) .. " "):fg("#666666"),
		ui.Span(file:gsub("%c", " "):sub(1, (utf8.offset(file, 19) or #file + 1) - 1) .. "  "):fg("#d5a34c"),
	})
end

return {
	setup = function(state)
		Status:children_add(function()
			local s = state.snapshot
			if not s then
				return ui.Span(" Waiting for music daemon"):fg("#d5a34c")
			end
			return ui.Line({ deck("A", s.a), deck("B", s.b), ui.Span(" " .. s.engine .. " "):fg("#999999") })
		end, 500, Status.LEFT)
		-- A background plugin task would trigger an unfinished-task prompt on quit.
		state.watch = ya.async(function()
			while true do
				local out = Command("music"):arg("status"):output()
				update(out and out.status.success and ya.json_decode(out.stdout) or nil)
				ya.sleep(1)
			end
		end)
	end,
	entry = function(_, job)
		local args = job.args
		local open = args[2] == "open"
		local cmd = Command("music"):arg(args[1]):arg(open and "play-now" or args[2])
		if open or args[2] == "play-now" or args[2] == "add" then
			local path, dir = hovered()
			if not path then
				return
			end
			if dir then
				if open then
					ya.emit("enter", {})
				end
				return
			end
			local mime = Command("file"):arg({ "-Lb", "--mime-type", "--", path }):output()
			if not mime or not (mime.stdout:match("^audio/") or mime.stdout:match("^application/ogg")) then
				if open then
					ya.emit("open", { hovered = true })
				end
				return
			end
			cmd:arg(path)
		elseif args[3] then
			cmd:arg(args[3])
		end
		local out, err = cmd:output()
		if not out or not out.status.success then
			return ya.notify({
				title = "Music",
				content = out and out.stderr or tostring(err),
				level = "error",
				timeout = 4,
			})
		end
		local snapshot = ya.json_decode(out.stdout)
		if args[2] == "queue" then
			local names = {}
			for i, path in ipairs(snapshot.queue) do
				names[i] = i .. ". " .. path:match("[^/]+$"):gsub("%c", " ")
			end
			ya.notify({
				title = "Queue " .. args[1]:upper(),
				content = #names > 0 and table.concat(names, "\n") or "Empty",
				timeout = 4,
			})
		else
			update(snapshot)
		end
	end,
}
