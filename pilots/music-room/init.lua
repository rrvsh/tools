-- luacheck: globals Header Status ui cx
local gold = "#d5a34c"

Header:children_remove(1, Header.LEFT)
Header:children_add(function()
	return ui.Span(" MUSIC  /  " .. (cx.active.current.cwd.name or "/")):fg(gold):bold()
end, 500, Header.LEFT)
Header:children_add(function()
	return ui.Span("1/2 load   F5/F6 pause   [ ] A gain   - = B gain   m controls  "):fg(gold)
end, 500, Header.RIGHT)

-- This configuration is only loaded by music-room, not everyday Yazi.
for id = 1, 6 do
	Status:children_remove(id, id < 4 and Status.LEFT or Status.RIGHT)
end
require("music"):setup()
