print("start")
local t = os.clock()
print("clock", t)
local sum = 0
for i = 1, 5000000 do
  sum = (sum + i) % 1000000007
end
print("loop done", sum, os.clock() - t)
