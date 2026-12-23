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

		local mime = Command("file"):arg({ "--brief", "--dereference", "--mime-type", "--", file.path }):output()
		if
			not mime
			or not mime.status.success
			or not (mime.stdout:match("^audio/") or mime.stdout:match("^application/ogg%s*$"))
		then
			open_default()
			return
		end

		local output, err = Command("music"):arg({ "play", file.path }):output()
		if not output or not output.status.success then
			ya.notify({
				title = "Music",
				content = output and output.stderr:gsub("%s+$", "") or tostring(err),
				level = "error",
				timeout = 5,
			})
		end
	end,
}
