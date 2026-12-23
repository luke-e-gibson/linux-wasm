local parsed = tonumber("2.8")
local root = math.sqrt(9)

assert(2.8 > 2 and 2.8 < 3, "decimal literal comparison failed")
assert(parsed > 2 and parsed < 3, "decimal parsing failed")
assert(root == 3, "sqrt result comparison failed")

print("parsed:", parsed)
print("sqrt:", root)
