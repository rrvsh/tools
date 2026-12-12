--- @since 26.8.15
-- luacheck: globals ya cx Command

local hovered = ya.sync(function()
	local file = cx.active.current.hovered
	if not file then
		return nil
	end
	return {
		is_dir = file.cha.is_dir,
		path = tostring(file.url.path),
	}
end)

local function open_default()
	ya.emit("open", { hovered = true })
end

return {
	entry = function()
		local file = hovered()
		if not file then
			return
		elseif file.is_dir then
			ya.emit("enter", {})
			return
		end

		local output, err = Command("yazi-mpd-play-now"):arg(file.path):output()
		if not output then
			ya.notify({
				title = "MPD",
				content = "Could not start play-now helper: " .. tostring(err),
				level = "error",
				timeout = 5,
			})
			return
		elseif output.status.success then
			ya.notify({
				title = "MPD",
				content = "Playing " .. output.stdout:gsub("%s+$", ""),
				timeout = 2,
			})
			return
		elseif output.status.code == 2 then
			open_default()
			return
		end

		local message = output.stderr:gsub("%s+$", "")
		ya.notify({
			title = "MPD",
			content = message ~= "" and message or "Could not play selected file",
			level = "error",
			timeout = 5,
		})
	end,
}
