import ctypes as c, collections, pathlib, sys
d=c.WinDLL('dbghelp',use_last_error=True)
h=c.c_void_p(-1)
folder=pathlib.Path('F:/work/debug+dev/tmp/herdr-codex-authority-20260921/target/release')
assert d.SymInitializeW(h,str(folder),0)
d.SymLoadModuleExW.restype=c.c_uint64
addr=c.c_uint64(0x7ff729bb0000)
assert d.SymLoadModuleExW(h,None,str(folder/'herdr.exe'),None,addr,0,None,0)
cache={}
def sym(x):
 if x not in cache:
  buf=c.create_string_buffer(4096)
  c.c_uint.from_buffer(buf).value=88
  c.c_uint.from_buffer(buf,80).value=4000
  cache[x]=buf[84:].split(b'\0')[0].decode(errors='replace') if d.SymFromAddr(h,c.c_uint64(int(x,16)),None,buf) else str(c.get_last_error())
 return cache[x]
events=set()
stacks=collections.defaultdict(list)
for l in open('herdr.csv',errors='ignore'):
 s=[v.strip() for v in l.split(',')]
 if len(s)<5:continue
 if s[0]=='SampledProfile' and '28976)' in s[2]:events.add((s[1],s[3]))
 elif s[0]=='Stack':stacks[s[1],s[2]].append(s[4])
counts=collections.Counter();leaf=collections.Counter()
for e in events:
 ss=[sym(a) for a in stacks[e]]
 if ss:leaf[ss[0]]+=1
 counts.update(set(ss))
print(len(events),sum(leaf.values()))
for counter in [counts,leaf]:
 for f,n in counter.most_common(24):print(n,f[:135])
